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
  // Both halves are named: the fabricated NAMES, and the fact that nothing in the caption is
  // a thing from the frames. The old single "only 3 of 11 words" sentence described neither.
  assert.ok(r.reasons.some(x => /claims .*Amalfi.*Mario/i.test(x)), JSON.stringify(r.reasons));
  assert.ok(r.reasons.some(x => /not about what it saw/i.test(x)), JSON.stringify(r.reasons));
  // And the reel still gets a caption: the observation itself, which cannot be a fabrication.
  assert.equal(r.repaired.caption, SEEN);
  assert.ok(r.repaired.notes.some(n => /posted what it saw/i.test(n)), JSON.stringify(r.repaired.notes));
});

// The contract change this whole task exists for. A hashtag the frames do not support used to
// delete the caption beside it: "tag #mud is not in what it saw" was the reason the owner saw,
// and what the reel lost was every word the model had written about the clip it saw correctly.
test('a bad hashtag costs the hashtag, never the caption', () => {
  const caption = 'A golden retriever puppy at sunset on the wide beach.';
  const r = G.checkGrounding({ seen: SEEN, caption, tags: ['#puppy', '#mud', '#grassland'] });
  assert.equal(r.ok, true, `the caption is honest about the frames: ${JSON.stringify(r.reasons)}`);
  assert.ok(!r.repaired.tags.includes('#mud'), 'what is not in the observation is not posted');
  assert.ok(!r.repaired.tags.includes('#grassland'), 'nor is the second invention');
  assert.ok(r.repaired.tags.includes('#puppy'), 'what is backed survives');
  assert.ok(r.repaired.notes.some(n => /dropped #mud, #grassland/i.test(n)), JSON.stringify(r.repaired.notes));
  assert.equal(r.repaired.caption, caption, 'and the caption is untouched by any of it');

  // The floor is met from the observation rather than from an invention.
  assert.ok(r.repaired.tags.length >= G.MIN_TAGS, `topped up to the floor: ${JSON.stringify(r.repaired.tags)}`);
  assert.ok(r.repaired.tags.length <= G.MAX_TAGS, `never past the cap: ${JSON.stringify(r.repaired.tags)}`);
});

test('tags are bounded and backed by repair, and the bounds are reported as notes', () => {
  // Too few: not a refusal, a top-up from the observation.
  const shortTags = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset on the beach', tags: ['#dog'] });
  assert.equal(shortTags.ok, true, JSON.stringify(shortTags.reasons));
  assert.equal(shortTags.repaired.tags.length, G.MIN_TAGS, JSON.stringify(shortTags.repaired.tags));

  // Too many: trimmed to the cap, and the owner is told how many arrived.
  const manyTags = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] });
  assert.equal(manyTags.ok, true, JSON.stringify(manyTags.reasons));
  assert.equal(manyTags.repaired.tags.length, G.MAX_TAGS, JSON.stringify(manyTags.repaired.tags));
  assert.ok(manyTags.repaired.notes.some(n => /sent 6 hashtags and the cap is 5/.test(n)), JSON.stringify(manyTags.repaired.notes));

  // Invented: named in the note, absent from the post.
  const invented = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: ['#puppy', '#beach', '#italy'] });
  assert.equal(invented.ok, true, JSON.stringify(invented.reasons));
  assert.ok(invented.repaired.notes.some(n => /#italy/.test(n) && /not in what it saw/.test(n)), JSON.stringify(invented.repaired.notes));
  assert.ok(!invented.repaired.tags.includes('#italy'));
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

// ---------------------------------------------------------------------------
// Review findings. Each test below was written against the committed module and
// fails until the finding it names is fixed.
// ---------------------------------------------------------------------------

test('repeating an invented name does not make it observed', () => {
  // Important 1, restated for the gate that replaced the 50% floor. The old bug was that
  // `support` counted every *occurrence* against the number of *distinct* unmatched words, so
  // saying "Yacht" three times raised the score without adding evidence. Repetition is still
  // worthless: a name that appears four times and was never in the frames is still a name
  // that was never in the frames, and the caption is still replaced rather than trimmed.
  const invented = ['Yacht', 'Amalfi', 'luxury', 'captain', 'Mario', 'dusk', 'travel', 'ocean', 'golden', 'retriever', 'puppy'];
  const repeated = [...invented.slice(0, 8), ...invented.slice(0, 8), ...invented.slice(0, 8), ...invented.slice(8)].join(' ');
  const r = G.checkGrounding({ seen: SEEN, caption: repeated, tags: ['#puppy', '#beach', '#sunset'] });
  assert.equal(r.ok, false, 'a fiction caption must not pass just because its words repeat');
  // The reason names the inventions rather than reporting a score the owner cannot act on.
  const reason = r.reasons.find(x => /claims/i.test(x));
  assert.ok(reason, JSON.stringify(r.reasons));
  assert.match(reason, /Amalfi/, reason);
  assert.match(reason, /Mario/, reason);
  // "golden retriever puppy" IS observed, so this caption passes the subject check and fails
  // only on the names - which is why the repair replaces it wholesale instead of trimming it:
  // trimming would keep the fabrications and drop the honest words around them.
  assert.equal(r.repaired.caption, SEEN, 'the observation is what gets posted, not the fiction');
  assert.ok(!/Amalfi|Mario/i.test(r.repaired.caption));
});

test('plural and inflected tags are the observed thing, not an invention', () => {
  // Important 2. `evidenceWord.startsWith(stemPrefix)` only ever matched one way, so
  // the most common model output in the world - a pluralised hashtag - was refused,
  // and a refused caption means the row posts with NO caption.
  const seen = 'a golden retriever puppy running through shallow sea water on a sunny, wide beach at sunset';
  const r = G.checkGrounding({
    seen,
    caption: 'A golden retriever puppy at sunset on the wide beach',
    tags: ['#puppies', '#beaches', '#sunnies'],
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('the caption gate reads inflected forms too, which is what its comment promises', () => {
  // Important 2. The module's own comment claims the count "lets a paraphrase through",
  // but the caption side used exact Set membership, so an observed `puppy` never matched
  // a caption's `puppies`. This caption scores 0.43 under exact matching (beach, water,
  // sunset) and 0.57 once inflection is normalised on both sides (puppies -> puppy).
  // Note what is deliberately NOT collapsed here: `run` against an observed `running`,
  // and `sandy` against `sand` - round-2 folded those two apart on purpose.
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'Puppies run on the sandy beach beside the water at sunset.',
    tags: ['#puppy', '#beach', '#sunset'],
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('a compound tag has to be made entirely of observed things', () => {
  // Important 3. The five-character prefix rule was the mirror image of finding 2:
  // any tag that *begins* with an observed word survived, and then `assembleCaption`
  // put it verbatim into the posted tag line. The unobserved half is the claim - so it is
  // still refused. What changed is the consequence: the tag goes, the caption stays.
  const villa = G.checkGrounding({
    seen: SEEN,
    caption: 'a golden retriever puppy at sunset on the beach',
    tags: ['#beachfrontvilla', '#sunsetvibes', '#puppy'],
  });
  assert.equal(villa.ok, true, JSON.stringify(villa.reasons));
  assert.deepEqual(villa.repaired.tags.filter(t => /villa|vibes/.test(t)), [],
    `the unobserved half of a compound tag is still a claim: ${JSON.stringify(villa.repaired.tags)}`);
  const named = villa.repaired.notes.join(' ');
  assert.ok(named.includes('#beachfrontvilla'), named);
  assert.ok(named.includes('#sunsetvibes'), named);

  // Both halves observed is not a claim about anything nobody saw, so it is kept as written.
  const compound = G.checkGrounding({
    seen: SEEN,
    caption: 'a golden retriever puppy at sunset on the beach',
    tags: ['#sunsetbeach', '#goldenretriever', '#puppy'],
  });
  assert.equal(compound.ok, true, JSON.stringify(compound.reasons));
  assert.deepEqual(compound.repaired.tags, ['#sunsetbeach', '#goldenretriever', '#puppy']);
  assert.equal(compound.repaired.changed, false, 'nothing had to be fixed, and the result says so');
});

test('the owner note cannot be padded into a licence for anything', () => {
  // Important 4. `ownerNote` reached the prompt verbatim and every one of its words
  // became evidence, so a keyword-spam note could inflate the evidence set until the
  // 0.5 gate was free. The owner may license their own words; they may not license an
  // endless wall of them.
  const filler = Array.from({ length: 120 }, (_, i) => `beach${i}`).join(' ');
  const spam = `${filler} yacht amalfi luxury captain mario dusk`;
  const clean = G.checkGrounding({
    seen: SEEN,
    caption: 'Yacht Amalfi luxury captain Mario shares the swimming spots at dusk.',
    tags: ['#yacht', '#amalfi', '#luxury'],
    ownerNote: spam,
  });
  assert.equal(clean.ok, false, 'words past the cap must not become evidence');
  assert.ok(clean.reasons.some(x => /not about what it saw/i.test(x)), JSON.stringify(clean.reasons));
  assert.ok(clean.reasons.some(x => /claims .*Amalfi/i.test(x)), JSON.stringify(clean.reasons));

  // same for the custom prompt box: it is bounded here, not trusted downstream
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1, ownerNote: spam, customPrompt: `${filler} never invent a location` });
  assert.doesNotMatch(p, /yacht amalfi luxury captain mario dusk/, 'the note is cut before it reaches the model');
  assert.doesNotMatch(p, /never invent a location/, 'and so is the custom prompt');
  // Round-2 minor: this used to be `p.length < 2000` with ~39 characters of headroom,
  // i.e. a test about the length of the fixed prose rather than about bounding. The
  // property is that owner input past the cap adds nothing at all, so that is what is
  // asserted: ten times the input, byte-for-byte the same prompt. Both long inputs
  // share their first 300 characters with the ones above, so the clamped results are
  // identical - and if the clamp were removed this comparison blows up immediately.
  const tenfold = `${spam} ${filler} ${filler} ${filler} ${filler}`;
  const tenfoldPrompt = G.buildVisionPrompt({
    pageName: 'P', frameCount: 1, ownerNote: tenfold,
    customPrompt: `${filler} never invent a location ${filler}`,
  });
  assert.equal(tenfoldPrompt.length, p.length,
    `5x the owner input must add nothing: ${p.length} -> ${tenfoldPrompt.length}`);
});

test('the prompt keeps its paragraphs instead of collapsing into one wall', () => {
  // Minor 6. `.filter(Boolean)` deleted every '' separator the array inserted, so
  // five lines of carefully staged intent reached the model as an undifferentiated
  // block - and the optional blocks had to stay optional, not blank.
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 2, ownerNote: 'rescue dog', customPrompt: 'Warm and short.' });
  assert.match(p, /only evidence you have about this video\.\n\nSTEP 1 - seen\./);
  assert.match(p, /defend from the picture\.\n\nSTEP 2 - caption\./);
  assert.match(p, /no marketing voice\.\n/);
  assert.match(p, /is the ultimate"\.\n\nSTEP 3 - tags\./);
  assert.match(p, /cannot support\.\n\nThe owner of this page says/);
  assert.match(p, /if you saw them\.\n\nReply with ONLY valid JSON/);
  assert.match(p, /\["#a", "#b", "#c"\]\}\n\nOWNER EXTRA INSTRUCTIONS/);
  const bare = G.buildVisionPrompt({ pageName: 'P', frameCount: 1 });
  assert.doesNotMatch(bare, /\n\n\n/, 'dropping an optional block must not leave a double blank');
  assert.doesNotMatch(bare, /^\n|\n$/, 'nor a blank first or last line');
});

test('a caption of nothing but filler words is not a grounded caption', () => {
  // Minor 7. `if (used.length)` skipped the whole gate when the caption had no
  // checkable content words, so 24 characters of stopwords plus three real tags
  // returned ok: true - the one shape of caption that says nothing at all.
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'over under into about with without really these those more most such',
    tags: ['#puppy', '#beach', '#sunset'],
  });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => /content words|nothing to check|no describable/i.test(x)), JSON.stringify(r.reasons));

  const short = G.checkGrounding({ seen: SEEN, caption: 'ab cd ef gh ij kl mn op qr st uv wx yz ab cd', tags: ['#puppy', '#beach', '#sunset'] });
  assert.equal(short.ok, false, 'same for a caption of two-letter tokens');
});

test('every invented tag is named, not just the first', () => {
  // Minor 8. `break` stopped at the first offender, so the note the owner reads described one
  // of three inventions and implied the others were fine. They now live in `repaired.notes`
  // rather than in `reasons` - a tag is not a verdict - but they still all have to be listed,
  // and none of them may reach the posted line.
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'a golden retriever puppy at sunset on the beach',
    tags: ['#italy', '#yacht', '#amalfi'],
  });
  assert.equal(r.ok, true, `the caption was honest; only its tags were not: ${JSON.stringify(r.reasons)}`);
  const named = r.repaired.notes.join(' ');
  for (const t of ['#italy', '#yacht', '#amalfi']) assert.ok(named.includes(t), `missing ${t}: ${named}`);
  assert.deepEqual(r.repaired.tags.filter(t => /italy|yacht|amalfi/.test(t)), [],
    `an invention must not be posted just because it was reported: ${JSON.stringify(r.repaired.tags)}`);
  assert.ok(r.repaired.tags.length >= G.MIN_TAGS, 'and the line is still filled to the floor from the observation');
});

test('the same hashtag twice is one hashtag, whatever case the model used', () => {
  // Minor 9. Dedupe was case-sensitive, so ['#puppy','#Puppy'] ate two of the five
  // slots and posted both.
  // the first spelling a reply used is the one that gets posted
  const tags = G.normaliseParsed({ seen: SEEN, caption: 'x', tags: ['#puppy', '#Puppy', '#beach', '#sunset', '#SEA', '#sea'] }).tags;
  assert.deepEqual(tags, ['#puppy', '#beach', '#sunset', '#SEA']);
  const r = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(G.assembleCaption({ caption: 'A golden retriever puppy at sunset.', tags: ['#puppy', '#Puppy', '#beach', '#sunset'] }),
    'A golden retriever puppy at sunset.\n\n#puppy #beach #sunset');
});

test('the arriving-tag cap is a bound, and a wall is trimmed rather than posted', () => {
  // Minor 10. `slice(0, MAX_TAGS + 2)` was an untested magic +2. The +2 is there so a reply
  // that overshoots still arrives whole enough for the note to state the real count, while
  // nothing unbounded reaches checkGrounding.
  const flooded = G.normaliseParsed({ seen: SEEN, caption: 'x', tags: Array.from({ length: 40 }, (_, i) => `#tag${i}`) });
  assert.equal(flooded.tags.length, G.MAX_TAGS + 2, 'the bound exists to stop an unbounded reply being echoed');
  const r = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: flooded.tags });
  assert.equal(r.ok, true, `the caption was fine, and a wall of tags is no longer a reason to lose it: ${JSON.stringify(r.reasons)}`);
  assert.ok(r.repaired.notes.some(n => /sent 7 hashtags and the cap is 5/.test(n)), JSON.stringify(r.repaired.notes));
  assert.equal(r.repaired.tags.length, G.MIN_TAGS, JSON.stringify(r.repaired.tags));
  assert.deepEqual(r.repaired.tags.filter(t => /^#tag\d+$/.test(t)), [], 'none of the wall is posted');
});

// ---------------------------------------------------------------------------
// Round 2. These were written against the module as fixed in `f7f0023` and all
// three fail on it: the round-1 fix reintroduced round-1 finding 3 on the
// morphology axis, and left two smaller cuts that depend on where a character
// index or a spread happens to land.
// ---------------------------------------------------------------------------

test('an observed word backs only its own inflections, never a neighbouring word', () => {
  // Round-2 Important. The silent-e rule (compounding with -ing) folded whole words
  // onto each other, so one observed word backed a different claim: `care` became the
  // observed `car`, `winning` became the observed `wine`, and `pine` / `mate` / `hate`
  // became `pin` / `mat` / `hat`. `#dogcare`, `#skincare` and `#selfcare` are ordinary
  // real hashtags, and a folded pair puts an unobserved word straight into the posted
  // tag line - the exact soundness property round 1 restored, lost again.
  const seen = 'a dog with a car, wine, pin, mat, hat and an evening on the beach at sunset';
  const neighbours = G.checkGrounding({
    seen,
    caption: 'a dog on the beach at sunset with a car',
    tags: ['#dogcare', '#winning', '#dogpine', '#dogmates', '#doghate'],
  });
  // The verdict changed and the soundness did not: a folded tag is dropped from the posted
  // line rather than costing the caption beside it. What must never happen is one of these
  // reaching `assembleCaption`, because that is the string that goes to Facebook.
  assert.equal(neighbours.ok, true, JSON.stringify(neighbours.reasons));
  assert.deepEqual(neighbours.repaired.tags.filter(t => /care|winning|pine|mates|hate/.test(t)), [],
    `a folded neighbouring word is not the observed thing: ${JSON.stringify(neighbours.repaired.tags)}`);
  const named = neighbours.repaired.notes.join(' ');
  for (const t of ['#dogcare', '#winning', '#dogpine', '#dogmates', '#doghate']) {
    assert.ok(named.includes(t), `missing ${t}: ${named}`);
  }

  // The reason `-ing` is deleted rather than guarded: folding it needs a lexicon, or it
  // folds a word onto a different one. `evening` is the progressive of a verb nobody
  // uses here, and `even` is a separate word; an observed evening must not licence it.
  // Same shape, same drop: `mates` is `mate` plus a plural -s, not the observed `mat`.
  const ing = G.checkGrounding({
    seen,
    caption: 'a dog on the beach at sunset with a car',
    tags: ['#even', '#beach', '#sunset'],
  });
  assert.ok(!ing.repaired.tags.includes('#even'), JSON.stringify(ing.repaired.tags));
  assert.ok(ing.repaired.notes.some(n => /#even\b/.test(n)), JSON.stringify(ing.repaired.notes));

  // and the round-1 requirement still holds, both halves of it: a plural tag is the
  // observed thing, and a compound tag still has to be made entirely of observed things.
  const puppy = G.checkGrounding({
    seen: 'a golden retriever puppy running through shallow sea water at sunset, wide beach',
    caption: 'A golden retriever puppy at sunset on the wide beach',
    tags: ['#puppies', '#beaches', '#sunset'],
  });
  assert.equal(puppy.ok, true, JSON.stringify(puppy.reasons));
  assert.deepEqual(puppy.repaired.tags, ['#puppies', '#beaches', '#sunset'], 'inflections are kept as written');
  const villa = G.checkGrounding({
    seen: 'a golden retriever puppy running through shallow sea water at sunset, wide beach',
    caption: 'A golden retriever puppy at sunset on the wide beach',
    tags: ['#puppies', '#beaches', '#beachfrontvilla'],
  });
  assert.ok(!villa.repaired.tags.includes('#beachfrontvilla'), JSON.stringify(villa.repaired.tags));
  assert.ok(villa.repaired.notes.some(n => /beachfrontvilla/.test(n)), JSON.stringify(villa.repaired.notes));
});

test('the owner-input clamp cuts on a word boundary, so no fragment becomes evidence', () => {
  // Round-2 minor. `trim().slice(0, 300)` could stop inside a word, and that fragment
  // was then stemmed into the evidence set: an owner typing "beachfront" licensed
  // `beach` - a thing nobody observed - purely because of where the 300th character
  // landed. The same cut stopped the prompt mid-instruction with no sign of the rest.
  const pad = 'note '.repeat(59).trimEnd();
  assert.equal(pad.length, 294, 'fixture arithmetic: so the cap falls inside `beachfront`, right after `beach`');
  const note = `${pad} beachfront`;
  const seen = 'a golden retriever puppy running through shallow sea water at sunset';
  const r = G.checkGrounding({
    seen,
    caption: 'A golden retriever puppy at sunset by the beach',
    tags: ['#puppy', '#sunset', '#beach'],
    ownerNote: note,
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.ok(!r.repaired.tags.includes('#beach'), 'a partial owner word is not an observed one');
  assert.ok(r.repaired.notes.some(n => /#beach\b/.test(n)), JSON.stringify(r.repaired.notes));
  assert.equal(r.repaired.caption, 'A golden retriever puppy at sunset by the beach',
    'the caption itself is still well supported; only the tag was minted from a truncated word');

  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1, ownerNote: note });
  assert.ok(p.includes(pad), 'every owner word that fits whole is still quoted');
  assert.doesNotMatch(p, /beach/, 'and the half-word that does not is not shown to the model at all');
  assert.match(p, /\u2026/, 'the cut is marked as a cut, not passed off as the end of the note');
});

test('a very long observation is checked, not crashed', () => {
  // Round-2 minor. `[...evidenceStems].map(...)` was spread into `Math.max` to size the
  // tag splitter, so a degenerate `seen` - ownerNote is clamped, `seen` is not - threw
  // RangeError: Maximum call stack size exceeded where the `.some()` loop it replaced
  // could not. Bounding the observation is not an option: a real `seen` is one sentence,
  // and truncating one would silently shrink the evidence set it is checked against.
  const seen = Array.from({ length: 200000 }, (_, i) => `detail${i}`).join(' ');
  let r;
  assert.doesNotThrow(() => {
    r = G.checkGrounding({
      seen,
      caption: 'a golden retriever puppy at sunset on the beach',
      tags: ['#puppy', '#beach', '#sunset'],
    });
  }, 'a long observation must be measured, not crashed on');
  assert.equal(r.ok, false, 'and it is still an ordinary rejection, not a pass');
});

// ------------------------------------ the hashtag-count cap (moved here with the function)
//
// neutralizeHashtagDemand used to live in aicaption.cjs, the module that owns HTTP. It edits
// a count that these constants define and that checkGrounding measures against, so it moved
// here and these tests moved with it - same assertions, one fewer module that has to remember
// the bounds. It rewrites an existing count and nothing else: no prompt is built here.
const { MIN_TAGS, MAX_TAGS } = G;

test('the copy of the retired default an owner may have pasted in is neutralized too', () => {
  const stored = 'Default hashtags: produce 20 to 25 relevant hashtags (keywords) for maximum reach.';
  const { text, neutralized } = G.neutralizeHashtagDemand(stored);
  assert.doesNotMatch(text, /20 to 25/);
  assert.match(text, new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`));
  assert.ok(neutralized.length >= 1, JSON.stringify(neutralized), 'the caller can tell the owner what was capped');
});

test('one count the owner chose on purpose survives; a pile of them does not', () => {
  const single = G.neutralizeHashtagDemand('Generate me 5 hashtags related to Animal wild life videos.');
  assert.equal(single.text, 'Generate me 5 hashtags related to Animal wild life videos.', '3 to 5 already covers 5');
  assert.deepEqual(single.neutralized, []);

  const pile = G.neutralizeHashtagDemand('add 4-5 broad viral hashtags, plus 4-5 niche hashtags and the rest medium ones');
  assert.doesNotMatch(pile.text, /\d+-\d+/);
  assert.equal((pile.text.match(new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`, 'g')) || []).length, 2, 'both clauses bounded');
});

test('a demand written after the noun is caught as well', () => {
  const r = G.neutralizeHashtagDemand('hashtags: 25 please');
  assert.doesNotMatch(r.text, /25/);
  assert.match(r.text, new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`));
});

test('an owner who asked for NO hashtags is not handed a wall', () => {
  const r = G.neutralizeHashtagDemand('Write clean captions and do not use hashtags at all.');
  assert.equal(r.text, 'Write clean captions and do not use hashtags at all.');
  assert.deepEqual(r.neutralized, []);
});

test('a quantity demand with no number in it is still a wall', () => {
  const r = G.neutralizeHashtagDemand('add as many hashtags as possible for reach');
  assert.doesNotMatch(r.text, /as many hashtags as possible/i);
  assert.match(r.text, new RegExp(`${MIN_TAGS} to ${MAX_TAGS} hashtags`));
});

test('neutralizing is idempotent - the capped text is not re-capped forever', () => {
  const once = G.neutralizeHashtagDemand('Always add 20 hashtags.').text;
  const twice = G.neutralizeHashtagDemand(once);
  assert.equal(twice.text, once);
  assert.deepEqual(twice.neutralized, []);
});

// ---------------------------------------------------------------- RULING-15 (Task 5)
// A demand for NO hashtags is respected by neutralizeHashtagDemand, and then the floor of 3
// rejected the whole caption - so every page whose owner typed that was posting its reels with
// no caption at all and no explanation. The owner's intent now reaches the gate, which is the
// only place that can honour it without forking the tag rule into the caller.

test('the tag floor is filled from the observation, and an owner who asked for none gets none', () => {
  const caption = 'First time the puppy met the sea. Shallow water, sunset.';
  // Silence about tags used to be a refusal - "needs at least 3 hashtags, got 0" - and the
  // reel lost the caption beside it. Now the shortfall is made up from the observation.
  const floor = G.checkGrounding({ seen: SEEN, caption, tags: [] });
  assert.equal(floor.ok, true, JSON.stringify(floor.reasons));
  assert.equal(floor.repaired.tags.length, G.MIN_TAGS, JSON.stringify(floor.repaired.tags));
  assert.ok(floor.repaired.notes.some(n => /added .* from what it saw/.test(n)), JSON.stringify(floor.repaired.notes));

  // The owner's own "no hashtags" is still honoured absolutely.
  const released = G.checkGrounding({ seen: SEEN, caption, tags: [], tagsRequired: false });
  assert.equal(released.ok, true, released.reasons.join('; '));
  assert.deepEqual(released.repaired.tags, [], 'no tags asked, no tags posted');
});

test('asking for no tags means none, not a trimmed-down wall', () => {
  const caption = 'First time the puppy met the sea. Shallow water, sunset.';
  const wall = G.checkGrounding({ seen: SEEN, caption, tags: ['#puppy', '#beach', '#sea', '#sand', '#water', '#sunset'], tagsRequired: false });
  assert.equal(wall.ok, true, JSON.stringify(wall.reasons));
  assert.deepEqual(wall.repaired.tags, [], 'a page that asked for none cannot be answered with six');

  // An unbacked tag is not posted either - the backing rule was never the thing `tagsRequired`
  // turned off, and honouring "none" must not become a licence to smuggle one.
  const unbacked = G.checkGrounding({ seen: SEEN, caption, tags: ['#yacht'], tagsRequired: false });
  assert.equal(unbacked.ok, true, JSON.stringify(unbacked.reasons));
  assert.deepEqual(unbacked.repaired.tags, [], JSON.stringify(unbacked.repaired.tags));
});

test('the caption rules are untouched by the tag ruling', () => {
  const r = G.checkGrounding({ seen: SEEN, caption: 'A luxury yacht cruise on the Amalfi Coast with Captain Mario.', tags: [], tagsRequired: false });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /claims|not about what it saw/);
});

test('an owner asking for no tags is recognised in the shapes an owner actually types', () => {
  for (const text of [
    'No hashtags.',
    'no hashtags at all',
    'do not use hashtags',
    "don't add hashtags",
    'without any tags',
    'never add hashtags',
    'zero hashtags',
    '0 hashtags',
    'hashtags: none',
    'skip the tags',
    'Write clean captions and do not use hashtags at all.',
    'NO HASHTAGS',
  ]) {
    assert.equal(G.ownerAskedForNoTags(text), true, `${JSON.stringify(text)} is a demand for none`);
  }
});

test('a count is not a zero, and a limit is not a refusal', () => {
  for (const text of [
    '',
    'Always add 20 hashtags.',
    'No more than 5 hashtags.',
    'no trending tags',
    'not too many hashtags',
    'produce 20 to 25 relevant hashtags',
    'add as many hashtags as possible',
    'This page is about rescue dogs.',
    'tags should be relevant, not generic',
    'no emojis',
  ]) {
    assert.equal(G.ownerAskedForNoTags(text), false, `${JSON.stringify(text)} is not a demand for none`);
  }
});

test('a non-string, a null and an object never read as a demand for none', () => {
  for (const junk of [undefined, null, 0, false, [], { toString: () => 'no hashtags' }]) {
    assert.equal(G.ownerAskedForNoTags(junk), false, String(junk));
  }
});


// ---------------------------------------------------------------- RULING-15, second pass
//
// The shipped matcher required the filler chain BEFORE an optional verb, so every phrasing that
// puts `any` after the verb - which is where English puts it - missed. Round 1 review, Important 2:
// the misses are not harmless. An owner who saves "Do not include any hashtags." keeps
// tagsRequired=true, so the prompt still commands "exactly 3 to 5 hashtags" while the owner's own
// sentence is appended as authoritative; the model returns tags: [], the floor of 3 rejects it,
// and the reel goes out with no caption at all. That is the direction of the mistake the comment
// below used to state backwards.

test('an owner asking for no tags is recognised in every phrasing the review probed', () => {
  for (const text of [
    'Do not include any hashtags.',
    'do not include any hashtags',
    "don't add any hashtags",
    'do not use any hashtags',
    'never include any tags',
    'i do not want any hashtags',
    'without the use of hashtags',
    'please refrain from hashtags',
    // the shapes that already worked, kept so this is an addition and not a rewrite
    'no hashtags',
    'without any tags',
    'skip the tags',
    '0 hashtags',
    'do not use hashtags',
    "don't add hashtags",
    'never add hashtags',
    'no hashtags at all',
    'hashtags: none',
    'zero hashtags',
  ]) {
    assert.equal(G.ownerAskedForNoTags(text), true, `${JSON.stringify(text)} is a demand for none`);
  }
});

test('a limit, a qualifier and a topic word are still not a demand for none', () => {
  for (const text of [
    'No more than 5 hashtags.',
    'not too many hashtags',
    'no trending tags',
    'tags should be relevant, not generic',
    'no emojis',
    'This page is about rescue dogs.',
    'add as many hashtags as possible',
    // a kind of tag refused is not every tag refused: the word between the cue and the noun has
    // to be a function word, so a content word still blocks the match
    'no branded hashtags',
    'do not use location hashtags',
  ]) {
    assert.equal(G.ownerAskedForNoTags(text), false, `${JSON.stringify(text)} is not a demand for none`);
  }
});

test('the gap between the cue and the noun is bounded and function-word-only, so it cannot wander', () => {
  // The bound is four words: enough for "without the use of", not enough to reach across a
  // sentence. Constructed deliberately from legal gap words only, so what is being tested is the
  // cap and not the vocabulary.
  assert.equal(G.ownerAskedForNoTags('do not add any hashtags'), true);
  assert.equal(G.ownerAskedForNoTags('do not just really please add hashtags'), true);
  assert.equal(G.ownerAskedForNoTags('do not just really please other add hashtags'), false,
    'five gap words is no longer an owner asking for none, it is a matcher that wandered');
  // and a content word in the gap still stops it, however short the sentence is
  assert.equal(G.ownerAskedForNoTags('do not include branded hashtags'), false);
});

test('an over-match is a page that loses its tag line, and it is pinned here as known behaviour', () => {
  // These three read as a demand for none and always have: the noun only has to be reachable from
  // a cue, not to end the clause. The direction of the harm is a caption with NO hashtags on a page
  // whose owner meant "fewer" - mild, and reversible by the owner typing the caption themselves.
  // The opposite direction (Important 2's misses) costs the reel its whole caption, which is why
  // this round widened the matcher rather than narrowing it. Pinned so the next change is a
  // decision, not an accident.
  for (const text of ['avoid hashtag spam', 'no hashtag overuse', 'this page performs better without tags']) {
    assert.equal(G.ownerAskedForNoTags(text), true, `${JSON.stringify(text)} is an accepted over-match`);
  }
});

// Minor 12: the instruction the model is given and the rule the caption is judged by are decided
// from the same boolean, or the model spends its tokens on a tag line the gate then discards.
test('the prompt asks for tags only when the gate is going to require them', () => {
  const withTags = G.buildVisionPrompt({ pageName: 'P', frameCount: 3 });
  const withoutTags = G.buildVisionPrompt({ pageName: 'P', frameCount: 3, tagsRequired: false });
  assert.match(withTags, /STEP 3 - tags\. Use exactly 3 to 5 hashtags/);
  assert.match(withoutTags, /STEP 3 - tags\./, 'the step stays stated, so the model knows what to put in `tags`');
  assert.doesNotMatch(withoutTags, /3 to 5 hashtags/, 'and it is not commanded to produce what the owner refused');
  assert.match(withoutTags, /no hashtags/i);
  assert.match(withoutTags, /"tags": \[\]/, 'the shape it must return is named, so it cannot guess that an empty list is wanted');
  // Everything else about the prompt is untouched by the owner's tag choice.
  assert.match(withoutTags, /Describe ONLY what you can see in the frames/);
  assert.match(withoutTags, /Reply with ONLY valid JSON/);
});
