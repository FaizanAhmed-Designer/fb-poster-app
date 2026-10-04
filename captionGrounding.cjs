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

const STOPWORDS = new Set(('a an the and or but if then than that this these those of in on at to for from with without '
  + 'is are was were be been being it its his her their they them you your we our i me my as so such very more most '
  + 'some any all not no yes up down out over under into about just really today first new like look see watch').split(' '));

function words(text) {
  return String(text || '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
}

function buildVisionPrompt({ pageName = '', ownerNote = '', customPrompt = '', frameCount = 3 } = {}) {
  const frames = Math.max(1, Math.min(3, Number(frameCount) || 1));
  const note = String(ownerNote || '').trim();
  const custom = String(customPrompt || '').trim();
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
    '',
    note ? `The owner of this page says this about the clip: "${note}". You may use facts from this sentence as if you saw them.` : '',
    '',
    'Reply with ONLY valid JSON: {"seen": "...", "caption": "...", "tags": ["#a", "#b", "#c"]}',
    ...(custom ? ['', 'OWNER EXTRA INSTRUCTIONS - they may change tone, length or language, but they can NEVER license a detail that is not in the frames or in the owner note:', custom] : []),
  ].filter(Boolean).join('\n');
}

function tagList(tags) {
  const raw = Array.isArray(tags) ? tags : String(tags || '').split(/[\s,]+/);
  return raw.map(t => String(t).trim().replace(/^#*/, '').replace(/\s+/g, '')).filter(Boolean)
    .map(t => `#${t}`).filter((v, i, a) => a.indexOf(v) === i);
}

function normaliseParsed(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('AI reply was not an object');
  const clean = (v) => String(Array.isArray(v) ? v.join(' ') : v || '')
    .replace(/```json|```/gi, '').replace(/^\s*["']|["']\s*$/g, '').trim();
  const seen = clean(raw.seen);
  const caption = clean(raw.caption).replace(/\r/g, '');
  if (!seen) throw new TypeError('AI reply carried no observation (seen)');
  if (!caption) throw new TypeError('AI reply carried no caption');
  return { seen, caption, tags: tagList(raw.tags).slice(0, MAX_TAGS + 2) };
}

// Everything the caption claims must be traceable to the observation or the owner's
// own words. Counting shared content words is a deliberately blunt test: it lets a
// paraphrase through and stops an invented story cold.
function checkGrounding({ seen = '', caption = '', tags = [], ownerNote = '' } = {}) {
  const reasons = [];
  const body = String(caption || '').trim();
  if (body.length < MIN_CAPTION_CHARS) reasons.push('caption came back too short to post');
  if (body.length > MAX_CAPTION_CHARS) reasons.push('caption too long for a Reel (keep it under 4 lines)');
  if (/```/i.test(body)) reasons.push('reply contained markdown fences');

  // One evidence list feeds both checks below: a caption and its tags have to trace back
  // to the same thing, and two copies of the rule would let them drift apart.
  const evidenceWords = [...words(seen), ...words(ownerNote)];
  const evidence = new Set(evidenceWords);
  if (!evidence.size) reasons.push('no observation to check against');
  else {
    const used = words(body);
    if (used.length) {
      const unmatched = [...new Set(used.filter(w => !evidence.has(w)))];
      const support = used.length - unmatched.length;
      if (support / used.length < 0.5) {
        reasons.push(`caption is not supported by what it saw (only ${support} of ${used.length} words appear in the observation: ${unmatched.slice(0, 6).join(', ')})`);
      }
    }
  }

  if (tags.length < MIN_TAGS) reasons.push(`needs at least ${MIN_TAGS} hashtags, got ${tags.length}`);
  if (tags.length > MAX_TAGS) reasons.push(`needs no more than ${MAX_TAGS} hashtags, got ${tags.length}`);
  // A tag may come from the owner's note as readily as from the frame - "#rescue" on
  // a clip the owner labelled a rescue is not an invention.
  for (const t of tags) {
    const stem = t.slice(1).toLowerCase();
    if (!evidenceWords.some(w => w.startsWith(stem.slice(0, Math.min(stem.length, 5))))) {
      reasons.push(`tag ${t} is not in what it saw`);
      break;
    }
  }
  return { ok: reasons.length === 0, reasons };
}

function assembleCaption({ caption = '', tags = [] } = {}) {
  const body = String(caption).replace(/\r/g, '').trim();
  const line = tagList(tags).slice(0, MAX_TAGS).join(' ');
  return line ? `${body}\n\n${line}` : body;
}

module.exports = { MIN_TAGS, MAX_TAGS, buildVisionPrompt, normaliseParsed, checkGrounding, assembleCaption };
