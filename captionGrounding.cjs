// The anti-fiction layer for AI captions. Pure: no files, no network, no database -
// which is the whole point, because "would this caption have been caught?" is a
// question that must be answered without spending an API call.
//
// A caption is only allowed to say things that appear in `seen` (what the vision
// model observed in the decoded frames) or in what the page owner typed. That is the
// difference between a caption describing the clip and one describing a guess.

const MIN_TAGS = 3;
const MAX_TAGS = 5;
const MAX_CAPTION_CHARS = 500;
const MIN_CAPTION_CHARS = 24;
// ownerNote and customPrompt are free-text boxes, and both of them reach this module
// twice: into the prompt, and (for the note) into the evidence set. Unbounded, a
// 200-word keyword-spam note would grow the evidence set until the 0.5 gate costs
// nothing to pass. The owner keeps the right to license their own words - that is a
// documented design decision - but the influence of those words is bounded here, so
// "bounded" is a property of this module rather than of a caller's memory.
const MAX_OWNER_INPUT_CHARS = 300;

const STOPWORDS = new Set(('a an the and or but if then than that this these those of in on at to for from with without '
  + 'is are was were be been being it its his her their they them you your we our i me my as so such very more most '
  + 'some any all not no yes up down out over under into about just really today first new like look see watch').split(' '));

function words(text) {
  return String(text || '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
}

// Light stemming - inflection only, and only the kind that is a plural of the same
// word: -ies -> -y (puppies <-> puppy), -es after a sibilant (beaches <-> beach,
// boxes <-> box) and -s otherwise (cars <-> car, seas <-> sea). Applied to BOTH sides
// of every comparison, it is the whole difference between "the model paraphrased" and
// "the model invented something".
//
// Nothing else is collapsed, and the previous revision's silent-e and -ing/-ed rules
// were removed rather than tightened, because they collapsed *different words*: with a
// trailing silent e dropped, care/car, wine/win/winning, pine/pin, mat/mate and
// hat/hate all became one word, so an unobserved word reached the posted tag line
// (#dogcare, #skincare, #selfcare are ordinary hashtags) and the gate bought support it
// had not earned. -ing cannot be made safe the same way without a lexicon: `evening`
// would fold onto the real word `even` and `during` onto nothing. So under-matching is
// the deliberate direction: irregular forms (swim/swam, meets/met), the progressive
// (running/run), the past (danced/dance), comparatives (-er/-est) and any derivational
// suffix (-y, -er) are NOT evidence for each other, and a tag built from an observed
// word plus such a suffix is refused. `movies` folds to `movy` rather than `movie` for
// the same reason - the rule cannot know which base the word has - so that plural is
// refused where it arguably should pass.
function stem(word) {
  const w = String(word || '');
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';         // puppies -> puppy
  if (w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2);    // beaches -> beach, boxes -> box
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1); // cars -> car, seas -> sea
  return w;
}

// Owner text is clamped to MAX_OWNER_INPUT_CHARS, but the cut has to land between words.
// A slice on a character index leaves a fragment of a word, and that fragment goes on to
// become evidence - `beach` minted out of an owner typing `beachfront`, which licenses a
// claim nobody saw, purely because of where the 300th character fell. So a partial word
// is dropped whole, and the ellipsis says so: it survives the tokenizer as whitespace,
// so it marks the cut for the model without adding a word to the evidence set.
function clamp(text) {
  const s = String(text || '').trim();
  if (s.length <= MAX_OWNER_INPUT_CHARS) return s;
  let cut = s.slice(0, MAX_OWNER_INPUT_CHARS);
  // The character after the cap decides whether the last token in `cut` was finished:
  // whitespace means it was, anything else means we are inside a word.
  if (!/\s/.test(s[MAX_OWNER_INPUT_CHARS])) cut = cut.replace(/\S*$/, '');
  cut = cut.replace(/\s+$/, '');
  return cut ? `${cut}\u2026` : '';
}

function buildVisionPrompt({ pageName = '', ownerNote = '', customPrompt = '', frameCount = 3 } = {}) {
  const frames = Math.max(1, Math.min(3, Number(frameCount) || 1));
  const note = clamp(ownerNote);
  const custom = clamp(customPrompt);
  // Blank lines are the paragraph structure, so they are inserted as separators rather
  // than produced by an array of '' entries and then deleted by `.filter(Boolean)`.
  // Optional blocks bring their own separator, so an absent note cannot leave a gap.
  return [
    `You write Facebook Reel captions for the page "${pageName || 'this page'}".`,
    `You are shown ${frames} frame${frames > 1 ? 's' : ''} from ONE video, in time order. They are the only evidence you have about this video.`,
    '',
    'STEP 1 - seen. Describe ONLY what you can see in the frames: the main subject, what it is doing, the setting, the time of day and light, and any text visible on screen. One sentence, concrete, no adjectives you cannot defend from the picture.',
    '',
    'STEP 2 - caption. Write the caption from `seen` and nothing else. Do NOT invent locations, names, brands, numbers, dates, emotions, backstories or weather that are not in the frames.',
    'Structure: line 1 is a hook that works even for someone scrolling with sound off. Then 2-3 short lines. Plain spoken language, no marketing voice.',
    'Never open with any of: "In today\'s fast-paced world", "Look no further", "Unbelievable", "Get ready", "You won\'t believe", "This is the ultimate".',
    '',
    `STEP 3 - tags. Use exactly ${MIN_TAGS} to ${MAX_TAGS} hashtags, each one a thing that appears in \`seen\`. No trending tags you cannot support.`,
    ...(note ? ['', `The owner of this page says this about the clip: "${note}". You may use facts from this sentence as if you saw them.`] : []),
    '',
    'Reply with ONLY valid JSON: {"seen": "...", "caption": "...", "tags": ["#a", "#b", "#c"]}',
    ...(custom ? ['', 'OWNER EXTRA INSTRUCTIONS - they may change tone, length or language, but they can NEVER license a detail that is not in the frames or in the owner note:', custom] : []),
  ].join('\n');
}

function tagList(tags) {
  const raw = Array.isArray(tags) ? tags : String(tags || '').split(/[\s,]+/);
  const cleaned = raw.map(t => String(t).trim().replace(/^#*/, '').replace(/\s+/g, '')).filter(Boolean)
    .map(t => `#${t}`);
  // Hashtags are case-insensitive on Facebook, so the same tag in two spellings is
  // one tag: keep the first spelling the reply used, drop the rest.
  const seenLower = new Set();
  const unique = [];
  for (const t of cleaned) {
    const key = t.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    unique.push(t);
  }
  return unique;
}

function normaliseParsed(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('AI reply was not an object');
  const clean = (v) => String(Array.isArray(v) ? v.join(' ') : v || '')
    .replace(/```json|```/gi, '').replace(/^\s*["']|["']\s*$/g, '').trim();
  const seen = clean(raw.seen);
  const caption = clean(raw.caption).replace(/\r/g, '');
  if (!seen) throw new TypeError('AI reply carried no observation (seen)');
  if (!caption) throw new TypeError('AI reply carried no caption');
  // MAX_TAGS + 2, not MAX_TAGS: a reply that overshoots the cap must still reach
  // checkGrounding so the owner is told "no more than 5 hashtags, got 7" instead of
  // silently having the wall trimmed here and posting anyway. The bound is only about
  // not letting an unbounded reply through.
  return { seen, caption, tags: tagList(raw.tags).slice(0, MAX_TAGS + 2) };
}

// A tag is backed when the WHOLE tag is one observed thing (allowing for inflection),
// or when it splits entirely into observed things. A five-character prefix is not
// evidence: `#beachfrontvilla` begins with a beach and ends with a claim nobody saw,
// and the unobserved half is exactly what this layer exists to stop.
function tagIsBacked(tagText, evidenceStems, maxPart) {
  if (!tagText) return false;
  if (evidenceStems.has(stem(tagText))) return true;
  return splitsIntoEvidence(tagText, 0, evidenceStems, maxPart, new Set());
}

// Longest-part-first, with a memo of the offsets that failed so this stays linear in
// the tag length instead of exponential in the worst case.
function splitsIntoEvidence(text, start, evidenceStems, maxPart, failed) {
  if (start === text.length) return true;
  if (failed.has(start)) return false;
  for (let end = Math.min(text.length, start + maxPart); end > start + 2; end--) {
    const part = text.slice(start, end);
    if (evidenceStems.has(stem(part)) && splitsIntoEvidence(text, end, evidenceStems, maxPart, failed)) return true;
  }
  failed.add(start);
  return false;
}

// Everything the caption claims must be traceable to the observation or to the owner's
// own words. Counting shared content words is a blunt test, and deliberately so: it
// lets a paraphrase through (finding 2 is about making that true of inflected forms as
// well) and stops an invented story cold.
function checkGrounding({ seen = '', caption = '', tags = [], ownerNote = '' } = {}) {
  const reasons = [];
  const body = String(caption || '').trim();
  if (body.length < MIN_CAPTION_CHARS) reasons.push('caption came back too short to post');
  if (body.length > MAX_CAPTION_CHARS) reasons.push('caption too long for a Reel (keep it under 4 lines)');
  if (/```/i.test(body)) reasons.push('reply contained markdown fences');

  // One evidence list feeds both checks below: a caption and its tags have to trace back
  // to the same thing, and two copies of the rule would let them drift apart.
  const evidenceWords = [...words(seen), ...words(clamp(ownerNote))];
  const evidenceStems = new Set(evidenceWords.map(stem));
  if (!evidenceStems.size) reasons.push('no observation to check against');
  else {
    // Distinct words on BOTH sides of the division. Counting every occurrence against
    // the number of distinct unmatched words let a caption raise its own score by
    // repeating its inventions, and made the printed count a false statement - which
    // matters, because Task 6 shows it and Task 8 audits it.
    const used = [...new Set(words(body))];
    if (!used.length) {
      // A caption of nothing but glue words has no claim to check, which is not the
      // same as having no claim to refute: it says nothing about the clip, so it is
      // not grounded in it either.
      reasons.push('caption carries no content words, so nothing in it can be checked against the observation');
    } else {
      const unmatched = used.filter(w => !evidenceStems.has(stem(w)));
      const support = used.length - unmatched.length;
      if (support / used.length < 0.5) {
        reasons.push(`caption is not supported by what it saw (only ${support} of ${used.length} words appear in the observation: ${unmatched.slice(0, 6).join(', ')})`);
      }
    }
  }

  if (tags.length < MIN_TAGS) reasons.push(`needs at least ${MIN_TAGS} hashtags, got ${tags.length}`);
  if (tags.length > MAX_TAGS) reasons.push(`needs no more than ${MAX_TAGS} hashtags, got ${tags.length}`);
  // A tag may come from the owner's note as readily as from the frame - "#rescue" on
  // a clip the owner labelled a rescue is not an invention. Every offending tag is
  // reported, not only the first: the owner has to see the whole picture and the audit
  // counts these strings.
  // A tag split never needs a part longer than the longest evidence stem plus the
  // longest plural suffix `stem` can strip - two net characters (`puppies` is seven and
  // stems to five), so the three in `+ 3` is slack, not a requirement. Measured with a
  // loop, not a spread into Math.max: `seen` is deliberately unbounded, and 200k
  // evidence stems spread as function arguments threw RangeError where this loop cannot.
  let maxPart = 0;
  for (const s of evidenceStems) {
    if (s.length + 3 > maxPart) maxPart = s.length + 3;
  }
  for (const t of tags) {
    const text = String(t).slice(1).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (!tagIsBacked(text, evidenceStems, maxPart)) reasons.push(`tag ${t} is not in what it saw`);
  }
  return { ok: reasons.length === 0, reasons };
}

function assembleCaption({ caption = '', tags = [] } = {}) {
  const body = String(caption).replace(/\r/g, '').trim();
  const line = tagList(tags).slice(0, MAX_TAGS).join(' ');
  return line ? `${body}\n\n${line}` : body;
}

module.exports = { MIN_TAGS, MAX_TAGS, buildVisionPrompt, normaliseParsed, checkGrounding, assembleCaption };
