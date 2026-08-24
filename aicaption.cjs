const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const FALLBACK_MODEL = 'openai/gpt-oss-120b';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function buildPrompt(context, fileName, customPrompt) {
  const custom = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  return [
    'You are an expert social media copywriter who writes long, viral, high-engagement Facebook Reels captions.',
    `Video file: ${fileName}`,
    context
      ? `This is the AI-video generation prompt / context for the video: ${context}`
      : 'No context was provided. Infer a plausible, specific topic from the file name and write a rich caption around it.',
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
    'Default hashtags: produce 20 to 25 relevant hashtags (keywords) for maximum reach:',
    '- 4-5 broad VIRAL/trending hashtags (high reach).',
    '- 4-5 specific NICHE hashtags (targeted audience).',
    '- The rest should be medium-sized hashtags directly related to the video topic and its keywords.',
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

function extractJson(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('AI returned no JSON');
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function callGroq(apiKey, model, prompt) {
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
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
    const ra = Number(res.headers.get('retry-after'));
    if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = ra * 1000;
    throw err;
  }
  const content = body?.choices?.[0]?.message?.content;
  if (!content) throw new Error('AI returned empty response');
  return extractJson(content);
}

async function callGroqWithRetry(apiKey, model, prompt, { retries = 3 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await callGroq(apiKey, model, prompt);
    } catch (e) {
      const rateLimited = e.status === 429 || e.status === 503;
      if (!rateLimited || attempt >= retries) throw e;
      const backoff = e.retryAfterMs || (1000 * Math.pow(2, attempt));
      await sleep(backoff);
      attempt++;
    }
  }
}

async function generateCaption({ apiKey, model, context, fileName, customPrompt }) {
  if (!apiKey) throw new Error('AI API key not set — add your Groq API key in Settings');
  const prompt = buildPrompt(context, fileName, customPrompt);
  try {
    return await callGroqWithRetry(apiKey, model, prompt);
  } catch (e) {
    if (model !== FALLBACK_MODEL && (e.status === 404 || /model|decommission|not found/i.test(e.message))) {
      return await callGroqWithRetry(apiKey, FALLBACK_MODEL, prompt);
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

function formatCaption(parsed) {
  const caption = stripEmojis(String(parsed.caption || '').trim());
  const tags = Array.isArray(parsed.tags) ? parsed.tags.map(t => stripEmojis(String(t).trim())).filter(Boolean) : [];
  const tagLine = tags.map(t => (t.startsWith('#') ? t : `#${t}`)).join(' ');
  return tagLine ? `${caption}\n\n${tagLine}`.trim() : caption;
}

module.exports = { generateCaption, formatCaption, buildPrompt };
