// One code path for "write a caption for this row", whether it was asked for one clip, a
// whole folder, or an import that wants captions immediately. Three triggers, one behaviour -
// and a caller can swap in { frames, model } to test every outcome without ffmpeg, an API key
// or a network.
//
// Two rules this module exists to enforce, and every branch below is written around them:
//
//   1. A caption that the frames do not support is never written. `ok: false` therefore always
//      carries `caption: ''` - the caller cannot accidentally post what this refused. The
//      observation (`seen`) IS kept even on a refusal, because "here is what the app thought it
//      saw" is the sentence an owner needs in order to type the real one.
//   2. A missing caption never blocks a post. Nothing here returns anything a caller could
//      treat as "do not publish": every failure is a resolved object with a named reason. This
//      function therefore never rejects, whatever its deps do - including when a dep breaks the
//      contract it was given. It is also bounded in time, so a wedged provider or a hung ffmpeg
//      cannot hold an import open (RULING-16).
const path = require('path');
const grounding = require('./captionGrounding.cjs');
const { VISION_MODEL } = require('./aicaption.cjs');

// The eight reasons a row can carry. Seven are the plan's; `caption-timeout` is the one
// RULING-16 needed, because a deadline is neither a provider outage nor an ungrounded caption,
// and "the caption budget for this run ran out" must be readable on the row.
const GROUND_REASONS = new Set([
  'no-ffmpeg', 'missing-file', 'unreadable-video', 'no-frames',
  'no-api-key', 'provider-error', 'not-grounded', 'caption-timeout',
]);

// Worst case that can still succeed, measured against this machine's binaries and the retry
// arithmetic in aicaption.cjs: the decoder can spend 15 s probing + 3 x 30 s decoding, and the
// vision call 3 attempts x 75 s with two 30 s waits between them - 390 s together. A deadline
// under that would cancel captions that were about to arrive, so the clip budget sits just
// above it: it exists to end a HANG, not to make a slow clip fast.
const CAPTION_CLIP_BUDGET_MS = 420_000;
// 25 clips at the measured 2-6 s is about two minutes; 25 clips at the worst case above is over
// two hours, which is what today's unbounded loop can do to a folder import. The batch budget
// is the difference: after it, the remaining rows get a named reason instead of a queue that
// never finishes. It is deliberately below 25 clip budgets.
const CAPTION_BATCH_BUDGET_MS = 1_800_000;
// Kept from the loops this replaces: three clips in a row is how a page used to find itself
// rate-limited mid-import.
const CAPTION_ROW_GAP_MS = 1500;
// `detail` is what the queue shows in place of a caption (Task 6), so it is bounded and scrubbed.
const DETAIL_LIMIT = 400;
const FRAMES_SUBDIR = 'frames';

// RULING-16, second half: frames go in their own folder under the data dir. Nothing prunes them
// and the data-dir root is where the hash cache and the app's own files live, so writing JPEGs
// there means an unbounded pile that nobody can point at and delete.
function captionFramesDir(env = process.env, base = __dirname) {
  return path.join(String(env.FBPOSTER_DATA_DIR || base), FRAMES_SUBDIR);
}

// Anything that can reach the queue UI goes through here. Groq does not echo a key in an error,
// but a proxy page might, an owner may have pasted one into their own instructions, and a
// `detail` string that shows up in the queue is not the place to find out.
function scrubSecret(text) {
  return String(text ?? '')
    .replace(/gsk_[A-Za-z0-9_\-]{6,}/gi, '[api key]')
    .replace(/\bsk-[A-Za-z0-9_\-]{8,}/g, '[api key]')
    .replace(/(authorization\s*:?\s*bearer\s+)[^\s,;]+/gi, '$1[api key]')
    .slice(0, DETAIL_LIMIT);
}

// Never `String(err)`: an error object with a null prototype has no toString, and throwing while
// describing a failure would break the promise this module resolves-always.
function errorText(err) {
  if (typeof err === 'string') return err;
  if (!err || typeof err !== 'object') return '';
  return String(err.stderr ?? err.message ?? '');
}

const blank = () => ({ ok: false, reason: '', detail: '', caption: '', seen: '', modelNote: '', modelUsed: '' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// The production seams. Both are required lazily so that importing this module - which the test
// suite does for every outcome below - never loads a child_process runner or a transport.
const DEFAULT_DEPS = {
  async frames({ row, dir }) {
    const F = require('./frameExtract.cjs');
    const bins = F.locateBinaries({ env: process.env });
    // `reason` rides along with the spread: extractFrames turns "looked in these folders" into
    // the note the owner reads when only one of the two binaries is missing.
    return F.extractFrames({
      ...bins,
      filePath: (row && row.file_path) || '',
      dir,
      key: (row && (row.file_hash || row.id)) || 'x',
    });
  },
  model(args) {
    return require('./aicaption.cjs').captionFromFrames(args);
  },
};

// Everything that can succeed or fail on its own terms. Total by construction: each seam is
// wrapped, so the only thing that can reject out of here is the deadline in the caller.
async function composeWork(row, settings, deps, opts) {
  const out = blank();
  const s = settings || {};
  const r = row || {};
  const frames = deps.frames;
  const model = deps.model;

  if (!s.ai_api_key) {
    out.reason = 'no-api-key';
    out.detail = 'Add your Groq API key in Settings.';
    return out;
  }
  if (typeof frames !== 'function' || typeof model !== 'function') {
    out.reason = 'provider-error';
    out.detail = 'caption deps must provide frames() and model()';
    return out;
  }

  let fr;
  try {
    fr = await frames({ row: r, dir: opts.framesDir || captionFramesDir(), settings: s });
  } catch (e) {
    out.reason = 'no-frames';
    out.detail = scrubSecret(`the frame decoder threw: ${errorText(e)}`);
    return out;
  }
  fr = fr || {};
  // `ok` without at least one frame is not a success a model can be sent: an empty image list
  // would reach Groq as a request about a video it cannot see.
  if (!fr.ok || !Array.isArray(fr.files) || !fr.files.length) {
    out.reason = GROUND_REASONS.has(fr.reason) ? fr.reason : 'no-frames';
    out.detail = scrubSecret(fr.note || '');
    return out;
  }

  // RULING-15: the owner's own words decide whether a tag line is required. They are read here,
  // on the raw text, before anything has rewritten a count in it - neutralizeHashtagDemand caps
  // "0 hashtags" to "3 to 5 hashtags" on the way out, and the owner still meant none.
  const ownerNote = String(r.meta_context ?? '');
  const customPrompt = String(s.ai_prompt ?? '');
  const tagsRequired = !grounding.ownerAskedForNoTags(`${ownerNote}\n${customPrompt}`);

  const prompt = grounding.buildVisionPrompt({
    pageName: s.pageName || '',
    ownerNote: ownerNote.trim(),
    customPrompt: customPrompt.trim(),
    frameCount: fr.files.length,
  });

  let res;
  try {
    res = await model({
      apiKey: s.ai_api_key,
      model: s.ai_vision_model || VISION_MODEL,
      images: fr.files.map(f => (f && f.dataUrl) || ''),
      promptText: prompt,
      prompt,
    });
  } catch (e) {
    out.reason = 'provider-error';
    out.detail = scrubSecret(`the provider call threw: ${errorText(e)}`);
    return out;
  }
  res = res || {};
  out.modelNote = String(res.modelNote ?? '');
  if (!res.parsed) {
    const err = String(res.error ?? '');
    // Named here, so the row keeps the distinction between "the owner has no key" and "the
    // provider is down": both arrive as a transport error and only the prefix says which.
    // Anything else from the transport is an outage as far as this row cares.
    out.reason = err.startsWith('no-api-key') ? 'no-api-key'
      : err.startsWith('no-frames') ? 'no-frames' : 'provider-error';
    out.detail = scrubSecret(err.replace(/^provider-error:\s*/, ''));
    return out;
  }

  let norm;
  try { norm = grounding.normaliseParsed(res.parsed); }
  catch (e) { out.reason = 'not-grounded'; out.detail = scrubSecret(errorText(e)); return out; }
  out.seen = norm.seen;

  // Tags the owner refused are dropped before the gate, so the gate judges the caption that is
  // actually going out: an invented tag nobody is about to post cannot be the reason a real
  // caption is thrown away, and a page that asked for none is not in breach of a floor it
  // switched off.
  const tags = tagsRequired ? norm.tags : [];
  const check = grounding.checkGrounding({
    seen: norm.seen, caption: norm.caption, tags, ownerNote: ownerNote.trim(), tagsRequired,
  });
  if (!check.ok) {
    out.reason = 'not-grounded';
    out.detail = scrubSecret(check.reasons.join('; '));
    return out;
  }

  out.caption = grounding.assembleCaption({ caption: norm.caption, tags });
  out.ok = true;
  out.reason = '';
  out.modelUsed = String(res.modelUsed ?? '');
  return out;
}

const DEADLINE = Symbol.for('fbposter.caption.deadline');

// The one public shape: `composeCaptionForRow(row, settings, deps) -> { ok, reason, detail,
// caption, seen, modelNote }`, resolved for every input, with the per-clip deadline of
// RULING-16 wrapped around it.
async function composeCaptionForRow(row, settings, deps = DEFAULT_DEPS, opts = {}) {
  const raw = Number((opts || {}).clipBudgetMs);
  const budgetMs = Number.isFinite(raw) && raw > 0 ? raw : CAPTION_CLIP_BUDGET_MS;
  const work = composeWork(row, settings, deps || {}, opts || {});
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('caption deadline'), { [DEADLINE]: true })), budgetMs);
    // A caption the owner is waiting on must not hold the process open on its own, and a batch
    // that has already moved on must not do so either.
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    // `work` keeps running after a loss - ffmpeg has its own per-call timeouts and the provider
    // has its own abort signal - but the ROW is answered at the deadline, which is what the
    // ruling asks for. Racing does not orphan a rejection: race attaches handlers to both.
    return await Promise.race([work, deadline]);
  } catch (e) {
    const out = blank();
    if (e && typeof e === 'object' && e[DEADLINE]) {
      out.reason = 'caption-timeout';
      out.detail = scrubSecret(`no caption inside the ${Math.round(budgetMs / 1000)}s budget for this clip`);
    } else {
      // composeWork is total, so reaching here means a bug in this file rather than a bad clip.
      // "We cannot vouch for this caption" is the honest reason, and the reel still posts.
      out.reason = 'not-grounded';
      out.detail = scrubSecret(`the caption step failed: ${errorText(e)}`);
    }
    return out;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The sequential, deadline-bounded loop both batch triggers share (folder import and
// "AI captions for all"). It owns the wall clock and the report, and nothing else: it never
// touches a database or a provider, so the budget rule is written once and tested hermetically.
//
//   composeOne(row, { clipBudgetMs })  - compose AND persist this clip's caption, return the result
//   refuseOne(row, result)            - persist the budget's answer for a clip never started
//
// Exactly one of them runs per row, and both are the caller's own write, so a row is written
// once whatever happens. A row the budget cannot fit is never dropped in silence: refuseOne is
// what puts `caption-timeout` on it, because "why has this one no caption" is a question the
// owner can only read off the row.
//
//   report = { done, grounded, refused, failed: [{ id, reason }], ms }
async function runCaptionBatch(rows, {
  composeOne, refuseOne,
  budgetMs = CAPTION_BATCH_BUDGET_MS,
  clipBudgetMs = CAPTION_CLIP_BUDGET_MS,
  gapMs = CAPTION_ROW_GAP_MS,
  sleepImpl = sleep,
  now = () => Date.now(),
} = {}) {
  const report = { done: 0, grounded: 0, refused: 0, failed: [], ms: 0 };
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return report;
  if (typeof composeOne !== 'function' || typeof refuseOne !== 'function') {
    throw new TypeError('runCaptionBatch needs composeOne() and refuseOne()');
  }
  const started = now();
  let first = true;
  for (const row of list) {
    // Sequential on purpose: 25 parallel vision calls on one account is a rate-limit wall, and
    // the wait between rows is what the loops this replaces already had.
    if (!first && gapMs > 0) await sleepImpl(gapMs);
    first = false;
    const remaining = budgetMs - (now() - started);
    let result;
    if (remaining <= 0) {
      result = {
        ok: false, reason: 'caption-timeout', caption: '', seen: '', modelNote: '', modelUsed: '',
        detail: scrubSecret(`skipped: the ${Math.round(budgetMs / 1000)}s caption budget for this run was used up before this clip`),
      };
      report.refused++;
      await refuseOne(row, result);
    } else {
      // Never more clip time than the run has left: one wedged clip cannot overrun the import.
      result = await composeOne(row, { clipBudgetMs: Math.min(clipBudgetMs, remaining) });
    }
    const r = result || blank();
    report.done++;
    if (r.ok) report.grounded++;
    else report.failed.push({ id: row && row.id, reason: r.reason || 'not-grounded' });
  }
  report.ms = now() - started;
  return report;
}

module.exports = {
  composeCaptionForRow, runCaptionBatch, DEFAULT_DEPS, GROUND_REASONS,
  captionFramesDir, FRAMES_SUBDIR,
  CAPTION_CLIP_BUDGET_MS, CAPTION_BATCH_BUDGET_MS, CAPTION_ROW_GAP_MS, DETAIL_LIMIT,
};
