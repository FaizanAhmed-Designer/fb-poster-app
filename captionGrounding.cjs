// The anti-fiction layer for AI captions. Pure: no files, no network, no database -
// which is the whole point, because "would this caption have been caught?" is a
// question that must be answered without spending an API call.
//
// A caption is only allowed to say things that appear in `seen` (what the vision
// model observed in the decoded frames) or in what the page owner typed. That is the
// difference between a caption describing the clip and one describing a guess.
//
// It also repairs. `checkGrounding` answers two questions in one result: `ok`, whether the
// reply can be posted exactly as it arrived, and `repaired`, the best honest thing to post
// when it cannot. A gate that only said "no" is what left 22 of 23 reels on this machine
// with no caption at all - the model saw the clip correctly and wrote a caption about it, and
// the gate threw both away because the caption's wording did not overlap the observation's.
// What is checked, and why, is documented at the checks themselves.

const MIN_TAGS = 3;
const MAX_TAGS = 5;
const MAX_CAPTION_CHARS = 500;
const MIN_CAPTION_CHARS = 24;
// The custom-prompt mode has no observation to be concise against, and the owner's own
// instructions are what define the length there - so its bound is the platform's, not the
// four-line rule the vision path is asked to write to.
const MAX_CUSTOM_CAPTION_CHARS = 1500;
// One shared word this long is what makes a caption "about" the clip. Shorter words are
// glue: `sea`, `wet`, `wide` appear in almost any outdoor observation and would let a
// caption about something else entirely claim a subject it never mentioned.
const MIN_SUBJECT_WORD = 4;
// ownerNote and customPrompt are free-text boxes, and both of them reach this module
// twice: into the prompt, and (for the note) into the evidence set. Unbounded, a
// 200-word keyword-spam note would grow the evidence set until almost any caption could
// claim a subject from it and any fabricated name could pass as one the owner typed. The
// owner keeps the right to license their own words - that is a documented design decision -
// but the influence of those words is bounded here, so "bounded" is a property of this
// module rather than of a caller's memory.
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
// a wall: on the legacy path it gets posted verbatim, and on the vision path the reply
// arrives with twenty tags the observation cannot back, most of which the repair then has to
// drop. Either way the owner's demand and what the app can post disagree on every clip.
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
// owner asking for less is not the bug - and this predicate exists so the rest of the module
// honours that too: the prompt stops commanding "exactly 3 to 5 hashtags" and the tag line is
// emptied instead of topped up. Only a reader of the owner's own text can tell the two apart,
// which is why it lives here beside MIN_TAGS rather than in the caller.
//
// Deliberately narrow in WHAT it reads, and wide in HOW FAR it looks: it reads the shapes an owner
// types when they want none, and it does NOT read a count as a zero - "no more than 5 hashtags"
// and "not too many hashtags" are limits, and the word between the negation and the noun is
// exactly what distinguishes the two.
//
// The direction of a mistake matters, and the previous revision's comment stated it backwards.
// A phrasing this MISSES is not harmless: tagsRequired stays true, the prompt goes on commanding
// "exactly 3 to 5 hashtags" while the owner's own appended sentence is the one a compliant model
// obeys, and the page ends up with a tag line its owner explicitly asked not to have. A phrasing
// it OVER-reads costs only the tag line, which the owner can put back themselves. So the matcher
// reaches further than it used to, and the over-matches it now accepts are pinned as known
// behaviour in its test file.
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
  // checkGrounding, which counts what arrived and tells the owner "the reply sent 7 hashtags
  // and the cap is 5" rather than silently trimming it here. The bound itself is only about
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

// ---------------------------------------------------------------- what a caption may claim
//
// Two different questions, and the module used to ask only the second one:
//
//   HARD CLAIMS - a name, a number, a date, a quotation. These are checkable against the
//   frames one at a time, and when one is absent it is a fabrication a reader would believe.
//   "Captain Mario", "the Amalfi Coast", "3 hours", "October". A single one of these is
//   enough to make the whole caption untrustworthy, because the reader cannot tell which
//   half is true.
//
//   SUBJECT - is this caption about the thing in the frames at all? One shared substantive
//   word answers it.
//
// The 50%-word-overlap floor that used to stand in for both was the reason 7 of the 23
// recorded caption attempts on this machine were thrown away: it measured how much of a
// four-line piece of marketing copy was spelled identically in a fifteen-word observation.
// Real copy does not reuse an observation's vocabulary - "that first run into the sea is the
// whole point" shares almost nothing with "a puppy running through shallow sea water" while
// being entirely honest about it - so the floor refused honest captions and, because a
// refusal deletes the caption rather than fixing it, the reel went out with nothing.
//
// Both checks below deliberately UNDER-match, in the same direction `stem` does: an
// all-caps token is treated as emphasis rather than as a name, `march` and `may` are not read
// as months, and a number already present anywhere in the evidence licenses any use of it.
// A missed claim costs one inaccurate caption. A false claim costs the caption entirely.

const QUOTE_RE = /["\u201c]([^"\u201d]{2,200})["\u201d]/g;
const NUMBER_RE = /\d[\d.,:'\u2019]*/g;
// `march` and `may` are absent on purpose: they are ordinary verbs far more often than they
// are months, and flagging "may" would salvage most of the captions that were already fine.
const DATE_NAME_RE = /\b(?:january|february|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;

// The names in a caption that the observation never mentioned.
function properNounClaims(body, evidenceStems) {
  const out = [];
  for (const rawLine of String(body || '').split(/\n+/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // A line written entirely in capitals is the model shouting a hook, not naming things.
    // "POV: YOU MISS THIS" is style; reading five proper nouns out of it would salvage a
    // caption that had nothing wrong with it.
    const letters = line.replace(/[^\p{L}]/gu, '');
    if (letters && letters === letters.toUpperCase()) continue;
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const tokens = sentence.match(/[\p{L}\p{N}'\u2019-]+/gu) || [];
      tokens.forEach((tok, i) => {
        if (i === 0) return;                    // a sentence-initial capital is English, not a claim
        if (!/^\p{Lu}/u.test(tok)) return;      // not capitalised, so not a name
        if (tok === tok.toUpperCase()) return;  // an acronym or emphasis: under-matched on purpose
        const bare = tok.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
        if (bare.length < 2) return;
        if (evidenceStems.has(stem(bare))) return;
        out.push(tok);
      });
    }
  }
  return out;
}

// Everything in the caption that a reader could check and find to be false. Returned as
// { kind, text } so the caller can say WHICH class of thing was invented, which is the
// difference between an actionable refusal and "not grounded".
function hardClaims({ caption = '', evidence = '' } = {}) {
  const body = String(caption || '');
  const evText = String(evidence || '').toLowerCase();
  const evStems = new Set(words(evidence).map(stem));
  const claims = [];

  for (const m of body.matchAll(QUOTE_RE)) {
    const said = m[1].trim();
    // A quotation is the one claim the frames can support directly - text on screen lands in
    // the observation verbatim. Absent from it, the model wrote dialogue nobody spoke.
    if (said && !evText.includes(said.toLowerCase())) claims.push({ kind: 'quote', text: said });
  }
  for (const m of body.matchAll(NUMBER_RE)) {
    const n = m[0].replace(/[.,:'\u2019]+$/, '');
    if (n && !evText.includes(n)) claims.push({ kind: 'number', text: n });
  }
  for (const m of body.matchAll(DATE_NAME_RE)) {
    if (!evStems.has(stem(m[0].toLowerCase()))) claims.push({ kind: 'date', text: m[0] });
  }
  for (const name of properNounClaims(body, evStems)) claims.push({ kind: 'name', text: name });
  return claims;
}

function stripFences(text) {
  return String(text || '').replace(/```/g, '').trim();
}

// A caption that will not fit is cut on a line, then on a word: a Reel caption ending
// mid-word looks like a bug, and the owner reads it as one.
function fitLength(text, maxChars) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  const room = maxChars - 1;
  const head = s.slice(0, room);
  const atLine = head.lastIndexOf('\n');
  const cut = atLine > room * 0.5 ? atLine : head.lastIndexOf(' ');
  return `${(cut > 0 ? head.slice(0, cut) : head).trim()}\u2026`;
}

// The rules that need no observation: a caption has to exist, fit, and not carry the code
// fence the model wrapped its JSON in. Exported on its own because the custom-prompt mode
// has nothing to ground against - there is no `seen` - and it still must not post a
// fence-wrapped 4000-character wall.
function checkShape(caption, { maxChars = MAX_CAPTION_CHARS } = {}) {
  const body = stripFences(caption).replace(/\r/g, '');
  const reasons = [];
  if (!body) reasons.push('the AI sent no caption text');
  else if (body.length < MIN_CAPTION_CHARS) reasons.push('caption came back too short to post');
  if (body.length > maxChars) reasons.push(`caption too long for a Reel (over ${maxChars} characters)`);
  if (/```/.test(String(caption || ''))) reasons.push('reply contained markdown fences');
  return { ok: reasons.length === 0, reasons, caption: fitLength(body, maxChars) };
}

// The observation used as the caption. It is the model's own sentence about the frames, so
// it is grounded by construction: this is what gets posted when the caption it wrote beside
// it cannot be trusted, which beats posting nothing - the outcome the old gate produced for
// 22 of 23 clips.
function salvageCaption(seen, { maxChars = MAX_CAPTION_CHARS } = {}) {
  return fitLength(stripFences(seen).replace(/\r/g, ''), maxChars);
}

// Tags are repaired, never fatal. A refusal over a hashtag threw away a caption the frames
// fully supported, which is the second of the two defects behind "1 caption out of 23 ever
// posted": the reason the owner saw was "tag #mud is not in what it saw", and what the reel
// lost was the whole caption. So the unbacked tags are dropped, the line is topped up from
// the observation's own words until the floor is met or the observation runs out, and what
// happened is reported as a note the owner can read.
function repairTags({ tags = [], evidenceStems = new Set(), evidenceWords = [], maxPart = 0, needTags = true } = {}) {
  if (!needTags) return { tags: [], notes: [] };
  const notes = [];
  const arrived = tagList(tags);
  const kept = [];
  const dropped = [];
  const usedStems = new Set();
  for (const t of arrived) {
    const text = t.slice(1).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (tagIsBacked(text, evidenceStems, maxPart)) { kept.push(t); usedStems.add(stem(text)); }
    else dropped.push(t);
  }
  if (dropped.length) notes.push(`dropped ${dropped.join(', ')} - not in what it saw`);

  // Topped up in the order the observation used, which is the order a description puts its
  // subject in: "a golden retriever puppy running through shallow sea water" yields
  // #goldenretriever-puppy-shaped tags before it yields #people.
  if (kept.length < MIN_TAGS) {
    const added = [];
    for (const w of evidenceWords) {
      if (kept.length + added.length >= MIN_TAGS) break;
      if (w.length < 3) continue;
      const s = stem(w);
      if (usedStems.has(s)) continue;
      usedStems.add(s);
      added.push(`#${w}`);
    }
    if (added.length) notes.push(`added ${added.join(', ')} from what it saw`);
    kept.push(...added);
  }
  const out = kept.slice(0, MAX_TAGS);
  if (needTags && out.length < MIN_TAGS) notes.push(`only ${out.length} hashtag${out.length === 1 ? '' : 's'} could be backed by what it saw`);
  if (arrived.length > MAX_TAGS) notes.push(`the reply sent ${arrived.length} hashtags and the cap is ${MAX_TAGS}`);
  return { tags: out, notes };
}

// Everything the caption claims must be traceable to the observation or to the owner's
// own words.
//
// This function judges AND repairs, and the two answers are separate on purpose. `ok` means
// "the reply as it arrived can be posted unchanged" - so a caller that only reads `ok`
// behaves exactly as it did before. `repaired` is what to post when `ok` is false: the
// caption salvaged or trimmed, the tag line rebuilt. Refusing was never the goal, and the
// version that only refused cost 22 of 23 reels their caption.
//
// `tagsRequired` is RULING-15's seam: the caller passes false when the page owner's own
// instructions asked for no hashtags. It empties the tag line rather than relaxing a floor,
// because there is no floor left to relax - tags are a note now, not a verdict.
function checkGrounding({ seen = '', caption = '', tags = [], ownerNote = '', tagsRequired = true } = {}) {
  const needTags = tagsRequired !== false;
  const reasons = [];
  const note = clamp(ownerNote);
  const body = stripFences(caption).replace(/\r/g, '');

  const shape = checkShape(caption);
  reasons.push(...shape.reasons);

  const evidenceWords = [...words(seen), ...words(note)];
  const evidenceStems = new Set(evidenceWords.map(stem));

  // A tag split never needs a part longer than the longest evidence stem plus the longest
  // plural suffix `stem` can strip - two net characters (`puppies` is seven and stems to
  // five), so the three in `+ 3` is slack, not a requirement. Measured with a loop, not a
  // spread into Math.max: `seen` is deliberately unbounded, and 200k evidence stems spread
  // as function arguments threw RangeError where this loop cannot.
  let maxPart = 0;
  for (const s of evidenceStems) {
    if (s.length + 3 > maxPart) maxPart = s.length + 3;
  }

  const tagsOut = repairTags({ tags, evidenceStems, evidenceWords, maxPart, needTags });

  let claims = [];
  let subject = null;
  if (!evidenceStems.size) {
    reasons.push('no observation to check against');
  } else {
    claims = hardClaims({ caption: body, evidence: `${seen} ${note}` });
    if (claims.length) {
      const named = [...new Set(claims.map(c => c.text))].slice(0, 6).join(', ');
      reasons.push(`caption claims ${named} - ${claims.length === 1 ? 'a detail' : 'details'} that are not in what it saw`);
    }
    // Distinct words on both sides: counting occurrences let a caption raise its own score
    // by repeating an invention, which is why the old floor needed the distinct rule at all.
    const used = [...new Set(words(body))];
    if (!used.length) {
      // A caption of nothing but glue words has no claim to check, which is not the same as
      // having no claim to refute: it says nothing about the clip, so it is not grounded in
      // it either.
      reasons.push('caption carries no content words, so nothing in it can be checked against the observation');
    } else {
      subject = used.find(w => w.length >= MIN_SUBJECT_WORD && evidenceStems.has(stem(w))) || null;
      if (!subject) {
        reasons.push(`caption is not about what it saw (none of its words are a thing from the observation: ${used.slice(0, 6).join(', ')})`);
      }
    }
  }

  // The repair. Order matters: a caption that names things nobody saw is replaced wholesale
  // rather than trimmed, because trimming it would keep the fabrication that made it
  // untrustworthy and drop the honest lines around it.
  const notes = [...tagsOut.notes];
  let outCaption = shape.caption;
  if (!evidenceStems.size) {
    outCaption = '';
  } else if (claims.length || !subject) {
    const salvaged = salvageCaption(seen);
    if (salvaged) {
      if (salvaged !== outCaption) notes.push('posted what it saw instead of the caption it wrote');
      outCaption = salvaged;
    }
  }
  const changed = outCaption !== String(caption || '').trim() || tagsOut.tags.join(' ') !== tagList(tags).slice(0, MAX_TAGS).join(' ');

  return {
    ok: reasons.length === 0,
    reasons,
    repaired: { caption: outCaption, tags: tagsOut.tags, changed, notes },
  };
}

// The custom-prompt mode's normaliser. Identical to normaliseParsed except that it does not
// demand a `seen`: there was no video on that path, so requiring an observation would refuse
// every reply it ever gets.
function normaliseCustomParsed(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('AI reply was not an object');
  const clean = (v) => String(Array.isArray(v) ? v.join(' ') : v || '')
    .replace(/```json|```/gi, '').replace(/^\s*["']|["']\s*$/g, '').trim();
  const caption = clean(raw.caption).replace(/\r/g, '');
  if (!caption) throw new TypeError('AI reply carried no caption');
  return { seen: '', caption, tags: tagList(raw.tags).slice(0, MAX_TAGS) };
}

function assembleCaption({ caption = '', tags = [] } = {}) {
  const body = String(caption).replace(/\r/g, '').trim();
  const line = tagList(tags).slice(0, MAX_TAGS).join(' ');
  return line ? `${body}\n\n${line}` : body;
}

module.exports = {
  MIN_TAGS, MAX_TAGS, MAX_CAPTION_CHARS, MIN_CAPTION_CHARS, MAX_CUSTOM_CAPTION_CHARS,
  neutralizeHashtagDemand, ownerAskedForNoTags, buildVisionPrompt,
  normaliseParsed, normaliseCustomParsed, checkGrounding, checkShape, hardClaims,
  assembleCaption, tagList,
};
