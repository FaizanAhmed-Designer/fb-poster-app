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

// ---------------------------------------------------------------- the stored hashtag wall
//
// Deleting the app's own "produce 20 to 25 hashtags" line is only half the fix. The page
// owner's saved custom instructions (page_settings.ai_prompt) are echoed into every prompt
// as a FINAL OVERRIDE, so a page whose owner pasted a hashtag demand there keeps producing
// a wall: on the legacy path it gets posted, and on the vision path checkGrounding rejects
// 6+ tags and the reel goes out with no caption at all - a 100% self-inflicted rejection
// rate for that page.
//
// So: rewrite the demand, keep the voice. The owner's tone, language, structure and
// "always add a question" survive untouched; only an explicit count of hashtags is capped
// to the bounds this module already owns and its gate already measures against - which is
// why the matcher lives here and not in the module that owns HTTP. It is a rewriter of an
// existing count, nothing more: it does not build a prompt, add a rule, or decide what a
// caption may claim (that is checkGrounding). A demand for NO hashtags is respected - it is
// the owner asking for less, and turning it into "3 to 5" would be the app overriding a
// choice that was never the bug.
const PRE_QUAL = String.raw`(?:at\s+(?:least|most)|no\s+more\s+than|minimum(?:\s+of)?|maximum(?:\s+of)?|up\s+to|around|about|roughly|exactly|max\s+of)\s+`;
const COUNT = String.raw`\d{1,3}(?:\s*(?:-|–|—|~|to)\s*\d{1,3})?`;
// The adjectives an owner reaches for between a number and the noun. Bounded to four
// words so the pattern cannot wander across a sentence and swallow unrelated text.
const DESC = String.raw`(?:relevant|related|viral|trending|niche|popular|best|top|engaging|broad|specific|simple|clean|good|seo|reach|keyword|hashtag|tag)`;
const NOUN = String.raw`(?:hashtags?|tags?)`;
const COUNT_BEFORE = new RegExp(String.raw`\b(?:${PRE_QUAL})?${COUNT}(?:\s+(?:${DESC})\w*)*\s+${NOUN}\b`, 'gi');
const COUNT_AFTER = new RegExp(String.raw`\b${NOUN}\s*(?:[:=(]|of)?\s*(?:${PRE_QUAL})?${COUNT}\b`, 'gi');
const WALL_PHRASE = new RegExp(String.raw`\b(?:as\s+many\s+${NOUN}\s+as\s+(?:possible|you\s+(?:can|could))|${NOUN}\s+for\s+(?:maximum\s+|best\s+|max\s+)?reach|(?:lots|plenty|tons|stacks)\s+of|a\s+lot\s+of|many|infinite|endless|maximum|max)\s+${NOUN}\b`, 'gi');

function neutralizeHashtagDemand(text) {
  const src = String(text || '');
  if (!src.trim()) return { text: src, neutralized: [] };

  const spans = [];
  for (const re of [COUNT_BEFORE, COUNT_AFTER, WALL_PHRASE]) {
    re.lastIndex = 0;
    // Every pattern ends on the noun itself, so a match is always a hashtag clause and
    // never a number that merely wandered near one.
    for (const m of src.matchAll(re)) {
      const phrase = m[0];
      spans.push({ start: m.index, end: m.index + phrase.length, phrase, numbers: (phrase.match(/\d{1,3}/g) || []).map(Number), noun: /hashtag/i.test(phrase) ? 'hashtags' : 'tags' });
    }
  }
  if (!spans.length) return { text: src, neutralized: [] };
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  // Two patterns can agree on part of a sentence ("hashtags: 20 hashtags"); keep the
  // first, longest span at each offset instead of replacing the same text twice.
  const kept = [];
  let lastEnd = -1;
  for (const s of spans) {
    if (s.start < lastEnd) continue;
    kept.push(s);
    lastEnd = s.end;
  }

  const isPhraseDemand = (s) => !s.numbers.length;
  const isOutOfBounds = (s) => s.numbers.length > 0 && s.numbers.some(n => n > MAX_TAGS || n < MIN_TAGS);
  // One clause naming a count the app can honour is the owner writing the way they want.
  // More than one clause, or any count outside the bounds, is the wall - and then every
  // clause is bounded, because "4-5 broad + 4-5 niche + the rest" adds up to twenty.
  const keepAsWritten = kept.length === 1 && !isPhraseDemand(kept[0]) && !isOutOfBounds(kept[0]);
  if (keepAsWritten) return { text: src, neutralized: [] };

  // What gets reported is what the owner asked for that could not be posted: a count
  // outside the bounds, a range that is not the app's own bound, or a demand with no number
  // in it at all. The app's own "3 to 5 hashtags" line is not the owner's demand, so a
  // prompt that carries both is reported as the one clause that actually was a problem.
  const isTheBoundItself = (s) => s.numbers.length === 2 && Math.min(...s.numbers) === MIN_TAGS && Math.max(...s.numbers) === MAX_TAGS;
  const isDemandBeyondTheBound = (s) => isPhraseDemand(s) || !isTheBoundItself(s);

  let out = '';
  let cursor = 0;
  const neutralized = [];
  for (const s of kept) {
    out += src.slice(cursor, s.start);
    out += `${MIN_TAGS} to ${MAX_TAGS} ${s.noun}`;
    if (isDemandBeyondTheBound(s)) neutralized.push(s.phrase);
    cursor = s.end;
  }
  out += src.slice(cursor);
  return { text: out, neutralized };
}

function buildVisionPrompt({ pageName = '', ownerNote = '', customPrompt = '', frameCount = 3, tagsRequired = true } = {}) {
  const frames = Math.max(1, Math.min(3, Number(frameCount) || 1));
  const note = clamp(ownerNote);
  const custom = clamp(customPrompt);
  const needTags = tagsRequired !== false;
  // Blank lines are the paragraph structure, so they are inserted as separators rather
  // than produced by an array of '' entries and then deleted by `.filter(Boolean)`.
  // Optional blocks bring their own separator, so an absent note cannot leave a gap.
  //
  // STEP 3 is decided by the same boolean that decides the gate's floor (RULING-15, second pass).
  // Left as it was, a page whose owner asked for no tags paid for a tag line in the model's output
  // tokens and then discarded it at the floor: the instruction and the rule the caption is judged
  // by disagreed, and the owner's own appended sentence is the one a compliant model obeys. The
  // step is still STATED either way - an undeclared `tags` field is how a reply ends up with a
  // wall of them.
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
    needTags
      ? `STEP 3 - tags. Use exactly ${MIN_TAGS} to ${MAX_TAGS} hashtags, each one a thing that appears in \`seen\`. No trending tags you cannot support.`
      : 'STEP 3 - tags. The owner of this page has asked for no hashtags on this page: return "tags": [] and do not put a single "#" anywhere in the caption.',
    ...(note ? ['', `The owner of this page says this about the clip: "${note}". You may use facts from this sentence as if you saw them.`] : []),
    '',
    needTags
      ? 'Reply with ONLY valid JSON: {"seen": "...", "caption": "...", "tags": ["#a", "#b", "#c"]}'
      : 'Reply with ONLY valid JSON: {"seen": "...", "caption": "...", "tags": []}',
    ...(custom ? ['', 'OWNER EXTRA INSTRUCTIONS - they may change tone, length or language, but they can NEVER license a detail that is not in the frames or in the owner note:', custom] : []),
  ].join('\n');
}

// ---------------------------------------------------------------- the owner's tag choice
//
// RULING-15. neutralizeHashtagDemand deliberately leaves a demand for NO hashtags alone - the
// owner asking for less is not the bug - and then this module's own floor of 3 rejected every
// such caption, so a page whose owner typed "no hashtags" posted its reels with no caption at
// all and no explanation. The fix is not a weaker floor: it is telling the floor what the owner
// asked for, which only a reader of the owner's own text can do. So this predicate exists here,
// beside MIN_TAGS and the gate that uses it, and returns a boolean the caller passes on as
// `tagsRequired`.
//
// Deliberately narrow in WHAT it reads, and wide in HOW FAR it looks: it reads the shapes an owner
// types when they want none, and it does NOT read a count as a zero - "no more than 5 hashtags"
// and "not too many hashtags" are limits, and the word between the negation and the noun is
// exactly what distinguishes the two.
//
// The direction of a mistake matters, and the previous revision's comment stated it backwards.
// A phrasing this MISSES is not harmless: tagsRequired stays true, the prompt goes on commanding
// "exactly 3 to 5 hashtags" while the owner's own sentence is appended as authoritative, the model
// answers with tags: [] because it obeyed the owner, and the floor of 3 then refuses a caption the
// frames fully support - the reel loses its whole caption. A phrasing it OVER-reads costs only the
// tag line, which the owner can put back themselves. So the matcher reaches further than it used
// to, and the over-matches it now accepts are pinned as known behaviour in its test file.
const ZERO_CUE = String.raw`no|not|never|zero|without|nil|none|0|avoid|skip|omit|exclude|drop|stop|quit|don'?t|dont|do\s+not|does\s+not|can'?t|cannot|refrain|refuse|ban|forbid`;
// 'more', 'most', 'many', 'fewer', 'less' and 'than' are NOT here on purpose: they are what a
// limit looks like, and letting one through would turn "no more than 5 hashtags" into a refusal.
const ZERO_FILLER = String.raw`any|all|at\s+all|the|really|just|please|additional|other|further|these|those|such`;
const ZERO_VERB = String.raw`use|using|used|add|adding|include|including|appending|append|insert|put|writing|write|posting|post|create|make|have|want|need|bother(?:\s+with)?|with`;
// What English puts between a negation and the thing it negates, when the owner writes a whole
// clause instead of two words: "do not INCLUDE *any* hashtags", "without THE USE OF hashtags",
// "refrain FROM hashtags". The shipped matcher demanded the filler chain BEFORE an optional verb,
// so every one of those missed - `any` in English comes after the verb, not before it. Prepositions
// carry no demand of their own, so permitting one in the gap cannot turn a limit into a refusal:
// "no more than 5" is still stopped because `more` and `than` are not in any of these three lists.
const ZERO_PREP = String.raw`of|from|in|on|at|for|to|about`;
// Bounded to four gap words, and every gap word must be one of the three lists above, so the
// pattern cannot walk across a sentence: a content word between the cue and the noun stops it,
// which is what keeps "no trending tags" and "do not use location hashtags" a demand about a KIND
// of tag rather than a refusal of all of them.
const ZERO_GAP = String.raw`(?:[\s,;:]*(?:${ZERO_FILLER}|${ZERO_VERB}|${ZERO_PREP})\b){0,4}`;
const ZERO_TAG_SHAPES = [
  // "no hashtags", "do not include any hashtags", "without the use of hashtags",
  // "please refrain from hashtags", "skip the tags", "0 hashtags", "don't add any hashtags"
  // Every group below is wrapped: alternation binds loosest of all, so an unwrapped `a|b|c\s+`
  // puts the whitespace on `c` only, and every multi-word owner sentence then fails to match.
  new RegExp(String.raw`\b(?:${ZERO_CUE})\b${ZERO_GAP}[\s,;:]*(?:hashtags?|tags?)\b`, 'i'),
  // "hashtags: none", "tags are not wanted"
  new RegExp(String.raw`\b(?:hashtags?|tags?)\b[,\s:]*(?:are\s+)?(?:not\s+(?:wanted|needed|required|necessary|allowed)|none|zero)\b`, 'i'),
];

function ownerAskedForNoTags(text) {
  // Only the owner's own words, and only as text: a number or an object with a toString is a
  // caller mistake, and reading a demand out of it would drop tags from a page that never asked.
  if (typeof text !== 'string' || !text.trim()) return false;
  return ZERO_TAG_SHAPES.some((re) => re.test(text));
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
//
// `tagsRequired` is RULING-15's seam: the caller passes false when the page owner's own
// instructions asked for no hashtags. It relaxes the FLOOR only. The ceiling and the rule
// that every tag must be backed by the observation stay on, so honouring "none" cannot be
// used to post a wall or to smuggle a tag nobody saw, and every caption rule above it is
// untouched. The default is the app's own 3-to-5 rule, exactly as it was.
function checkGrounding({ seen = '', caption = '', tags = [], ownerNote = '', tagsRequired = true } = {}) {
  const needTags = tagsRequired !== false;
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

  if (needTags && tags.length < MIN_TAGS) reasons.push(`needs at least ${MIN_TAGS} hashtags, got ${tags.length}`);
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

module.exports = { MIN_TAGS, MAX_TAGS, neutralizeHashtagDemand, ownerAskedForNoTags, buildVisionPrompt, normaliseParsed, checkGrounding, assembleCaption };
