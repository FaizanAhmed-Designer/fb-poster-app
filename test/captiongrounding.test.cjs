const test = require('node:test');
const assert = require('node:assert');
const G = require('../captionGrounding.cjs');

const SEEN = 'a golden retriever puppy running through shallow sea water at sunset, wet sand, wide beach, no people';

test('the prompt forbids inventing anything the frames do not show', () => {
  const p = G.buildVisionPrompt({ pageName: 'Wildlife Clips', frameCount: 3 });
  assert.match(p, /ONLY what you can see in the frames/i);
  assert.match(p, /Do NOT invent/i);
  // the two instructions that made captions generic must not come back
  assert.doesNotMatch(p, /infer a plausible/i);
  assert.doesNotMatch(p, /20 to 25 hashtags/i);
  assert.match(p, /"seen"/);
  // and the reply must stay machine-readable, because normaliseParsed has nothing to
  // normalise if the model starts answering in prose
  assert.match(p, /Reply with ONLY valid JSON/i);
});

test('the prompt asks for a hook then two or three short lines', () => {
  const p = G.buildVisionPrompt({ pageName: 'Wildlife Clips', frameCount: 2 });
  assert.match(p, /line 1[^\n]*hook/i);
  assert.match(p, /2[-– ]3 (more )?short lines/i);
  assert.match(p, new RegExp(`exactly ${G.MIN_TAGS} to ${G.MAX_TAGS} hashtags`));
});

test('banned openers are named, not gestured at', () => {
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1 });
  assert.match(p, /In today.s fast-paced world/);
  assert.match(p, /Look no further/);
});

test('the owner note is quoted as fact the model may use', () => {
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1, ownerNote: 'rescue dog, first beach day' });
  assert.match(p, /rescue dog, first beach day/);
  assert.match(p, /owner of this page says/);
  // what the note is licensed *for*: evidence, not a free hand
  assert.match(p, /as if you saw them/);
});

test('the owner custom prompt changes the tone but never the facts', () => {
  // settings.ai_prompt is a free-text box on the owner's page settings, and it reaches
  // this prompt verbatim - so it has to arrive fenced, or one line of "always mention
  // our Dubai showroom" would re-open the fiction this module exists to close.
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1, customPrompt: 'Warm, two lines, no exclamation marks.' });
  assert.match(p, /Warm, two lines, no exclamation marks\./);
  assert.match(p, /NEVER license a detail that is not in the frames/i);
  // no custom box, no custom block - and nothing that reads like a licence to invent
  const bare = G.buildVisionPrompt({ pageName: 'P', frameCount: 1, customPrompt: '   ' });
  assert.doesNotMatch(bare, /OWNER EXTRA INSTRUCTIONS/i);
});

test('normaliseParsed tolerates fenced json, bare tags and one-string tag lists', () => {
  // the fenced case is not hypothetical: the one live vision call made for this feature
  // returned the reply wrapped in ```json fences, so if stripping broke, `seen` would
  // carry backticks and every caption would fail grounding for the wrong reason.
  const wrapped = G.normaliseParsed({ seen: '```json\n' + SEEN + '\n```', caption: '```a golden retriever puppy at sunset```', tags: ['#dog'] });
  assert.equal(wrapped.seen, SEEN, 'fences must not survive into the observation');
  assert.equal(wrapped.caption, 'a golden retriever puppy at sunset', 'nor into the caption');

  const fenced = G.normaliseParsed({ seen: SEEN, caption: 'a\nb', tags: ['#dog', 'puppy', '  '] });
  assert.deepEqual(fenced.tags, ['#dog', '#puppy']);
  const str = G.normaliseParsed({ seen: SEEN, caption: 'x', tags: 'dog puppy' });
  assert.deepEqual(str.tags, ['#dog', '#puppy']);
  // a reply that repeats itself is still one hashtag, not two of the five slots
  const dupes = G.normaliseParsed({ seen: SEEN, caption: 'x', tags: ['#puppy', 'puppy', '#beach'] });
  assert.deepEqual(dupes.tags, ['#puppy', '#beach']);
});

test('normaliseParsed rejects a reply with no observation', () => {
  assert.throws(() => G.normaliseParsed({ caption: 'lovely beach day', tags: ['#beach'] }), TypeError);
  assert.throws(() => G.normaliseParsed(null), TypeError);
  // an empty caption is just as unusable as an empty observation
  assert.throws(() => G.normaliseParsed({ seen: SEEN, caption: '   ', tags: ['#beach'] }), TypeError);
});

test('a caption that matches the observation passes', () => {
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'That first run into the sea is the whole point.\n\nGolden retriever puppy, shallow water, sunset on a wide empty beach.',
    tags: ['#puppy', '#beach', '#sunset'],
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('a caption full of specifics nobody saw is rejected', () => {
  // exactly the failure mode of the old filename-inference prompt
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'This luxury yacht cruise along the Amalfi Coast is pure elegance.\n\nCaptain Mario shares his favourite swimming spots at dusk.',
    tags: ['#yacht', '#amalfi', '#luxury', '#travel', '#ocean'],
  });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => /supported by what it saw/i.test(x)), JSON.stringify(r.reasons));
});

test('tags must come from the observation and stay inside 3 to 5', () => {
  const shortTags = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset on the beach', tags: ['#dog'] });
  assert.equal(shortTags.ok, false);
  assert.ok(shortTags.reasons.some(x => /at least 3/.test(x)), JSON.stringify(shortTags.reasons));

  const manyTags = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] });
  assert.equal(manyTags.ok, false);
  assert.ok(manyTags.reasons.some(x => /no more than 5/.test(x)), JSON.stringify(manyTags.reasons));

  const invented = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: ['#puppy', '#beach', '#italy'] });
  assert.equal(invented.ok, false);
  assert.ok(invented.reasons.some(x => /not in what it saw/.test(x)), JSON.stringify(invented.reasons));
});

test('an empty or absurdly long caption is rejected', () => {
  assert.equal(G.checkGrounding({ seen: SEEN, caption: '', tags: ['#puppy', '#beach', '#sea'] }).ok, false);
  const long = G.checkGrounding({ seen: SEEN, caption: 'puppy '.repeat(400), tags: ['#puppy', '#beach', '#sea'] });
  assert.equal(long.ok, false);
  assert.ok(long.reasons.some(x => /too long/.test(x)), JSON.stringify(long.reasons));
});

test('nothing observed means nothing can be backed up', () => {
  // checkGrounding is a gate, not a helper: called with no `seen` it must refuse rather
  // than wave the caption through, because "ungrounded" is the answer, not "unknown".
  const r = G.checkGrounding({ seen: '', caption: 'a golden retriever puppy at sunset on the beach', tags: ['#puppy', '#beach', '#sunset'] });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => /no observation/i.test(x)), JSON.stringify(r.reasons));
});

test('markdown never reaches a page, even from a caller that skipped normalising', () => {
  const r = G.checkGrounding({ seen: SEEN, caption: '```a golden retriever puppy at sunset```', tags: ['#puppy', '#beach', '#sunset'] });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => /fence/i.test(x)), JSON.stringify(r.reasons));
});

test('the prompt never claims more frames than the app can send', () => {
  // a prompt that lies about its own evidence is the bug this whole feature is about.
  assert.match(G.buildVisionPrompt({ pageName: 'P', frameCount: 9 }), /shown 3 frames/);
  assert.match(G.buildVisionPrompt({ pageName: 'P', frameCount: 0 }), /shown 1 frame\b/);
});

test('the owner note rescues a detail the frames could not show', () => {
  // "rescue", "dog" and "day" are in the owner's words, not the frames, so they are
  // allowed - and nothing here is a claim the frames or the note cannot support.
  // The brief's original caption ("Two months after the rescue, this retriever puppy
  // met the sea for the first time") was rejected by its own module, correctly: "two
  // months" is a date no one saw and the owner never typed, which is the exact class
  // of invention this layer exists to stop.
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'Rescue dog, first beach day. Golden puppy finally meets the sea.',
    tags: ['#puppy', '#beach', '#rescue'],
    ownerNote: 'rescue dog, first beach day',
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('assembleCaption puts the hook first and one tag line last', () => {
  const out = G.assembleCaption({ caption: 'Line one.\nLine two.', tags: ['#puppy', '#beach', '#sunset'] });
  assert.equal(out, 'Line one.\nLine two.\n\n#puppy #beach #sunset');
});

test('assembleCaption never invents a tag line when there are none', () => {
  assert.equal(G.assembleCaption({ caption: 'Only text.', tags: [] }), 'Only text.');
});

test('assembleCaption bounds the hashtag wall itself, not only checkGrounding', () => {
  // this is the last function a posted string passes through, so a hashtag wall has to
  // be impossible here too - otherwise the cap lives in one place and one call site.
  const out = G.assembleCaption({
    caption: 'A golden retriever puppy at sunset.',
    tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'],
  });
  assert.equal(out, 'A golden retriever puppy at sunset.\n\n#puppy #beach #sunset #sea #sand');
  assert.equal(out.split('\n\n')[1].split(' ').length, G.MAX_TAGS);
});
