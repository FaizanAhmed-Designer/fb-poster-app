// Talking to Groq. One module, two paths:
//   - generateCaption(): the legacy text-only call. It still writes captions for callers
//     that have no frames, but it may no longer invent a subject from a file name.
//   - captionFromFrames(): the vision call. Up to three decoded frames go with the prompt,
//     and every reply says which model was asked and which one answered.
//
// The vision PROMPT is not built here. captionGrounding.buildVisionPrompt owns it, so a
// caption and the gate that checks it are written against one set of rules; a second
// builder here would let them drift apart and the feature would stop meaning anything.
// This module consumes only that module's tag bounds - which is also why the bounds are
// imported once at the top instead of being typed as numbers anywhere below.
const { MIN_TAGS, MAX_TAGS } = require('./captionGrounding.cjs');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';
// Measured against the owner's account on 2026-10-04: llama-3.3-70b-versatile - the
// value that used to be the default - is not offered there, and every caption was
// being written by the fallback without saying so.
const VISION_MODEL = 'qwen/qwen3.8-27b';
const TEXT_MODEL = 'openai/gpt-oss-120b';
const RETIRED_DEFAULT_MODEL = 'llama-3.3-70b-versatile';
// The text path and the vision path are different models. Do not point the text
// fallback at the vision model: generateCaption() is a plain text call.
const FALLBACK_MODEL = TEXT_MODEL;
// Each image costs about 2048 tokens, so a fourth frame is paid for out of the answer.
const MAX_IMAGES = 3;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
// to the bounds the app can actually post, and the phrases it rewrote come back so a
// caller can tell the owner what happened to their own instruction. A demand for NO
// hashtags is respected - it is the owner asking for less, and turning it into "3 to 5"
// would be the app overriding a choice that was never the bug.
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

function buildPrompt(context, fileName, customPrompt) {
  const rawCustom = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  // The stored value goes through the cap before it is echoed, so an owner who saved a
  // wall before this shipped does not keep getting one.
  const custom = neutralizeHashtagDemand(rawCustom).text;
  return [
    'You are an expert social media copywriter who writes long, viral, high-engagement Facebook Reels captions.',
    `Video file: ${fileName}`,
    context
      ? `This is the AI-video generation prompt / context for the video: ${context}`
      : 'The owner has not described this video and you cannot see it. Write a short, honest caption that works for any clip on this page, and do NOT name a subject, place, product or event you were not given.',
    '',
    'DEFAULT STYLE — follow this only where the custom instructions at the end do not say otherwise:',
    'Write ONE LONG caption. This is important: the caption must be genuinely long and detailed, NOT 2-4 lines.',
    'Structure the caption as 5 to 8 short lines / mini-paragraphs, separated by line breaks, roughly 700-1200 characters total:',
    '- Line 1: a strong scroll-stopping hook.',
    '- Next 3-5 lines: vivid, prompt-style description of the scene, subject, action, mood, lighting and visual details so the reader can fully picture the video. Write it out fully and descriptively.',
    '- Then 1-2 lines that build emotion, curiosity, or relatability for the viewer.',
    '- Final line: a clear call-to-action or an engaging question that drives comments and shares.',
    '',
    'Default strict rules:',
    '- ABSOLUTELY NO emojis, emoticons, or symbol characters anywhere in the caption or tags.',
    '- Use clean formatting with real line breaks between lines.',
    '- Keep language natural and human, not robotic.',
    '',
    `Hashtags: ${MIN_TAGS} to ${MAX_TAGS}, each one a thing from the caption itself.`,
    'All hashtags must be single words/phrases with no spaces, each starting with #, and all relevant to the video.',
    ...(custom ? [
      '',
      'FINAL OVERRIDE — CUSTOM INSTRUCTIONS FROM THE PAGE OWNER (HIGHEST PRIORITY):',
      'The page owner wrote the instructions below for THEIR page. On ANY conflict between these instructions and the default style above — length, structure, language, emojis, hashtags, tone, anything — FOLLOW THE CUSTOM INSTRUCTIONS and ignore the conflicting default.',
      'The custom instructions define exactly WHAT to generate — nothing more. If they ask only for hashtags (or any specific part), produce ONLY that part and set "caption" to an empty string when the owner did not ask for caption text. Never add sections the owner did not request.',
      'Even while overriding, keep the output valid for the JSON reply shape shown after this block.',
      `Custom instructions: ${custom}`,
    ] : []),
    '',
    'Reply with ONLY valid JSON, no markdown fences, in this exact shape:',
    '{"caption": "your full caption text with line breaks as \\n", "tags": ["#tag1", "#tag2", "..."]}',
  ].join('\n');
}

// Models write multi-line captions, and a good number of them put the line breaks in the
// JSON as real newline characters instead of the \n the prompt asked for. Raw control
// characters inside a string literal are not valid JSON, so the whole reply - caption and
// observation included - would be lost to a parse error. Escaping them where they stand is
// the difference between a caption and nothing.
function escapeBareControlChars(s) {
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '\\') { out += ch + (s[++i] ?? ''); continue; }
    if (ch === '"') { inString = false; out += ch; continue; }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch === '\t') { out += '\\t'; continue; }
    if (ch < ' ') { out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`; continue; }
    out += ch;
  }
  return out;
}

function extractJson(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('AI returned no JSON');
  return JSON.parse(escapeBareControlChars(cleaned.slice(start, end + 1)));
}

async function callGroq({ apiKey, model, prompt, fetchImpl = fetch }) {
  const res = await fetchImpl(GROQ_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.8,
      max_tokens: 1600,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || `Groq HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    const ra = Number(res.headers && res.headers.get('retry-after'));
    if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = ra * 1000;
    throw err;
  }
  const content = body?.choices?.[0]?.message?.content;
  if (!content) throw new Error('AI returned empty response');
  return extractJson(content);
}

async function callGroqWithRetry({ apiKey, model, prompt, fetchImpl = fetch, retries = 3, sleepImpl = sleep }) {
  let attempt = 0;
  for (;;) {
    try {
      return await callGroq({ apiKey, model, prompt, fetchImpl });
    } catch (e) {
      const rateLimited = e.status === 429 || e.status === 503;
      if (!rateLimited || attempt >= retries) throw e;
      const backoff = e.retryAfterMs || (1000 * Math.pow(2, attempt));
      await sleepImpl(backoff);
      attempt++;
    }
  }
}

// Text-only callers keep working. What changed: no topic is invented from a file name, a
// saved hashtag wall in the owner's instructions is capped, and a substitution is said out
// loud instead of happening in silence - including the retired default, which this account
// does not even offer, so asking for it is one wasted round trip per caption.
async function generateCaption({ apiKey, model, context, fileName, customPrompt, fetchImpl = fetch, retries = 3, sleepImpl = sleep } = {}) {
  if (!apiKey) throw new Error('AI API key not set — add your Groq API key in Settings');
  const { text, neutralized } = neutralizeHashtagDemand(typeof customPrompt === 'string' ? customPrompt : '');
  if (neutralized.length) {
    console.warn(`[AI] capped the hashtag count in this page's saved custom instructions to ${MIN_TAGS} to ${MAX_TAGS}: ${neutralized.map(p => `"${p}"`).join(', ')}`);
  }
  const prompt = buildPrompt(context, fileName, text);
  const asked = String(model || '').trim() || TEXT_MODEL;
  const target = asked === RETIRED_DEFAULT_MODEL ? FALLBACK_MODEL : asked;
  if (target !== asked) {
    console.warn(`[AI] "${asked}" is not offered on this Groq account, so "${target}" writes this caption. Pick a model in Settings.`);
  }
  const call = (m) => callGroqWithRetry({ apiKey, model: m, prompt, fetchImpl, retries, sleepImpl });
  try {
    return await call(target);
  } catch (e) {
    if (target !== FALLBACK_MODEL && (e.status === 404 || /model|decommission|not found/i.test(e.message))) {
      console.warn(`[AI] "${target}" was not available, so "${FALLBACK_MODEL}" answered instead.`);
      return await call(FALLBACK_MODEL);
    }
    throw e;
  }
}

function stripEmojis(text) {
  return String(text || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{2190}-\u{21FF}\u{2300}-\u{23FF}]/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// The last stop before a caption is stored or posted. The bound lives here too, not only in
// the prompt, because prompts are requests: a model that ignores one still cannot put twenty
// tags on someone's reel. (The vision path uses captionGrounding.assembleCaption, which
// bounds the same way and refuses a wall out right.)
function formatCaption(parsed) {
  const caption = stripEmojis(String(parsed.caption || '').trim());
  const tags = Array.isArray(parsed.tags) ? parsed.tags.map(t => stripEmojis(String(t).trim())).filter(Boolean) : [];
  const tagLine = tags.slice(0, MAX_TAGS).map(t => (t.startsWith('#') ? t : `#${t}`)).join(' ');
  return tagLine ? `${caption}\n\n${tagLine}`.trim() : caption;
}

function buildVisionMessages({ prompt, images = [] }) {
  const content = [{ type: 'text', text: String(prompt || '') }];
  for (const url of images.slice(0, MAX_IMAGES)) content.push({ type: 'image_url', image_url: { url } });
  return [{ role: 'user', content }];
}

async function listModels({ apiKey, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('AI API key not set - add your Groq API key in Settings');
  const res = await fetchImpl(GROQ_MODELS_URL, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Groq said HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  return (body.data || []).map(m => String(m.id)).sort();
}

// One vision call. Returns { parsed, modelUsed, modelNote } or { parsed: null,
// error } - never a half answer, and never a different model than asked for
// without saying which one answered.
// `promptText` is accepted as an alias for `prompt` because the orchestrator hands the
// built text over under that name; an empty text part would silently strip the rules the
// caption is supposed to follow.
async function captionFromFrames({ apiKey, model = VISION_MODEL, images = [], prompt, promptText, fetchImpl = fetch, sleepImpl = sleep, retries = 2 } = {}) {
  if (!apiKey) return { parsed: null, error: 'no-api-key', modelNote: 'Add your Groq API key in Settings.' };
  if (!Array.isArray(images) || !images.length) return { parsed: null, error: 'no-frames', modelNote: 'No frame could be read from the video.' };
  // Checked before anything goes out: a frame that is not a data URL is a caller mistake
  // (the frame objects instead of their .dataUrl, or an undefined entry that would be
  // dropped by JSON.stringify and leave the model answering about a video it cannot see).
  const unusable = images.filter(u => typeof u !== 'string' || !/^data:image\//i.test(u.trim()));
  if (unusable.length) return { parsed: null, error: `images-not-usable: every image must be a data:image URL from frameExtract, got ${unusable.length} of ${images.length} that are not (${JSON.stringify(String(unusable[0]).slice(0, 60))})`, modelNote: '' };
  if (images.length > MAX_IMAGES) return { parsed: null, error: `too many images - the API takes at most ${MAX_IMAGES}`, modelNote: '' };
  // The prompt arrives already built - by captionGrounding.buildVisionPrompt, with the
  // owner's saved instructions echoed into it. If that saved text still carries a hashtag
  // count, this request would ask for a wall and get refused by its own grounding check, so
  // the count is capped here too, out loud, using the same bounds the gate measures against.
  // This is not a second prompt builder: it changes no rule, it only refuses to send a
  // number this app cannot post.
  const text = neutralizeHashtagDemand(String(prompt || promptText || ''));
  if (text.neutralized.length) {
    console.warn(`[AI] capped a hashtag count in the vision prompt to ${MIN_TAGS} to ${MAX_TAGS}: ${text.neutralized.map(p => `"${p}"`).join(', ')}`);
  }
  const messages = buildVisionMessages({ prompt: text.text, images });
  let asked = model, note = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(GROQ_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: asked, messages, temperature: 0.7, max_tokens: 700, response_format: { type: 'json_object' } }),
        signal: AbortSignal.timeout(75_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = body?.error?.message || `Groq HTTP ${res.status}`;
        const gone = res.status === 404 || /model|does not exist|not found|decommission/i.test(msg);
        if (gone && asked !== VISION_MODEL) {
          note = `"${asked}" was not available, so "${VISION_MODEL}" answered instead.`;
          asked = VISION_MODEL;
          attempt = -1;   // restart the retry budget on the model that is known to exist
          continue;       // safe: the next pass cannot re-enter this branch, asked === VISION_MODEL
        }
        // Rate limits are the retry case. The wait is skipped on the last attempt, because
        // there is nothing left to wait for - it would only delay the answer.
        if (res.status === 429 || res.status === 503) {
          if (attempt < retries) await sleepImpl(((Number(res.headers && res.headers.get('retry-after')) || 1) * 1000) * Math.pow(2, attempt));
          continue;
        }
        return { parsed: null, error: `provider-error: ${String(msg).slice(0, 200)}`, modelUsed: asked, modelNote: note };
      }
      const content = body?.choices?.[0]?.message?.content;
      if (!content) return { parsed: null, error: 'provider-error: empty response', modelUsed: asked, modelNote: note };
      // A reply with no JSON in it is a permanent answer, not a transient one: retrying it
      // buys three 75s timeouts to say the same thing.
      try {
        return { parsed: extractJson(content), modelUsed: asked, modelNote: note };
      } catch (e) {
        return { parsed: null, error: `provider-error: ${String(e.message || e).slice(0, 200)}`, modelUsed: asked, modelNote: note };
      }
    } catch (e) {
      if (attempt === retries) return { parsed: null, error: `provider-error: ${String(e.message || e).slice(0, 200)}`, modelUsed: asked, modelNote: note };
      await sleepImpl(1000 * Math.pow(2, attempt));
    }
  }
  return { parsed: null, error: 'provider-error: gave up after retries', modelUsed: asked, modelNote: note };
}

module.exports = {
  generateCaption, formatCaption, buildPrompt, neutralizeHashtagDemand,
  VISION_MODEL, TEXT_MODEL, RETIRED_DEFAULT_MODEL, MAX_IMAGES,
  buildVisionMessages, captionFromFrames, listModels,
};
