// Two paths share this file, and both are tested without the internet: every provider
// call below goes through an injected fetchImpl. The real API was called once, with the
// owner's consent, to verify the vision model id and the image_url shape - that evidence
// is baked into the constants here, and no test repeats it.
const test = require('node:test');
const assert = require('node:assert');
const A = require('../aicaption.cjs');
const { buildPrompt } = A;
const { MIN_TAGS, MAX_TAGS, neutralizeHashtagDemand, buildVisionPrompt } = require('../captionGrounding.cjs');

const TEMPLATE_MARKER = `Hashtags: ${MIN_TAGS} to ${MAX_TAGS}`;
const CUSTOM = 'Write captions in Urdu, maximum 2 lines, and always end with the word SHUKRIA.';

test('buildPrompt: custom instructions come AFTER the default template (so the AI obeys them)', () => {
  const p = buildPrompt('a sunset timelapse', 'clip01.mp4', CUSTOM);
  const templateIdx = p.indexOf(TEMPLATE_MARKER);
  const customIdx = p.indexOf(CUSTOM);
  assert.ok(templateIdx !== -1, 'template guidance missing');
  assert.ok(customIdx !== -1, 'custom instructions missing');
  assert.ok(customIdx > templateIdx,
    `custom instructions (idx ${customIdx}) must appear after the template (idx ${templateIdx}) so they win`);
});

test('buildPrompt: custom instructions are included verbatim', () => {
  const p = buildPrompt('context', 'file.mp4', CUSTOM);
  assert.ok(p.includes(CUSTOM));
});

test('buildPrompt: JSON reply format stays after the custom block (parsing must not break)', () => {
  const p = buildPrompt('context', 'file.mp4', CUSTOM);
  const customIdx = p.indexOf(CUSTOM);
  const jsonIdx = p.indexOf('{"caption"');
  assert.ok(jsonIdx !== -1, 'json shape missing');
  assert.ok(jsonIdx > customIdx, 'json shape must come after custom block');
});

test('buildPrompt: no custom block when customPrompt is empty', () => {
  for (const empty of ['', '   ', null, undefined]) {
    const p = buildPrompt('context', 'file.mp4', empty);
    assert.ok(!/custom instructions from the page owner/i.test(p), `custom block leaked for: ${JSON.stringify(empty)}`);
  }
});

test('buildPrompt: override wording tells the AI custom rules beat the template on conflict', () => {
  const p = buildPrompt('context', 'file.mp4', CUSTOM);
  assert.ok(/override/i.test(p), 'override wording missing');
  assert.ok(/conflict/i.test(p), 'conflict resolution wording missing');
});

test('buildPrompt: override says custom instructions define WHAT to generate (only-hashtags => no caption)', () => {
  const p = buildPrompt('context', 'file.mp4', 'Generate me 5 hashtags related to Animal wild life videos.');
  assert.match(p, /define (exactly )?what to generate/i, 'must tell the AI custom instructions define the whole output');
  assert.match(p, /empty string/i, 'must tell the AI to leave caption empty when owner only asked for hashtags');
});

// ---------------------------------------------------------------- vision transport

const IMG = 'data:image/jpeg;base64,' + 'AA'.repeat(20);
const stubFetch = (seenCaptures) => async (url, opts) => {
  // `headers` is captured because the API key may exist only as the outgoing authorization
  // header - a stub that records the body alone cannot pin that it is there at all.
  seenCaptures.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
  return {
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '```json\n{"seen":"a puppy on sand","caption":"First swim.\n\nA puppy meets the sea.","tags":["#puppy","#beach","#sunset"]}\n```' } }] }),
    headers: { get: () => null },
  };
};

test('the vision request carries images in the shape Groq accepts', async () => {
  const seen = [];
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG, IMG, IMG],
    prompt: 'describe it', fetchImpl: stubFetch(seen),
  });
  const body = seen[0].body;
  assert.equal(body.model, A.VISION_MODEL);
  const content = body.messages[0].content;
  assert.equal(content.filter(p => p.type === 'text').length, 1);
  assert.equal(content.filter(p => p.type === 'image_url').length, 3);
  assert.equal(content.find(p => p.type === 'image_url').image_url.url, IMG);
  assert.match(content[0].text, /describe it/);
  assert.equal(body.response_format.type, 'json_object');
  assert.equal(r.parsed.seen, 'a puppy on sand');
});

test('more than three images are refused before the request, because each costs 2048 tokens', async () => {
  const seen = [];
  const r = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [IMG, IMG, IMG, IMG], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.equal(seen.length, 0, 'no request should have been made');
  assert.equal(r.parsed, null);
  assert.match(r.error, /at most 3/);
});

test('a missing key is a clear error, not a 401 from the provider', async () => {
  const r = await A.captionFromFrames({ apiKey: '', model: A.VISION_MODEL, images: [IMG], prompt: 'p', fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.match(r.error, /key/i);
});

test('the model that answered is reported, never silently substituted', async () => {
  const calls = [];
  const failing = async (url, opts) => {
    const b = JSON.parse(opts.body);
    calls.push(b.model);
    if (b.model === 'brand/new-123') return { ok: false, status: 404, json: async () => ({ error: { message: 'The model `brand/new-123` does not exist' } }), headers: { get: () => null } };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"seen":"a cat","caption":"A cat sits.","tags":["#cat","#sit","#sun"]}' } }] }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({ apiKey: 'k', model: 'brand/new-123', images: [IMG], prompt: 'p', fetchImpl: failing });
  assert.deepEqual(calls, ['brand/new-123', A.VISION_MODEL], 'fallback is allowed once, and must be said');
  assert.equal(r.modelUsed, A.VISION_MODEL);
  assert.match(r.modelNote, /brand\/new-123/, 'the owner is told which model was asked for and what answered');
});

test('the retired instructions stay retired', () => {
  const withContext = A.buildPrompt('a rescue dog at the beach', 'video-7.mp4', '');
  const withoutContext = A.buildPrompt('', 'video-7.mp4', '');
  for (const p of [withContext, withoutContext]) {
    assert.doesNotMatch(p, /infer a plausible/i, 'the model must not be told to invent a subject');
    assert.doesNotMatch(p, /20 to 25 hashtags/i, 'the hashtag wall is gone');
  }
  assert.match(withoutContext, /do NOT name a subject/i, 'with nothing to go on it stays honest instead of specific');
});

test('the default text model is one that exists on this account', () => {
  assert.equal(A.TEXT_MODEL, 'openai/gpt-oss-120b');
  assert.equal(A.VISION_MODEL, 'qwen/qwen3.8-27b');
  assert.equal(A.RETIRED_DEFAULT_MODEL, 'llama-3.3-70b-versatile');
});

test('listModels returns ids sorted and sends the key only as the auth header', async () => {
  const seen = [];
  const ids = await A.listModels({
    apiKey: 'SECRET-KEY-DO-NOT-ECHO',
    fetchImpl: async (url, opts) => {
      seen.push({ url, opts });
      return { ok: true, json: async () => ({ data: [{ id: 'b' }, { id: 'a' }] }) };
    },
  });
  assert.deepEqual(ids, ['a', 'b']);
  assert.equal(seen[0].opts.headers.authorization, 'Bearer SECRET-KEY-DO-NOT-ECHO', 'the key goes in the header and nowhere else');
  // The old version of this assertion read `!('body' in (seen[0] && {}))`, which built a
  // fresh empty object every run and so could never fail. A security-shaped test that
  // asserts nothing is worse than none, so it asserts against the captured options.
  assert.ok(!seen[0].opts.body, 'a model list is a GET, so nothing is posted that could carry it');
  assert.ok(seen[0].opts.method === undefined || /^get$/i.test(String(seen[0].opts.method)),
    `and it is not sent as ${String(seen[0].opts.method)}`);
  assert.ok(!seen[0].url.includes('SECRET-KEY-DO-NOT-ECHO'), 'the key is not in the URL');
  assert.deepEqual(Object.keys(seen[0].opts.headers).filter(h => h.toLowerCase() !== 'authorization'), [],
    'authorization is the only header a model list sends');
  await assert.rejects(() => A.listModels({ apiKey: '', fetchImpl: async () => { throw new Error('no'); } }), /key/i);
});

// -------------------------------------------------- the rest of the transport contract

test('no frames is a clear error, and nothing is sent', async () => {
  const seen = [];
  const r = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.equal(seen.length, 0);
  assert.equal(r.parsed, null);
  assert.match(r.error, /no-frames/);
});

test('an image that is not a data url is refused before sending, not after a 400', async () => {
  const seen = [];
  // The shape Task 5 would pass by mistake: the frame objects themselves, not their dataUrl.
  const r = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [{ dataUrl: IMG }], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.equal(seen.length, 0, 'no request should have been made');
  assert.equal(r.parsed, null);
  assert.match(r.error, /image/i);

  const r2 = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: ['http://example.com/frame.jpg'], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.equal(seen.length, 0);
  assert.match(r2.error, /image/i);
});

test('the key appears in the authorization header and nowhere else in the request', async () => {
  const seen = [];
  const SECRET = 'gsk-DO-NOT-LEAK-9999';
  await A.captionFromFrames({ apiKey: SECRET, model: A.VISION_MODEL, images: [IMG], prompt: 'describe', fetchImpl: stubFetch(seen) });
  const req = seen[0];
  assert.equal(JSON.parse(JSON.stringify(req.body)).messages[0].content.some(p => JSON.stringify(p).includes(SECRET)), false);
  assert.ok(!req.url.includes(SECRET));
  assert.ok(!JSON.stringify(req.body).includes(SECRET), 'the body must not carry the key');
  // Both ways round: a vision call has exactly one place the key may live, and until it is
  // pinned as present the "nowhere else" assertions above prove nothing.
  assert.equal(req.headers.authorization, `Bearer ${SECRET}`, 'the key is sent as the authorization header');
  assert.deepEqual(Object.keys(req.headers).filter(h => String(h).toLowerCase() !== 'authorization' && String(h).toLowerCase() !== 'content-type'), [],
    'and no other header carries it');
});

test('retry-after is honoured on a 429, and the caption still arrives', async () => {
  const seen = [];
  const slept = [];
  let first = true;
  const rateLimited = async (url, opts) => {
    seen.push(JSON.parse(opts.body));
    if (first) { first = false; return { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit reached' } }), headers: { get: (h) => (String(h).toLowerCase() === 'retry-after' ? '7' : null) } }; }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"seen":"a puppy on sand","caption":"ok","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p',
    fetchImpl: rateLimited, sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.deepEqual(slept, [7000], 'the provider-said wait, once');
  assert.equal(seen.length, 2);
  assert.equal(r.parsed.caption, 'ok');
});

test('a give-up after retries is an error, not a half answer', async () => {
  const seen = [];
  const slept = [];
  const always503 = async (url, opts) => {
    seen.push(JSON.parse(opts.body));
    return { ok: false, status: 503, json: async () => ({ error: { message: 'overloaded' } }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p', retries: 2,
    fetchImpl: always503, sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(r.parsed, null);
  assert.equal(seen.length, 3, 'one try plus two retries');
  assert.match(r.error, /gave up|overloaded/);
  // no retry-after header on the stub, so the exponential 1s/2s backoff is what ran
  assert.deepEqual(slept, [1000, 2000]);
});

test('a reply with no JSON in it is reported once, not retried into three timeouts', async () => {
  const seen = [];
  const slept = [];
  const prose = async (url, opts) => {
    seen.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'I cannot describe a video without context.' } }] }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p',
    fetchImpl: prose, sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(seen.length, 1, 'a permanent answer is not a transient one');
  assert.equal(slept.length, 0);
  assert.equal(r.parsed, null);
  assert.match(r.error, /no json/i);
  assert.equal(r.modelUsed, A.VISION_MODEL, 'and it is still said which model answered');
});

test('a reply that wrote its line breaks as real newlines still becomes a caption', async () => {
  // The shape the prompt asks for is "line breaks as \n", and models ignore that more often
  // than not. A raw newline inside a JSON string is invalid JSON, so without the escape this
  // whole reply - observation and caption together - would have been thrown away.
  const raw = '{"seen":"a puppy on sand","caption":"First swim.\n\nA puppy meets the sea.","tags":["#puppy","#beach","#sunset"]}';
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: raw } }] }), headers: { get: () => null } }),
  });
  assert.ok(r.parsed, JSON.stringify(r));
  assert.equal(r.parsed.caption.split('\n').length, 3, 'the line breaks survive as line breaks');
  assert.deepEqual(r.parsed.tags, ['#puppy', '#beach', '#sunset']);
});

test('a hashtag demand that rode into the vision prompt from the saved instructions is capped before sending', async () => {
  const prompt = buildVisionPrompt({
    pageName: 'Puppy Days',
    ownerNote: 'rescue dog, first beach day',
    customPrompt: 'Always add 20 hashtags for maximum reach.',
    frameCount: 2,
  });
  assert.match(prompt, /20 hashtags/, 'the demand really is in the prompt the caller hands over');

  // What gets reported is the owner's demand - not the app's own bounded line, which the
  // prompt also contains. A caller that told the owner "we capped your rule" when it was
  // ours would be blaming them for the fix.
  assert.deepEqual(neutralizeHashtagDemand(prompt).neutralized, ['20 hashtags']);

  const seen = [];
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  try {
    await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [IMG, IMG], prompt, fetchImpl: stubFetch(seen) });
  } finally { console.warn = realWarn; }
  const text = seen[0].body.messages[0].content[0].text;
  assert.doesNotMatch(text, /20 hashtags/, 'it is not what goes out');
  assert.match(text, new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`));
  assert.match(text, /rescue dog, first beach day/, 'the owner note is untouched');
  assert.ok(warned.some(w => /20 hashtags/.test(w)), JSON.stringify(warned), 'the cap is said, not done quietly');
});

test('the retry budget is spent on the model that answers, not burned by the one that 404s', async () => {
  const seen = [];
  const slept = [];
  let hits = 0;
  const fetchImpl = async (url, opts) => {
    const b = JSON.parse(opts.body);
    seen.push(b.model);
    if (b.model === 'brand/gone-9') return { ok: false, status: 404, json: async () => ({ error: { message: 'The model `brand/gone-9` does not exist' } }), headers: { get: () => null } };
    hits++;
    if (hits <= 2) return { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit reached' } }), headers: { get: () => null } };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"seen":"a cat sits by the sea","caption":"A cat sits by the sea.","tags":["#cat","#sit","#sea"]}' } }] }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({
    apiKey: 'k', model: 'brand/gone-9', images: [IMG], prompt: 'p',
    fetchImpl, sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(seen.filter(m => m === A.VISION_MODEL).length, 3, 'two rate limits and then the answer, all on the model that exists');
  assert.equal(r.parsed && r.parsed.caption, 'A cat sits by the sea.');
});

test('an empty reply is an error with the model that gave it', async () => {
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [] }), headers: { get: () => null } }),
  });
  assert.equal(r.parsed, null);
  assert.match(r.error, /empty/);
  assert.equal(r.modelUsed, A.VISION_MODEL);
});

test('the asked-for model is reported back when nothing had to be substituted', async () => {
  const r = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p', fetchImpl: stubFetch([]) });
  assert.equal(r.modelUsed, A.VISION_MODEL);
  assert.equal(r.modelNote, '', 'no note when nothing was swapped - a note means a substitution happened');
});

test('Task 5 may hand the prompt in as promptText; either name reaches the model', async () => {
  const seen = [];
  await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [IMG], promptText: 'described via promptText', fetchImpl: stubFetch(seen) });
  assert.match(seen[0].body.messages[0].content[0].text, /described via promptText/);
});

test('buildVisionMessages keeps one text part first and never more than three images', () => {
  const msgs = A.buildVisionMessages({ prompt: 'hello', images: [IMG, IMG, IMG, IMG, IMG] });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].content[0].type, 'text');
  assert.equal(msgs[0].content.filter(p => p.type === 'image_url').length, A.MAX_IMAGES);
});

// ------------------------------------------ finding 1: the stored hashtag wall

test('a hashtag wall saved in settings.ai_prompt cannot reach the prompt', () => {
  const stored = 'This page is about rescue dogs. Always add 20 hashtags at the end for maximum reach.';
  const p = buildPrompt('', 'video-7.mp4', stored);
  assert.doesNotMatch(p, /20 hashtags/, 'the stored count itself must not be echoed');
  assert.match(p, new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`), 'and what replaces it is the bounded rule');
  assert.match(p, /This page is about rescue dogs/, 'the owner keeps their own voice');
  assert.match(p, /maximum reach/, 'and the parts of the sentence that were not a count survive');
});

// The pure matcher tests for neutralizeHashtagDemand moved with the function to
// test/captiongrounding.test.cjs (Important 4). What stays here is the transport's own use of
// it: the cap must hold on the way out of this module, whoever built the text.

test('the last function a legacy caption passes through cannot post a hashtag wall', () => {
  const tags = Array.from({ length: 20 }, (_, i) => `#tag${i}`);
  const out = A.formatCaption({ caption: 'A puppy meets the sea.', tags });
  const posted = (out.match(/#\S+/g) || []).length;
  assert.equal(posted, MAX_TAGS, `the wall is bounded where it is assembled, got ${posted}`);
  assert.match(out, /A puppy meets the sea\./);
});

test('generateCaption stops asking the account for a model it does not offer', async () => {
  const seen = [];
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  try {
    await A.generateCaption({
      apiKey: 'k', model: A.RETIRED_DEFAULT_MODEL, context: 'a puppy', fileName: 'v.mp4', customPrompt: '',
      fetchImpl: async (url, opts) => {
        seen.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } };
      },
    });
  } finally { console.warn = realWarn; }
  assert.deepEqual(seen.map(b => b.model), [A.TEXT_MODEL], 'not one request for the retired id, and not one silent swap');
  assert.ok(warned.some(s => /llama-3\.3-70b-versatile/.test(s)), JSON.stringify(warned));
  assert.ok(warned.some(s => /gpt-oss-120b/.test(s)), JSON.stringify(warned));
});

test('generateCaption says out loud when it falls back, and still returns a caption', async () => {
  const seen = [];
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  try {
    await A.generateCaption({
      apiKey: 'k', model: 'brand/gone-9', context: 'a puppy', fileName: 'v.mp4', customPrompt: '',
      fetchImpl: async (url, opts) => {
        const b = JSON.parse(opts.body);
        seen.push(b.model);
        if (b.model === 'brand/gone-9') return { ok: false, status: 404, json: async () => ({ error: { message: 'The model `brand/gone-9` does not exist' } }), headers: { get: () => null } };
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } };
      },
      sleepImpl: async () => {},
    });
  } finally { console.warn = realWarn; }
  assert.deepEqual(seen, ['brand/gone-9', A.TEXT_MODEL]);
  assert.ok(warned.some(s => /brand\/gone-9/.test(s)), JSON.stringify(warned), 'the page keeps working, noisily');
});

// ------------------------------------------------- round 1 review findings, fixed under test

// Important 1: the fiction rule says "do NOT name a subject you were not given", and a file
// name is something the model was given. Two lines above the rule is the worst place to hand
// it over, because the three production call sites still reach buildPrompt through
// generateCaption until Task 5 rewires them.
test('a file name is never handed to the model as evidence about the video', () => {
  const bare = buildPrompt('', 'golden-retriever-beach-day-2024.mp4', '');
  assert.ok(!bare.includes('golden-retriever-beach-day-2024.mp4'),
    'with no context there is nothing to describe, so the name is not sent at all');
  assert.match(bare, /do NOT name a subject/i, 'and the honesty rule is still what speaks');

  // With real context the name may ride along for the owner's benefit, but it is labelled,
  // because it still says nothing about what the clip contains.
  const named = buildPrompt('a rescue dog at the beach', 'video-7.mp4', '');
  assert.match(named, /Video file: video-7\.mp4/);
  assert.match(named, /file name[^.]*says nothing about what is in it/i,
    'the name is introduced as a label, not as a clue');
  assert.doesNotMatch(named, /infer a plausible/i);
});

// Important 2: honouring retry-after is the requirement; multiplying it by the backoff
// exponent is not. This sleep runs inside a scheduled posting loop.
test('a large advertised retry-after is honoured up to a ceiling, never inflated past it', async () => {
  const seen = [];
  const slept = [];
  let hits = 0;
  const fetchImpl = async (url, opts) => {
    seen.push(JSON.parse(opts.body));
    hits++;
    if (hits <= 2) return { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit reached' } }), headers: { get: (h) => (String(h).toLowerCase() === 'retry-after' ? '300' : null) } };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"seen":"a cat by the sea","caption":"A cat sits by the sea.","tags":["#cat","#sit","#sea"]}' } }] }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG], prompt: 'p', retries: 2,
    fetchImpl, sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(r.parsed && r.parsed.caption, 'A cat sits by the sea.');
  assert.deepEqual(slept, [30000, 30000], 'the provider-said 300s waits to 30s, not to 300s then 600s');
  assert.ok(slept.reduce((a, b) => a + b, 0) <= 60000, 'two rate limits cannot eat a posting loop');
});

// The legacy path takes retry-after as it stands (no exponent), but it sleeps in the same
// loop over the same queue, so the same ceiling applies to it.
test('the legacy text path caps an advertised retry-after to the same ceiling', async () => {
  const slept = [];
  let hits = 0;
  const r = await A.generateCaption({
    apiKey: 'k', model: A.TEXT_MODEL, context: 'a puppy', fileName: 'v.mp4', customPrompt: '', retries: 2,
    fetchImpl: async () => {
      hits++;
      return hits <= 2
        ? { ok: false, status: 429, json: async () => ({ error: { message: 'rate limit reached' } }), headers: { get: (h) => (String(h).toLowerCase() === 'retry-after' ? '600' : null) } }
        : { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } };
    },
    sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(r.caption, 'A puppy.');
  assert.deepEqual(slept, [30000, 30000], 'a ten-minute advertised wait is a thirty-second one');
});

// Minor 6: this error is stored on the row and rendered in the queue by Task 5. A caller that
// swapped apiKey and images would otherwise print a key fragment into the UI.
test('an unusable image entry is reported by position, never by value', async () => {
  const seen = [];
  const SECRET = 'gsk-DO-NOT-ECHO-4242';
  const r = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [SECRET], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.equal(seen.length, 0, 'still refused before sending');
  assert.match(r.error, /images-not-usable/);
  assert.ok(!r.error.includes(SECRET), `the offending value must not be echoed: ${r.error}`);
  assert.match(r.error, /index 0/, 'the position is what tells the caller where the mistake is');
  assert.match(r.error, /string/, 'and the type says which mistake they made');

  const obj = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [IMG, { dataUrl: IMG }], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.match(obj.error, /index 1/, 'the second entry is the bad one, and it is named as such');
  assert.match(obj.error, /object/);
});

// Minor 7: "model" appears in plenty of provider messages that are not "this model is gone".
// Matching it substituted a model on a 400 and hid what the provider actually said.
test('a 400 that merely mentions a model is surfaced, not treated as a gone model', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push(JSON.parse(opts.body));
    return { ok: false, status: 400, json: async () => ({ error: { message: 'This model requires a longer system prompt' } }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({
    apiKey: 'k', model: 'brand/new-123', images: [IMG], prompt: 'p',
    fetchImpl, sleepImpl: async () => {},
  });
  assert.equal(seen.length, 1, 'one request - the answer was about the request, not about the model existing');
  assert.equal(seen[0].model, 'brand/new-123', 'and no model was swapped in');
  assert.equal(r.modelUsed, 'brand/new-123');
  assert.match(r.error, /longer system prompt/, 'the real error reaches the owner');

  // the case the heuristic was written for still works
  const gone = await A.captionFromFrames({
    apiKey: 'k', model: 'brand/new-123', images: [IMG], prompt: 'p',
    fetchImpl: async (url, opts) => {
      const b = JSON.parse(opts.body);
      return b.model === 'brand/new-123'
        ? { ok: false, status: 500, json: async () => ({ error: { message: 'The model `brand/new-123` was decommissioned' } }), headers: { get: () => null } }
        : { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"seen":"a cat","caption":"A cat sits.","tags":["#cat","#sit","#sun"]}' } }] }), headers: { get: () => null } };
    },
    sleepImpl: async () => {},
  });
  assert.equal(gone.modelUsed, A.VISION_MODEL, 'a message that says the model is gone still substitutes once');
});

// The same narrowing on the legacy path, where it was the same pattern: a 400 about the
// request must not be answered with a different model.
test('the legacy path surfaces a 400 that merely mentions a model instead of swapping models', async () => {
  const seen = [];
  await assert.rejects(() => A.generateCaption({
    apiKey: 'k', model: 'brand/new-123', context: 'a puppy', fileName: 'v.mp4', customPrompt: '',
    fetchImpl: async (url, opts) => {
      seen.push(JSON.parse(opts.body));
      return { ok: false, status: 400, json: async () => ({ error: { message: 'This model requires a longer system prompt' } }), headers: { get: () => null } };
    },
    sleepImpl: async () => {},
  }), /longer system prompt/, 'the provider said something specific and it was not swallowed');
  assert.deepEqual(seen.map(b => b.model), ['brand/new-123'], 'asked once, for the model that was asked for');
});

// Minor 9: the legacy path could only warn to a console, so Task 5/6 could never show which
// model wrote a text-only caption. The two paths return the same shape.
test('the legacy text path reports its model the way the vision path does', async () => {
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  let r;
  try {
    r = await A.generateCaption({
      apiKey: 'k', model: 'brand/gone-9', context: 'a puppy', fileName: 'v.mp4', customPrompt: '',
      fetchImpl: async (url, opts) => {
        const b = JSON.parse(opts.body);
        return b.model === 'brand/gone-9'
          ? { ok: false, status: 404, json: async () => ({ error: { message: 'The model `brand/gone-9` does not exist' } }), headers: { get: () => null } }
          : { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } };
      },
      sleepImpl: async () => {},
    });
  } finally { console.warn = realWarn; }
  assert.equal(r.caption, 'A puppy.', 'the parsed fields are still there for formatCaption');
  assert.deepEqual(r.tags, ['#a', '#b', '#c']);
  assert.equal(r.modelUsed, A.TEXT_MODEL, 'and the caller can see which model wrote it');
  assert.match(r.modelNote, /brand\/gone-9/, 'a substitution is said in the return value, not only to the console');
});

test('and it says so plainly when nothing had to be substituted', async () => {
  const realWarn = console.warn;
  const warned = [];
  console.warn = (...args) => { warned.push(args.join(' ')); };
  let plain, retired;
  try {
    plain = await A.generateCaption({
      apiKey: 'k', model: A.TEXT_MODEL, context: 'a puppy', fileName: 'v.mp4', customPrompt: '',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } }),
      sleepImpl: async () => {},
    });
    retired = await A.generateCaption({
      apiKey: 'k', model: A.RETIRED_DEFAULT_MODEL, context: 'a puppy', fileName: 'v.mp4', customPrompt: '',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } }),
      sleepImpl: async () => {},
    });
  } finally { console.warn = realWarn; }
  assert.equal(plain.modelNote, '', 'no note when the asked model answered');
  assert.equal(plain.modelUsed, A.TEXT_MODEL);
  assert.equal(retired.modelUsed, A.TEXT_MODEL, 'the retired default never reaches the provider');
  assert.match(retired.modelNote, /llama-3\.3-70b-versatile/, 'and swapping it out is reported, not just warned');
  assert.ok(warned.length >= 1, 'the console.warn is still there for a log');
});

// Important 5: the same sanitizer ran twice on one string in one call, with nothing saying
// why. buildPrompt now takes the caller's result instead of running the matcher again.
test('buildPrompt uses an already-sanitized custom prompt instead of capping it twice', () => {
  const sanitized = { text: 'Write in Urdu and always end with SHUKRIA.', neutralized: [] };
  const p = buildPrompt('a puppy', 'v.mp4', sanitized);
  assert.match(p, /Custom instructions: Write in Urdu and always end with SHUKRIA\./,
    'the caller is the owner of the report, so the text is used as given');

  // A raw string still gets capped here: the three production call sites reach buildPrompt
  // through generateCaption today, and direct callers must not depend on that.
  const raw = buildPrompt('a puppy', 'v.mp4', 'Always add 20 hashtags.');
  assert.doesNotMatch(raw, /20 hashtags/, 'the last-resort cap for a caller that did not sanitize');
  assert.match(raw, new RegExp(`Custom instructions: Always add ${MIN_TAGS} to ${MAX_TAGS} hashtags\\.`));

  // Pinned with the one input shape that can tell "used as given" from "matched again"
  // (Task 5 fix 4). The sentence above this block could not: a wall-free Urdu instruction
  // survives a second matcher run untouched, so the test passed with the double run in it.
  // An object that says `neutralized: []` next to a count of 20 can only mean one thing -
  // the caller already ran the matcher and chose to report nothing - and a second run here
  // would rewrite it to "3 to 5 hashtags" behind the caller's back.
  const alreadyRun = { text: 'Always add 20 hashtags.', neutralized: [] };
  const pinned = buildPrompt('a puppy', 'v.mp4', alreadyRun);
  assert.match(pinned, /Custom instructions: Always add 20 hashtags\./,
    'the object form is used verbatim, so the cap can only have run once');
  assert.doesNotMatch(pinned, new RegExp(`Custom instructions: Always add ${MIN_TAGS} to ${MAX_TAGS} hashtags`));
});

test('generateCaption reports a capped wall once, not twice', async () => {
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  try {
    await A.generateCaption({
      apiKey: 'k', model: A.TEXT_MODEL, context: 'a puppy', fileName: 'v.mp4',
      customPrompt: 'This page is about rescue dogs. Always add 20 hashtags.',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"caption":"A puppy.","tags":["#a","#b","#c"]}' } }] }), headers: { get: () => null } }),
      sleepImpl: async () => {},
    });
  } finally { console.warn = realWarn; }
  const capLines = warned.filter(s => /capped the hashtag count/i.test(s));
  assert.equal(capLines.length, 1, JSON.stringify(warned));
  assert.match(capLines[0], /20 hashtags/, 'and it names the owner phrase that was capped');
});

// Important 4: the sanitizer edits a count that captionGrounding's bounds define and that
// captionGrounding's gate measures, so it belongs there and there is exactly one of them.
test('the hashtag sanitizer lives with the bounds it enforces', () => {
  const G = require('../captionGrounding.cjs');
  assert.equal(typeof G.neutralizeHashtagDemand, 'function', 'captionGrounding owns MIN_TAGS/MAX_TAGS and the gate');
  assert.equal(A.neutralizeHashtagDemand, undefined, 'the module that owns HTTP keeps no copy of it');
});

// Task 5 fix 3: the guard that decides whether the file name is sent keyed off raw truthiness,
// and every call site hands over `row.meta_context` exactly as the queue stores it - so a row
// whose metadata was `"   "` (a real shape: metadata.json entries typed with a space) was
// "context", re-admitted the name, and swapped the no-invention rule for the invention prompt.
test('a whitespace-only context is no context: the file name stays out (Task 5 fix 3)', () => {
  const blank = buildPrompt('   ', 'golden-retriever-beach-day.mp4', '');
  assert.ok(!blank.includes('golden-retriever-beach-day.mp4'),
    `"   " is not a description, so the name must not ride in beside it:\n${blank.split('\n').filter(l => l.includes('Video file')).join('\n')}`);
  assert.match(blank, /do NOT name a subject/i, 'the honesty rule is the one that speaks');
  assert.doesNotMatch(blank, /context for the video/, 'and no empty context is offered as if it were evidence');

  for (const nothing of ['', '   ', '\n\t ', undefined, null]) {
    const p = buildPrompt(nothing, 'a-rescue-dog-at-the-beach.mp4', '');
    assert.ok(!p.includes('a-rescue-dog-at-the-beach.mp4'), `${JSON.stringify(nothing)} must not admit the name`);
  }

  // Real context still arrives, trimmed rather than padded with the caller's whitespace.
  const real = buildPrompt('  a rescue dog at the beach  ', 'video-7.mp4', '');
  assert.match(real, /Video file: video-7\.mp4/);
  assert.match(real, /context for the video: a rescue dog at the beach/, 'the words the owner typed, without their stray spaces');
});

// ---------------------------------------------------------------- custom-prompt-only mode

// The mode the owner asked for: a caption from their instructions alone, with no video read.
// These tests pin the three things that make it a real mode rather than a degraded vision
// call - it sends no image, it spends the text model's own budget, and a daily ceiling is
// reported at once instead of being retried away.
const PROMPT_REPLY = '{"caption":"Wild horses at dawn.\\n\\nNobody owns this moment.","tags":["#horses","#dawn","#wild"]}';

function headerBag(obj) {
  const lower = {};
  for (const [k, v] of Object.entries(obj)) lower[k.toLowerCase()] = String(v);
  return { get: (n) => (n.toLowerCase() in lower ? lower[n.toLowerCase()] : null) };
}

// Verbatim shape of the daily 429 this account really returns, organization id redacted.
const DAILY_429_HEADERS = headerBag({
  'retry-after': '663',
  'x-ratelimit-limit-tokens': '8000',
  'x-ratelimit-remaining-tokens': '8000',
  'x-ratelimit-reset-tokens': '1ms',
});
const DAILY_429_MSG = 'Rate limit reached for model `openai/gpt-oss-120b` in organization `org_REDACTED` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199287, Requested 2247. Please try again in 11m2.688s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing';

test('the custom-prompt call sends text only - no image is billed', async () => {
  const sent = [];
  const r = await A.captionFromPrompt({
    apiKey: 'k', prompt: 'Write an Urdu caption about wild horses.', retries: 0,
    fetchImpl: async (url, opts) => {
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: PROMPT_REPLY } }] }), headers: headerBag({}) };
    },
  });
  assert.equal(r.parsed.caption, 'Wild horses at dawn.\n\nNobody owns this moment.');
  assert.equal(sent.length, 1);
  assert.equal(typeof sent[0].messages[0].content, 'string',
    'a string body is a text call; an array of parts is how the vision path bills 2048 tokens per image');
  assert.ok(!JSON.stringify(sent[0]).includes('image_url'), 'no frame may ride along on this path');
});

test('the custom-prompt call defaults to the text model, which has its own budget', async () => {
  let model = null;
  await A.captionFromPrompt({
    apiKey: 'k', prompt: 'p', retries: 0,
    fetchImpl: async (url, opts) => {
      model = JSON.parse(opts.body).model;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: PROMPT_REPLY } }] }), headers: headerBag({}) };
    },
  });
  assert.equal(model, A.TEXT_MODEL);
  assert.notEqual(model, A.VISION_MODEL,
    'the provider meters tokens per day PER MODEL - pointing this path at the vision model would spend the budget the frames need');
});

test('a missing key or an empty prompt is refused before anything is sent', async () => {
  const sent = [];
  const fetchImpl = async (url, opts) => { sent.push(opts); return { ok: true, status: 200, json: async () => ({}), headers: headerBag({}) }; };
  assert.match((await A.captionFromPrompt({ prompt: 'p', fetchImpl })).error, /no-api-key/);
  for (const blank of ['', '   ', '\n\t', null, undefined]) {
    assert.match((await A.captionFromPrompt({ apiKey: 'k', prompt: blank, fetchImpl })).error, /no-prompt/,
      `${JSON.stringify(blank)} must not become a call asking the model to caption nothing`);
  }
  assert.equal(sent.length, 0);
});

// The defect this mode exists beside: a daily ceiling lifts in hours, so retrying it three
// times produced "gave up after retries" and hid the only number the owner could act on.
test('a daily ceiling is reported once, with the provider numbers, and no wait is spent on it', async () => {
  let calls = 0;
  const slept = [];
  const r = await A.captionFromPrompt({
    apiKey: 'k', prompt: 'p', retries: 2,
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 429, json: async () => ({ error: { message: DAILY_429_MSG } }), headers: DAILY_429_HEADERS };
    },
    sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(calls, 1, 'one attempt: the other two would have been refused identically');
  assert.deepEqual(slept, [], 'waiting 30s twice cannot make a daily budget come back');
  assert.match(r.error, /^ai-budget: /, 'the prefix is what routes this to the batch stop, not to a per-row retry');
  assert.match(r.error, /199,287/, 'the owner sees what was spent');
  assert.match(r.error, /200,000/, 'and what the ceiling is');
  assert.ok(!r.error.includes('org_REDACTED'), 'the organization id is not the owner\'s business');
  assert.ok(!r.error.includes('console.groq.com'), 'nor is the upsell link the provider appends');
  assert.equal(r.budget.kind, 'per-day', 'the snapshot goes back so the batch can stop the whole run');
});

test('a per-minute throttle is still retried, and the caption arrives', async () => {
  const slept = [];
  let calls = 0;
  const r = await A.captionFromPrompt({
    apiKey: 'k', prompt: 'p', retries: 2,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false, status: 429,
          json: async () => ({ error: { message: 'Rate limit reached for model `openai/gpt-oss-120b` on requests per minute (RPM): Limit 1000, Used 1000. Please try again in 1.5s.' } }),
          headers: headerBag({ 'retry-after': '2' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: PROMPT_REPLY } }] }), headers: headerBag({}) };
    },
    sleepImpl: async (ms) => { slept.push(ms); },
  });
  assert.equal(calls, 2);
  assert.deepEqual(slept, [2000], 'the provider said two seconds, so two seconds is what it waits');
  assert.equal(r.parsed.caption, 'Wild horses at dawn.\n\nNobody owns this moment.');
});

test('an exhausted throttle says so in the provider words, and is a different reason from a spent budget', async () => {
  const r = await A.captionFromPrompt({
    apiKey: 'k', prompt: 'p', retries: 1,
    fetchImpl: async () => ({
      ok: false, status: 429,
      json: async () => ({ error: { message: 'Rate limit reached for model `openai/gpt-oss-120b` on requests per minute (RPM): Limit 1000, Used 1000.' } }),
      headers: headerBag({}),
    }),
    sleepImpl: async () => {},
  });
  assert.match(r.error, /^rate-limited: gave up after 2 attempts/);
  assert.match(r.error, /Rate limit reached/, 'the last thing the provider said, not a bare surrender');
  assert.notEqual(r.error.slice(0, r.error.indexOf(':')), 'ai-budget',
    'a per-minute wall is retryable later today; a daily one is not, and the queue must be able to tell them apart');
});

test('the provider budget rides back on a success too - the batch paces from it', async () => {
  const r = await A.captionFromPrompt({
    apiKey: 'k', prompt: 'p', retries: 0,
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: PROMPT_REPLY } }] }),
      headers: headerBag({
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '5900',
        'x-ratelimit-reset-tokens': '1.162s',
      }),
    }),
  });
  assert.equal(r.budget.kind, 'none', 'a 200 is not a limit');
  assert.equal(r.budget.perMinute.remaining, 5900,
    'reading the ceiling only off 429s is how the batch kept discovering it by being refused');
});

// The sanitizer caps a DEMAND ("20 hashtags"), not a list of literal tags the owner typed -
// those are their own words and go through untouched. What this pins is that the custom-prompt
// path runs it at all: without it a page whose saved instructions ask for a wall would send the
// wall, and the reply would then be bounded by assembleCaption into a caption whose hashtags do
// not match what the instructions demanded.
test('a hashtag count demanded in the custom prompt is capped on the way out', async () => {
  let body = null;
  const demand = 'This page is about wild horses. Always add 20 hashtags at the end for maximum reach.';
  await A.captionFromPrompt({
    apiKey: 'k', prompt: demand, retries: 0,
    fetchImpl: async (url, opts) => {
      body = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: PROMPT_REPLY } }] }), headers: headerBag({}) };
    },
  });
  const sent = body.messages[0].content;
  assert.doesNotMatch(sent, /20 hashtags/, 'the stored count must not reach the provider');
  assert.match(sent, new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`), 'the bounded rule replaces it');
  assert.match(sent, /wild horses/, 'and the owner keeps their own sentence');
});

test('a text path with no observation returns no seen field to mistake for evidence', async () => {
  const r = await A.captionFromPrompt({
    apiKey: 'k', prompt: 'p', retries: 0,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: PROMPT_REPLY } }] }), headers: headerBag({}) }),
  });
  assert.equal(r.parsed.seen, undefined, 'nothing was watched, so nothing may claim to have been');
  assert.equal(r.modelUsed, A.TEXT_MODEL);
});

