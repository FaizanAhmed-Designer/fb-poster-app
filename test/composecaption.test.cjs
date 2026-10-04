// The whole point of the deps seam: every outcome a clip can produce, tested without
// ffmpeg, without a key and without the internet.
//
// What each test pins is a RULE, and every rule here has a mutation behind it: delete the
// rule from captionCompose.cjs and the test that owns it goes red. The invariants at the
// bottom are the ones the whole feature rests on - `ok:false` never carries a caption, and
// nothing the orchestrator returns can make a reel stop posting.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const C = require('../captionCompose.cjs');
const {
  composeCaptionForRow, runCaptionBatch, GROUND_REASONS, DEFAULT_DEPS,
  captionFramesDir, CAPTION_CLIP_BUDGET_MS, CAPTION_BATCH_BUDGET_MS, CAPTION_ROW_GAP_MS,
} = C;

const SETTINGS = { ai_api_key: 'k', ai_vision_model: 'qwen/qwen3.8-27b', ai_prompt: '' };
const ROW = { id: '1', file_path: 'C:\\v\\a.mp4', file_name: 'a.mp4', file_hash: 'h'.repeat(16), meta_context: '', page_id: 'p1' };
// The brief's fixture, with `seen` widened to cover its own caption and tags. The plan wrote
// these strings before the gate was tightened in review (inflection-only stemming, distinct
// words on both sides of the ratio): with the brief's `seen`, `#beach` was an unsupported tag
// and the happy path was refused. The gate is the spec, so the fixture is what moved.
const GOOD = { seen: 'a golden retriever puppy running through shallow sea water at sunset, wet sand, wide beach, small waves', caption: 'First time the puppy met the sea.\n\nShallow water, sunset, no idea what to do with the waves.', tags: ['#puppy', '#beach', '#sunset'] };

const ONE_FRAME = [{ dataUrl: 'data:image/jpeg;base64,AA==' }];
const frames = (ok = true, files = ONE_FRAME) => async () => ({ ok, files, reason: ok ? '' : 'no-ffmpeg' });
const model = (parsed) => async () => ({ parsed, modelUsed: 'qwen/qwen3.8-27b', modelNote: '' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- the brief's eight

test('a grounded caption comes back assembled, with what was seen kept alongside it', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: model(GOOD) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reason, '');
  assert.match(r.caption, /First time the puppy met the sea/);
  assert.match(r.caption, /#puppy #beach #sunset$/m);
  assert.equal(r.seen, GOOD.seen);
  assert.ok(r.caption.length < 500);
});

test('no ffmpeg means no caption, and the reason is the machine-readable one', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(false, []), model: model(GOOD) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-ffmpeg');
  assert.equal(r.caption, '');
});

test('the provider error is carried through, not swallowed', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: async () => ({ parsed: null, error: 'provider-error: Groq HTTP 401', modelNote: '' }),
  });
  assert.equal(r.reason, 'provider-error');
  assert.match(r.detail, /401/);
});

test('a caption the frames do not support is discarded rather than shortened', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: model({ ...GOOD, caption: 'Luxury yacht cruise on the Amalfi Coast with Captain Mario at dusk.', tags: ['#yacht', '#amalfi', '#luxury', '#sea'] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
  assert.equal(r.caption, '', 'nothing reaches the queue that was not supported');
  assert.equal(r.seen, GOOD.seen, 'but the observation is kept, so the owner can see what it saw');
});

test('too many tags is a grounding failure, not something to trim silently', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: model({ ...GOOD, tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
});

test('a reply with no observation cannot become a caption at all', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: model({ seen: '', caption: 'lovely day', tags: ['#sun'] }) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
});

test('an owner note is passed into the prompt and can rescue a detail', async () => {
  let prompt = '';
  const r = await composeCaptionForRow({ ...ROW, meta_context: 'rescue dog, first beach day' }, SETTINGS, {
    frames: frames(),
    // The brief's line was "Two months after the rescue, the puppy met the sea." - the gate
    // refuses it on its own terms (four of seven distinct words - two, months, after, met - are
    // in neither the frames nor the note, and the stemmer deliberately does not fold `met` onto
    // `meet`). What the test is about is the note licensing a word the frames cannot show, so
    // `rescue` stays and the sentence is rewritten to clear the 0.5 ratio.
    model: async ({ promptText }) => { prompt = promptText; return { parsed: { ...GOOD, caption: 'The rescue puppy found the sea. Shallow water, sunset waves.' }, modelNote: '' }; },
  });
  assert.match(prompt, /rescue dog, first beach day/);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.caption, /rescue/, 'the detail the note supplied is what the caption says');
});

// Adapted from the brief, which was written before RULING-16: the deadline needed a reason of
// its own, so the set is the brief's seven plus `caption-timeout`. Asserted with deepEqual on
// purpose - a reason name must not be invented at a call site, it has to be added here, where
// Task 6's UI mapping and Task 8's audit can see it.
test('every reason the feature can produce is a known one', () => {
  assert.deepEqual([...GROUND_REASONS].sort(), ['caption-timeout', 'missing-file', 'no-api-key', 'no-ffmpeg', 'no-frames', 'not-grounded', 'provider-error', 'unreadable-video'].sort());
});

// ---------------------------------------------------------------- every other outcome

test('no key: no caption, and neither the decoder nor the provider is even asked', async () => {
  let framesAsked = 0, modelAsked = 0;
  const r = await composeCaptionForRow(ROW, { ...SETTINGS, ai_api_key: '' }, {
    frames: async () => { framesAsked++; return { ok: true, files: ONE_FRAME }; },
    model: async () => { modelAsked++; return { parsed: GOOD }; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-api-key');
  assert.equal(r.caption, '');
  assert.match(r.detail, /Groq API key/i, 'the owner is told what to do about it');
  assert.deepEqual([framesAsked, modelAsked], [0, 0], 'a page with no key must not burn ffmpeg time or tokens');
});

for (const reason of ['missing-file', 'unreadable-video', 'no-frames']) {
  test(`the decoder's own reason '${reason}' arrives on the row with the sentence that goes with it`, async () => {
    const r = await composeCaptionForRow(ROW, SETTINGS, {
      frames: async () => ({ ok: false, files: [], reason, note: `the decoder said: ${reason}` }),
      model: model(GOOD),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, reason);
    assert.equal(r.caption, '');
    assert.equal(r.detail, `the decoder said: ${reason}`);
  });
}

test('a reason nobody named is still answered, as no-frames', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: async () => ({ ok: false, files: [], reason: 'disk-on-fire', note: 'the drive is gone' }),
    model: model(GOOD),
  });
  assert.equal(r.reason, 'no-frames');
  assert.equal(r.detail, 'the drive is gone');
});

test('a decoder that says ok with nothing in it is no-frames, not a blank request', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: async () => ({ ok: true, files: [], reason: '', note: '' }),
    model: async () => ({ parsed: null, error: 'no-frames', modelNote: 'No frame could be read from the video.' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-frames');
  assert.equal(r.caption, '');
});

test('a provider that answers "no key" is reported as no-api-key, not as an outage', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: async () => ({ parsed: null, error: 'no-api-key', modelNote: 'Add your Groq API key in Settings.' }),
  });
  assert.equal(r.reason, 'no-api-key');
  assert.equal(r.modelNote, 'Add your Groq API key in Settings.');
});

test('a decoder that breaks its own contract still cannot reject the caller', async () => {
  // frameExtract promises to resolve. A future edit that breaks it, or a stub that breaks it,
  // must still not turn into an unhandled rejection in front of the import.
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: async () => { throw new Error('the decoder threw'); },
    model: model(GOOD),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-frames');
  assert.equal(r.caption, '');
  assert.match(r.detail, /decoder threw/);
});

test('a provider that throws is a provider-error, and the caller still gets an answer', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: async () => { throw new Error('socket hang up'); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'provider-error');
  assert.equal(r.caption, '');
  assert.match(r.detail, /socket hang up/);
});

test('a reply that is not an object is refused as not grounded, with the reason kept', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: async () => ({ parsed: 'a string', modelNote: '' }) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
  assert.match(r.detail, /not an object/i);
});

test('the prompt the model is asked with names the page and carries the owner instructions', async () => {
  let args = null;
  await composeCaptionForRow(ROW, { ...SETTINGS, ai_prompt: 'Write in British English.', pageName: 'Puppy Days' }, {
    frames: frames(),
    model: async (a) => { args = a; return { parsed: GOOD, modelUsed: 'm', modelNote: '' }; },
  });
  assert.match(args.promptText, /Puppy Days/);
  assert.match(args.promptText, /Write in British English\./);
  assert.equal(args.promptText, args.prompt, 'the same text under both names, so no caller can send an empty part');
  assert.deepEqual(args.images, ['data:image/jpeg;base64,AA=='], 'the frame payloads, never the frame objects');
  assert.equal(args.apiKey, 'k');
  assert.equal(args.model, 'qwen/qwen3.8-27b');
});

test('with no vision model configured the account-verified default is asked for', async () => {
  // getSettings() runs today's settings through mergeSettings, which has no ai_vision_model
  // key at all (Task 6 adds it), so the fall-back is the production path, not a corner case.
  let asked = null;
  await composeCaptionForRow(ROW, { ai_api_key: 'k' }, {
    frames: frames(),
    model: async (a) => { asked = a.model; return { parsed: GOOD, modelNote: '' }; },
  });
  assert.equal(asked, require('../aicaption.cjs').VISION_MODEL);
});

// ---------------------------------------------------------------- RULING-15: zero tags

test('an owner who asked for no hashtags gets a caption with no tag line, not no caption', async () => {
  const r = await composeCaptionForRow(ROW, { ...SETTINGS, ai_prompt: 'This page is about rescue dogs. No hashtags.' }, {
    frames: frames(),
    model: model({ ...GOOD, tags: [] }),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reason, '', 'the gate must not report a refusal it was told to accept');
  assert.equal(r.caption, GOOD.caption.trim(), 'the caption posts, with no tag line');
  assert.ok(!r.caption.includes('#'), `no hashtags were asked for and none may appear: ${r.caption}`);
});

test('the same choice made in the note for one clip is honoured too', async () => {
  const r = await composeCaptionForRow({ ...ROW, meta_context: 'puppy, beach, no tags please' }, SETTINGS, {
    frames: frames(),
    model: model({ ...GOOD, tags: [] }),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!r.caption.includes('#'), r.caption);
});

test('asking for none does not mean accepting a wall: tags the owner refused are dropped', async () => {
  const r = await composeCaptionForRow(ROW, { ...SETTINGS, ai_prompt: 'Never add hashtags.' }, {
    frames: frames(),
    model: model({ ...GOOD, tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] }),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!r.caption.includes('#'), `the model ignored the instruction, the tag line still goes: ${r.caption}`);
});

test('"no more than 5 hashtags" is a count, not a demand for none, so the floor still applies', async () => {
  const r = await composeCaptionForRow(ROW, { ...SETTINGS, ai_prompt: 'No more than 5 hashtags.' }, {
    frames: frames(),
    model: model({ ...GOOD, tags: [] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded', 'the app floor of 3 is what this owner is short of');
});

test('an owner who said nothing still has to clear the 3-to-5 tag rule', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: model({ ...GOOD, tags: [] }) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
  assert.match(r.detail, /at least 3/i);
});

test('the zero-tag ruling does not loosen the caption rule', async () => {
  const r = await composeCaptionForRow(ROW, { ...SETTINGS, ai_prompt: 'no hashtags' }, {
    frames: frames(),
    model: model({ ...GOOD, caption: 'Luxury yacht cruise on the Amalfi Coast with Captain Mario at dusk.', tags: [] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
  assert.equal(r.caption, '');
});

// ---------------------------------------------------------------- RULING-16: deadlines

test('a clip that outlives its own deadline is answered, not hung', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: async () => { await sleep(60); return { ok: true, files: ONE_FRAME }; },
    model: model(GOOD),
  }, { clipBudgetMs: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'caption-timeout');
  assert.equal(r.caption, '', 'a caption that arrived after the deadline is not posted');
  assert.match(r.detail, /deadline|budget/i);
});

test('a deadline that never fires leaves no timer behind', async () => {
  // `getActiveResourcesInfo()` cannot see this: an unref'd handle is deliberately invisible to
  // it, so "the process would stay alive" is not the failure mode left after unref'ing. The real
  // one is an armed 7-minute timer per caption that nobody owns. So the rule is asserted where
  // it lives - every timeout this call installs is uninstalled before it returns - by intercepting
  // only the exact delay the test asked for, so no other code in the process is disturbed.
  const DELAY = 120_000;
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const installed = [];
  const cleared = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const h = realSet(fn, ms, ...rest);
    if (ms === DELAY) installed.push(h);
    return h;
  };
  globalThis.clearTimeout = (h) => { cleared.push(h); return realClear(h); };
  try {
    const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: model(GOOD) }, { clipBudgetMs: DELAY });
    assert.equal(r.ok, true, JSON.stringify(r));
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
  assert.equal(installed.length, 1, 'one deadline was installed for one caption');
  assert.ok(cleared.includes(installed[0]), `the deadline was left armed for ${DELAY}ms: ${JSON.stringify(cleared.length)} clears seen`);
});

test('the budgets are long enough for the slowest clip that can still succeed', () => {
  // Measured worst legit vision path: 3 attempts x 75 s request timeout + 2 capped 30 s waits
  // = 285 s, plus the decoder's own 15 s probe and 3 x 30 s frames = 105 s. 390 s together, so
  // a shorter clip budget would cancel captions that were going to arrive.
  assert.ok(CAPTION_CLIP_BUDGET_MS >= 390_000, `${CAPTION_CLIP_BUDGET_MS} is below the measured worst case`);
  assert.ok(CAPTION_BATCH_BUDGET_MS < 25 * CAPTION_CLIP_BUDGET_MS, 'a 25-clip import must not be able to run for hours');
  assert.ok(CAPTION_BATCH_BUDGET_MS >= 600_000, 'a batch must still fit 25 clips at the measured 2-6 s each');
});

test('the batch runs the rows in order, one at a time, with a gap between them', async () => {
  const order = [];
  let live = 0, maxLive = 0;
  const slept = [];
  const r = await runCaptionBatch([{ id: 'a' }, { id: 'b' }, { id: 'c' }], {
    composeOne: async (row) => { live++; maxLive = Math.max(maxLive, live); order.push(row.id); await sleep(1); live--; return { ok: true, reason: '', caption: 'x', seen: 's' }; },
    refuseOne: async () => { throw new Error('the budget had room, so nothing should have been refused'); },
    sleepImpl: async (ms) => { slept.push(ms); },
    budgetMs: 10_000,
  });
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(maxLive, 1, 'two vision calls at once would double the owner’s rate-limit exposure');
  assert.deepEqual(slept, [CAPTION_ROW_GAP_MS, CAPTION_ROW_GAP_MS], 'the gap goes between rows, never before the first or after the last');
  assert.equal(r.done, 3);
  assert.equal(r.grounded, 3);
  assert.deepEqual(r.failed, []);
});

test('the batch budget refuses the rows it cannot fit, and each refused row still gets a named reason', async () => {
  const clock = { t: 0 };
  const ran = [];
  const refused = [];
  const r = await runCaptionBatch([{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }], {
    composeOne: async (row, opts) => { ran.push({ id: row.id, clipBudgetMs: opts.clipBudgetMs }); clock.t += 20; return { ok: true, reason: '', caption: 'x', seen: 's' }; },
    // The loop does not write and does not know about the queue: it hands the caller the same
    // result shape composeOne returned, so the row is persisted exactly once either way.
    refuseOne: async (row, res) => { refused.push({ id: row.id, reason: res.reason, ok: res.ok, caption: res.caption }); clock.t += 20; },
    budgetMs: 50, gapMs: 0, now: () => clock.t,
  });
  assert.deepEqual(ran.map(x => x.id), ['1', '2', '3'], 'the fourth row was never started');
  assert.equal(refused.length, 1, 'a refused row is still answered, so the owner sees why it has no caption');
  assert.equal(refused[0].id, '4');
  assert.equal(refused[0].reason, 'caption-timeout');
  assert.equal(refused[0].ok, false);
  assert.equal(refused[0].caption, '');
  assert.equal(r.done, 4);
  assert.equal(r.grounded, 3);
  assert.deepEqual(r.failed, [{ id: '4', reason: 'caption-timeout' }]);
  assert.equal(r.refused, 1);
  assert.ok(r.ms >= 80, `the report carries the wall clock it used (${r.ms})`);
});

test('a row is never handed more clip time than the batch has left', async () => {
  const clock = { t: 0 };
  const given = [];
  await runCaptionBatch([{ id: '1' }, { id: '2' }], {
    composeOne: async (row, opts) => { given.push(opts.clipBudgetMs); clock.t += 30; return { ok: true, reason: '', caption: 'x', seen: 's' }; },
    refuseOne: async () => {},
    budgetMs: 40, gapMs: 0, now: () => clock.t, clipBudgetMs: 400_000,
  });
  assert.deepEqual(given, [40, 10], 'the second row gets the 10 ms the run has left, never the full clip budget: the composer\'s own deadline then answers it, so one clip cannot overrun the import');
});

test('one bad clip does not stop the batch, and nothing grounded is discarded with it', async () => {
  const asked = [];
  const r = await runCaptionBatch([{ id: '1' }, { id: '2' }, { id: '3' }], {
    composeOne: async (row) => {
      asked.push(row.id);
      if (row.id === '2') return { ok: false, reason: 'not-grounded', caption: '', seen: 'a cat', detail: 'nope' };
      return { ok: true, reason: '', caption: 'kept', seen: 'a dog' };
    },
    refuseOne: async () => {},
    budgetMs: 10_000, gapMs: 0,
  });
  assert.deepEqual(asked, ['1', '2', '3'], 'the run went on past the clip that failed');
  assert.equal(r.grounded, 2, 'the two good captions are counted, not lost with the bad one');
  assert.equal(r.failed.length, 1);
  assert.deepEqual(r.failed, [{ id: '2', reason: 'not-grounded' }]);
});

test('the batch needs both seams when there is work to do', async () => {
  // A caller that forgets refuseOne would silently drop the refused rows' reason, which is the
  // one thing RULING-16 promises the owner, so it is a programming error rather than a default.
  await assert.rejects(
    () => runCaptionBatch([{ id: '1' }], { composeOne: async () => ({ ok: true, reason: '' }) }),
    /composeOne\(\) and refuseOne\(\)/
  );
});

test('an empty batch reports zeros instead of throwing', async () => {
  const r = await runCaptionBatch([], { composeOne: async () => { throw new Error('never'); } });
  assert.deepEqual({ done: r.done, grounded: r.grounded, refused: r.refused, failed: r.failed }, { done: 0, grounded: 0, refused: 0, failed: [] });
});

// The brief's `DEFAULT_CAPTION_DEPS = { frames, model }`, pinned as the whole seam: a third
// production dependency would mean a third thing a hermetic test cannot stub.
test('the production deps are exactly the two seams', () => {
  assert.deepEqual(Object.keys(DEFAULT_DEPS).sort(), ['frames', 'model']);
  assert.equal(typeof DEFAULT_DEPS.frames, 'function');
  assert.equal(typeof DEFAULT_DEPS.model, 'function');
});

// ---------------------------------------------------------------- frames get their own dir

test('frames are written under a frames/ folder, never in the data-dir root', () => {
  const root = path.join(os.tmpdir(), 'fbposter-data-root');
  assert.equal(captionFramesDir({ FBPOSTER_DATA_DIR: root }), path.join(root, 'frames'));
  const fallback = captionFramesDir({});
  assert.equal(path.basename(fallback), 'frames', 'with no data dir the frames still get their own folder');
  assert.notEqual(path.resolve(fallback), path.resolve(root), 'and the folder is derived from the data dir, not hard-coded');
});

test('the decoder is handed the frames folder, not the data dir', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fbposter-dir-'));
  const previous = process.env.FBPOSTER_DATA_DIR;
  process.env.FBPOSTER_DATA_DIR = root;
  try {
    let given = null;
    // A stub `frames` - the real one would exec ffmpeg, which has no place in `npm test`.
    // What is under test is which directory the orchestrator hands to it.
    await composeCaptionForRow(ROW, SETTINGS, {
      frames: async ({ dir }) => { given = dir; return { ok: false, files: [], reason: 'no-ffmpeg', note: '' }; },
      model: model(GOOD),
    });
    assert.equal(given, path.join(root, 'frames'));
    assert.notEqual(given, root, 'the data-dir root is where nothing prunes them');
  } finally {
    if (previous === undefined) delete process.env.FBPOSTER_DATA_DIR; else process.env.FBPOSTER_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- secrets and invariants

test('the key is handed to the provider and never comes back in a string the queue can show', async () => {
  const secret = 'gsk_realownerkey1234567890abcdef';
  // Digits included on purpose: an OpenAI-shaped key is alphanumeric, and a scrub pattern that
  // forgets 0-9 lets this one through while still passing a letters-only fixture.
  const other = 'sk-abc123def456ghijklmnop789';
  let given = null;
  const r = await composeCaptionForRow(ROW, { ...SETTINGS, ai_api_key: secret }, {
    frames: frames(),
    model: async (a) => {
      given = a.apiKey;
      // Two shapes: one inside an `authorization: Bearer ...` echo, one bare in the provider's
      // own sentence - the bearer pattern would hide the second one if it were the only case.
      return { parsed: null, error: `provider-error: 401 for ${secret} with authorization: Bearer ${other}, and the fallback ${other} was refused too`, modelNote: '' };
    },
  });
  assert.equal(given, secret, 'the provider does need it');
  assert.equal(r.reason, 'provider-error');
  assert.ok(!r.detail.includes(secret), r.detail);
  assert.ok(!r.detail.includes(other), r.detail);
  assert.ok(!/gsk_/.test(r.detail) && !/sk-/.test(r.detail), r.detail);
  assert.ok(!/1234567890abcdef|abc123def456/.test(JSON.stringify(r)), JSON.stringify(r));
  assert.ok(r.detail.length <= 400, `the queue renders this, so it is bounded (${r.detail.length})`);
});

test('the two invariants hold for every outcome the orchestrator can produce', async () => {
  const scenarios = {
    'no key': { settings: { ...SETTINGS, ai_api_key: '' }, deps: { frames: frames(), model: model(GOOD) } },
    'no ffmpeg': { deps: { frames: frames(false, []), model: model(GOOD) } },
    'missing file': { deps: { frames: async () => ({ ok: false, files: [], reason: 'missing-file', note: 'gone' }), model: model(GOOD) } },
    'unreadable': { deps: { frames: async () => ({ ok: false, files: [], reason: 'unreadable-video', note: 'moov' }), model: model(GOOD) } },
    'no frames': { deps: { frames: async () => ({ ok: false, files: [], reason: 'no-frames', note: 'none survived' }), model: model(GOOD) } },
    'decoder threw': { deps: { frames: async () => { throw new Error('x'); }, model: model(GOOD) } },
    'provider threw': { deps: { frames: frames(), model: async () => { throw new Error('x'); } } },
    'provider error': { deps: { frames: frames(), model: async () => ({ parsed: null, error: 'provider-error: 500', modelNote: '' }) } },
    'ungrounded': { deps: { frames: frames(), model: model({ ...GOOD, caption: 'A luxury yacht on the Amalfi Coast with Captain Mario.', tags: ['#yacht', '#mario', '#sea'] }) } },
    'no tags': { deps: { frames: frames(), model: model({ ...GOOD, tags: [] }) } },
    'tag wall': { deps: { frames: frames(), model: model({ ...GOOD, tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] }) } },
    'empty seen': { deps: { frames: frames(), model: model({ seen: '', caption: 'a caption long enough to pass', tags: ['#puppy', '#beach', '#sea'] }) } },
    'timed out': { deps: { frames: async () => { await sleep(40); return { ok: true, files: ONE_FRAME }; }, model: model(GOOD) }, opts: { clipBudgetMs: 5 } },
    'grounded': { deps: { frames: frames(), model: model(GOOD) } },
  };
  for (const [name, sc] of Object.entries(scenarios)) {
    const r = await composeCaptionForRow(ROW, sc.settings || SETTINGS, sc.deps, sc.opts || {});
    assert.ok(!r.reason || GROUND_REASONS.has(r.reason), `${name}: '${r.reason}' is not a reason this feature knows`);
    assert.ok(r.ok || r.caption === '', `${name}: a refused caption must be empty, got ${JSON.stringify(r.caption)}`);
    assert.equal(typeof r.detail, 'string', `${name}: detail is always a string`);
    assert.ok(r.detail.length <= 400, `${name}: detail is bounded`);
    assert.equal(typeof r.ok, 'boolean', `${name}: ok is always a boolean`);
  }
});
