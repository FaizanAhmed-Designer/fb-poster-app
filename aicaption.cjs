// Talking to Groq. One module, three paths:
//   - generateCaption(): the legacy text-only call. It still writes captions for callers
//     that have no frames, but it may no longer invent a subject from a file name.
//   - captionFromFrames(): the vision call. Up to three decoded frames go with the prompt,
//     and every reply says which model was asked and which one answered.
//   - captionFromPrompt(): the owner's own instructions, as a text call. No frames, no
//     observation, no grounding gate - it is the mode that costs nothing of the vision
//     budget, which is a separate budget from the text model's at the provider.
//
// The two new paths share postChat(), so a rate limit means the same thing whichever one
// hit it. generateCaption() keeps its older retry loop: its three call sites assert on the
// thrown error, and postChat returns errors instead of throwing them.
//
// The vision PROMPT is not built here. captionGrounding.buildVisionPrompt owns it, so a
// caption and the gate that checks it are written against one set of rules; a second
// builder here would let them drift apart and the feature would stop meaning anything.
// For the same reason the hashtag-count cap is not here either: neutralizeHashtagDemand
// edits a count that captionGrounding's MIN_TAGS/MAX_TAGS define and whose own gate
// measures the result, so it lives there and this module only calls it on text on its way
// out. Nothing below rewrites a rule.
const { MIN_TAGS, MAX_TAGS, neutralizeHashtagDemand } = require('./captionGrounding.cjs');
const { readProviderLimit, describeBudget } = require('./aiBudget.cjs');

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
// A provider-said wait is honoured, not multiplied: these sleeps happen inside a batch
// posting loop, where a provider confidently advertising "retry in 300s" for every
// rate-limited clip would stall the whole queue. Ceiling on the WAIT, not on the retrying.
// It applies only to the PER-MINUTE class of throttle. The per-day one is not waited out at
// any length - postChat answers it immediately with an `ai-budget:` error, because it lifts
// in hours and every retry spent on it is a retry the next clip cannot have.
const MAX_RETRY_WAIT_MS = 30_000;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// The third argument is either the raw stored custom instructions or the already-sanitized
// { text, neutralized } result of neutralizeHashtagDemand. generateCaption passes the second
// one, because it reads `neutralized` to tell the owner their own saved count was capped -
// so the matcher runs once per string instead of twice, and the cap cannot be "tidied away"
// from either side. A raw string is still capped here: the three production call sites reach
// this function through generateCaption today, but a direct caller must not have to know that.

// The key a caption call should use. GROQ_API_KEY is checked first: on a desktop there is
// no env file a non-technical owner will ever open, so the database is the only place the
// key can live, but a hosted deploy has no UI until it has a row and the platform has a
// secrets screen. Setting the env is a deliberate act by whoever owns the container, so it
// wins rather than being silently outranked by a value left in the database.
function resolveApiKey(env, storedKey) {
  const fromEnv = String((env || process.env).GROQ_API_KEY || '').trim();
  const stored = String(storedKey || '').trim();
  return fromEnv || stored;
}

function buildPrompt(context, fileName, customPrompt) {
  const custom = customPrompt && typeof customPrompt === 'object' && typeof customPrompt.text === 'string'
    ? customPrompt.text.trim()
    : neutralizeHashtagDemand(typeof customPrompt === 'string' ? customPrompt.trim() : '').text;
  // Trimmed once, and it is the trimmed value that decides: every production call site hands
  // over `row.meta_context` exactly as the queue stores it, and metadata.json entries typed as
  // a space are common. A whitespace-only context is NO context - raw truthiness on it used to
  // re-admit the file name two lines below the rule that forbids inventing a subject, and then
  // offered the blank as "the context for the video".
  const ctx = String(context ?? '').trim();
  return [
    'You are an expert social media copywriter who writes long, viral, high-engagement Facebook Reels captions.',
    // A file name is something the model WAS given, and `golden-retriever-beach-day.mp4` is
    // exactly the kind of subject the no-context rule two lines below forbids it from naming.
    // So it is not sent at all when there is nothing else to describe, and when there is it
    // is sent labelled as what it is: a label, not evidence.
    ...(ctx ? [`Video file: ${fileName} - the file name says nothing about what is in it; describe only the context below.`] : []),
    ctx
      ? `This is the AI-video generation prompt / context for the video: ${ctx}`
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
    // The same ceiling as the vision path: an advertised wait is honoured, but never at a
    // length that parks a whole batch of queued clips.
    if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = Math.min(ra * 1000, MAX_RETRY_WAIT_MS);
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
// saved hashtag wall in the owner's instructions is capped, and a substitution is reported in
// the return value the way the vision path reports one - `console.warn` alone left the legacy
// rows unable to show which model wrote them. `fileName` is still accepted, because all three
// production call sites pass it, but buildPrompt only sends it when there is context to put
// beside it. Retired default: this account does not even offer it, so asking for it is one
// wasted round trip per caption.
async function generateCaption({ apiKey, model, context, fileName, customPrompt, fetchImpl = fetch, retries = 3, sleepImpl = sleep } = {}) {
  if (!apiKey) throw new Error('AI API key not set — add your Groq API key in Settings');
  // The one place the owner's saved text is capped on this path: `neutralized` is what makes
  // the warn below true, and buildPrompt is handed this result instead of running the same
  // matcher over the same string a second time and throwing the report away.
  const custom = neutralizeHashtagDemand(typeof customPrompt === 'string' ? customPrompt : '');
  if (custom.neutralized.length) {
    console.warn(`[AI] capped the hashtag count in this page's saved custom instructions to ${MIN_TAGS} to ${MAX_TAGS}: ${custom.neutralized.map(p => `"${p}"`).join(', ')}`);
  }
  const prompt = buildPrompt(context, fileName, custom);
  const asked = String(model || '').trim() || TEXT_MODEL;
  const target = asked === RETIRED_DEFAULT_MODEL ? FALLBACK_MODEL : asked;
  const notes = [];
  if (target !== asked) {
    console.warn(`[AI] "${asked}" is not offered on this Groq account, so "${target}" writes this caption. Pick a model in Settings.`);
    notes.push(`"${asked}" is not offered on this Groq account, so "${target}" writes this caption.`);
  }
  const call = (m) => callGroqWithRetry({ apiKey, model: m, prompt, fetchImpl, retries, sleepImpl });
  try {
    return { ...(await call(target)), modelUsed: target, modelNote: notes.join(' ') };
  } catch (e) {
    // Only a message that says this model is gone justifies swapping it for another: the old
    // pattern matched any text containing "model", so a 400 about the request itself was
    // answered with a different model and the real error never reached the owner.
    if (target !== FALLBACK_MODEL && (e.status === 404 || /does not exist|not found|decommissioned/i.test(e.message))) {
      console.warn(`[AI] "${target}" was not available, so "${FALLBACK_MODEL}" answered instead.`);
      notes.push(`"${target}" was not available, so "${FALLBACK_MODEL}" answered instead.`);
      return { ...(await call(FALLBACK_MODEL)), modelUsed: FALLBACK_MODEL, modelNote: notes.join(' ') };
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

// One HTTP conversation with the provider, shared by the vision path and the text path so
// that a rate limit means the same thing whichever of them hit it. Returns a single shape:
// { parsed, modelUsed, modelNote, error, budget } - never a half answer, and never a
// different model than asked for without saying which one answered.
//
// `budget` is the provider's own rate-limit state, read on EVERY answer including the
// successful ones, because the per-minute numbers ride along on a 200 too and the batch
// loop paces itself from them instead of discovering the ceiling by being refused.
async function postChat({ apiKey, model, messages, temperature, maxTokens, fetchImpl, sleepImpl, retries, fallbackModel }) {
  let asked = model;
  let note = '';
  let budget = null;
  let lastMessage = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(GROQ_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: asked, messages, temperature, max_tokens: maxTokens, response_format: { type: 'json_object' } }),
        signal: AbortSignal.timeout(75_000),
      });
      const body = await res.json().catch(() => ({}));
      const msg = res.ok ? '' : String(body?.error?.message || `Groq HTTP ${res.status}`);
      const snapshot = readProviderLimit({ status: res.status, headers: res.headers, message: msg });
      budget = snapshot;
      if (!res.ok) {
        lastMessage = msg;
        // Only a reply that says THIS MODEL IS GONE justifies asking a different one. The
        // old pattern included a bare `model`, so any 400 or 500 whose text happened to
        // contain that word was answered with a substitution and the real error - the one
        // the owner could act on - never surfaced.
        const gone = res.status === 404 || /does not exist|not found|decommissioned/i.test(msg);
        if (gone && asked !== fallbackModel) {
          note = `"${asked}" was not available, so "${fallbackModel}" answered instead.`;
          asked = fallbackModel;
          attempt = -1;   // restart the retry budget on the model that is known to exist
          continue;       // safe: the next pass cannot re-enter this branch, asked === fallbackModel
        }
        // A DAILY ceiling is not a transient one. It lifts in hours, so spending three
        // attempts and two waits on it is how a folder import used up its whole batch
        // budget to arrive at "gave up after retries" - a sentence that hides the only
        // fact the owner could have acted on. Answer at once, with the provider's own
        // numbers, and let the batch stop instead of hammering.
        if (snapshot.kind === 'per-day') {
          return {
            parsed: null, modelUsed: asked, modelNote: note, budget,
            error: `ai-budget: ${describeBudget(snapshot) || msg.slice(0, 200)}`,
          };
        }
        // Rate limits are the retry case. The wait is skipped on the last attempt, because
        // there is nothing left to wait for - it would only delay the answer. And it is
        // capped: retry-after is honoured, not multiplied by the backoff exponent up to some
        // absurd length, because this sleep happens inside a loop over a queue of clips.
        if (res.status === 429 || res.status === 503) {
          if (attempt < retries) {
            const advertised = snapshot.retryAfterMs ?? (snapshot.perMinute?.resetMs ?? null);
            const backoff = advertised != null ? advertised : 1000 * Math.pow(2, attempt);
            await sleepImpl(Math.min(backoff, MAX_RETRY_WAIT_MS));
          }
          continue;
        }
        return { parsed: null, error: `provider-error: ${msg.slice(0, 200)}`, modelUsed: asked, modelNote: note, budget };
      }
      const content = body?.choices?.[0]?.message?.content;
      if (!content) return { parsed: null, error: 'provider-error: empty response', modelUsed: asked, modelNote: note, budget };
      // A reply with no JSON in it is a permanent answer, not a transient one: retrying it
      // buys three 75s timeouts to say the same thing.
      try {
        return { parsed: extractJson(content), modelUsed: asked, modelNote: note, budget };
      } catch (e) {
        return { parsed: null, error: `provider-error: ${String(e.message || e).slice(0, 200)}`, modelUsed: asked, modelNote: note, budget };
      }
    } catch (e) {
      lastMessage = String(e.message || e);
      budget = budget || readProviderLimit({ status: 0, headers: null, message: lastMessage });
      if (attempt === retries) return { parsed: null, error: `provider-error: ${lastMessage.slice(0, 200)}`, modelUsed: asked, modelNote: note, budget };
      await sleepImpl(1000 * Math.pow(2, attempt));
    }
  }
  // Reachable only by exhausting the retry budget on a throttle. It carries the provider's
  // own last words: "gave up after retries" on its own told the owner nothing about a daily
  // token ceiling that had already been spent, which is what 16 of the 23 recorded caption
  // failures on this machine actually were.
  return {
    parsed: null, modelUsed: asked, modelNote: note, budget,
    error: `rate-limited: gave up after ${retries + 1} attempts${lastMessage ? ` — the AI service said: ${lastMessage.slice(0, 160)}` : ''}`,
  };
}

async function captionFromFrames({ apiKey, model = VISION_MODEL, images = [], prompt, promptText, fetchImpl = fetch, sleepImpl = sleep, retries = 2 } = {}) {
  if (!apiKey) return { parsed: null, error: 'no-api-key', modelNote: 'Add your Groq API key in Settings.', budget: null };
  if (!Array.isArray(images) || !images.length) return { parsed: null, error: 'no-frames', modelNote: 'No frame could be read from the video.', budget: null };
  // Checked before anything goes out: a frame that is not a data URL is a caller mistake
  // (the frame objects instead of their .dataUrl, or an undefined entry that would be
  // dropped by JSON.stringify and leave the model answering about a video it cannot see).
  const notUsable = (u) => typeof u !== 'string' || !/^data:image\//i.test(String(u).trim());
  if (images.some(notUsable)) {
    // Reported by position and type, never by value: Task 5 routes this string into the
    // row's stored `detail`, which is rendered in the queue, and a caller that swapped its
    // arguments would otherwise print an API key fragment on screen.
    const count = images.filter(notUsable).length;
    const firstAt = images.findIndex(notUsable);
    return { parsed: null, error: `images-not-usable: every image must be a data:image URL from frameExtract - ${count} of ${images.length} are not (first at index ${firstAt}, type ${typeof images[firstAt]}; the value is not echoed)`, modelNote: '', budget: null };
  }
  if (images.length > MAX_IMAGES) return { parsed: null, error: `too many images - the API takes at most ${MAX_IMAGES}`, modelNote: '', budget: null };
  // The prompt arrives already built - by captionGrounding.buildVisionPrompt, with the
  // owner's saved instructions echoed into it. captionGrounding owns this cap now (it defines
  // MIN_TAGS/MAX_TAGS and its gate measures the result); calling it again here on arrival is
  // the last-resort defence for a caller that hands over text built without it - Task 5 caps
  // at the source, and either way this refuses to send a count this app cannot post. If the
  // saved text still carried one, the request would ask for a wall and be refused by its own
  // grounding check, so the post would go out with no caption at all.
  const text = neutralizeHashtagDemand(String(prompt || promptText || ''));
  if (text.neutralized.length) {
    console.warn(`[AI] capped a hashtag count in the vision prompt to ${MIN_TAGS} to ${MAX_TAGS}: ${text.neutralized.map(p => `"${p}"`).join(', ')}`);
  }
  return postChat({
    apiKey, model, temperature: 0.7, maxTokens: 700, fetchImpl, sleepImpl, retries,
    fallbackModel: VISION_MODEL,
    messages: buildVisionMessages({ prompt: text.text, images }),
  });
}

// The custom-prompt path: a TEXT call, no images, so nothing is billed at the provider's
// flat 2048-tokens-per-image and the account's separate text budget is the one being spent.
// It is not a lesser version of captionFromFrames that skipped a step - it is the mode an
// owner picks when they would rather the caption come from their own instructions than from
// three frames, and it is the only mode that fits an account whose vision budget is small.
// The reply has no `seen` field, because there was nothing to observe.
async function captionFromPrompt({ apiKey, model = TEXT_MODEL, prompt, fetchImpl = fetch, sleepImpl = sleep, retries = 2 } = {}) {
  if (!apiKey) return { parsed: null, error: 'no-api-key', modelNote: 'Add your Groq API key in Settings.', budget: null };
  const text = neutralizeHashtagDemand(String(prompt || ''));
  if (!text.text.trim()) return { parsed: null, error: 'no-prompt: the custom prompt is empty', modelNote: '', budget: null };
  if (text.neutralized.length) {
    console.warn(`[AI] capped a hashtag count in the custom prompt to ${MIN_TAGS} to ${MAX_TAGS}: ${text.neutralized.map(p => `"${p}"`).join(', ')}`);
  }
  return postChat({
    apiKey, model, temperature: 0.8, maxTokens: 1200, fetchImpl, sleepImpl, retries,
    fallbackModel: TEXT_MODEL,
    messages: [{ role: 'user', content: text.text }],
  });
}

// neutralizeHashtagDemand is NOT exported from here - it lives with the bounds it enforces,
// in captionGrounding. Callers import it from there so the cap and the gate that measures its
// result cannot drift apart.
module.exports = {
  generateCaption, formatCaption, buildPrompt,
  VISION_MODEL, TEXT_MODEL, RETIRED_DEFAULT_MODEL, MAX_IMAGES,
  buildVisionMessages, captionFromFrames, captionFromPrompt, listModels, resolveApiKey,
};
