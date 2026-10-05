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

// Worst case that can still succeed, worked out against this machine's binaries and the retry
// arithmetic in aicaption.cjs. It is NOT one retry chain:
//
//   decoder      15 s probe + 3 x 30 s decode attempts                    = 105 s
//   vision chain 3 x 75 s request timeouts + 2 x 30 s capped retry waits  = 285 s
//
// and aicaption.cjs:300 sets `attempt = -1` when the page's SAVED model answers that it is
// decommissioned, restarting that whole chain on the fallback model - so a page whose saved vision
// model has been retired can legitimately spend 105 + 285 + 285 = 675 s before it returns a caption
// (the plan measured 660 s on the same path with the fallback firing). The budget therefore sits
// just above 675: a deadline under that hands `caption-timeout` to clips that were going to answer,
// which is the failure this number exists to avoid. It exists to end a HANG, not to make a slow
// clip fast, and the batch budget below is what keeps a folder import honest.
const CAPTION_CLIP_BUDGET_MS = 720_000;
// 25 clips at the measured 2-6 s is about two minutes; 25 clips at the worst case above is over
// three hours, which is what today's unbounded loop can do to a folder import. The batch budget
// is the difference: after it, the remaining rows get a named reason instead of a queue that
// never finishes. It is deliberately below 25 clip budgets, and it is why one clip's worst case is
// not the import's worst case.
const CAPTION_BATCH_BUDGET_MS = 1_800_000;
// Kept from the loops this replaces: three clips in a row is how a page used to find itself
// rate-limited mid-import.
const CAPTION_ROW_GAP_MS = 1500;
// `detail` is what the queue shows in place of a caption (Task 6), so it is bounded and scrubbed.
const DETAIL_LIMIT = 400;
const FRAMES_SUBDIR = 'frames';

// Two answers aicaption.cjs produces BEFORE it builds a request: the images it was handed were not
// usable, or there were more of them than the API accepts. Neither one is a provider outage - no
// transport was reached, nothing was billed, nothing was refused by anyone but this app - and the
// integration suite already excludes `provider-error` on exactly that reasoning
// (test-integration/captions.test.cjs). `no-frames` is the honest bucket: it says the clip got as
// far as needing frames and the frames were wrong, which is what a caller can act on. Matched on the
// PREFIX only: a real Groq 400 whose text happens to contain "too many images" stays an outage.
const CALLER_FAULT_PREFIXES = ['images-not-usable', 'too many images'];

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
    // RULING-15 again, the other half: the instruction the model is obeying and the floor the
    // caption is judged by are now decided by the SAME boolean. Commanding "exactly 3 to 5
    // hashtags" on a page whose owner refused them spent the owner's tokens on a line the gate
    // then discarded, and left the model choosing between two authoritative sentences.
    tagsRequired,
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
  // `modelNote` is the one string here that aicaption writes in its own voice ("X was
  // decommissioned, so Y answered") and the route hands it straight to the client. Today that voice
  // never contains a key, but the note is built from the model NAME the owner typed into a settings
  // box - and an owner who pastes a key where a model name goes has only ever been told by this
  // app's own comment that the queue is not the place to find that out. Same scrub, same cap.
  out.modelNote = scrubSecret(res.modelNote ?? '');
  if (!res.parsed) {
    const err = String(res.error ?? '');
    // Named here, so the row keeps the distinction between "the owner has no key" and "the
    // provider is down": both arrive as a transport error and only the prefix says which.
    // Anything else from the transport is an outage as far as this row cares - except the two
    // answers above, which are this app's own mistake and are not allowed to borrow the outage
    // bucket just because they arrive on the same field.
    out.reason = err.startsWith('no-api-key') ? 'no-api-key'
      : (err.startsWith('no-frames') || CALLER_FAULT_PREFIXES.some((p) => err.startsWith(p)))
        ? 'no-frames' : 'provider-error';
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

// ---------------------------------------------------------------- the row write (RULING-17)
//
// The five grounding columns go out in ONE statement, and they live here rather than in server.cjs
// so that a stub pool - the repo's own convention for SQL assertions - can prove what a row ends up
// carrying. server.cjs has no module.exports and starts listening when required, so until now the
// GROUNDED SUCCESS shape (caption_source='vision', caption_grounded=true, a non-empty `seen`) was
// asserted only in-process, and test-integration/schema.test.cjs inserted those values by hand:
// dropping them from the UPDATE kept the suite green. That is what this section closes.
//
// Nothing in here can stop a post. A caption is written or it is not, and the reel goes either way;
// that is the ruling the design doc records, and it is why the routes answer 200 with a reason
// instead of 5xx when the model refuses to describe the clip. A database error is swallowed into a
// `warn` and a rowCount of zero, never thrown into someone's folder sync.
const CAPTION_OUTCOME_SQL = `update queue set caption = $2, seen = $3, caption_source = $4, caption_grounded = $5, caption_reason = $6
   where id = $1 and user_id = $7 and status in ('queued','failed')`;

// The queue column's own limit, kept here so the writer and the route cannot disagree about how
// much of a caption a row may hold.
const STORED_CAPTION_LIMIT = 2200;

// The owner typed it, so it is trusted without a gate and without a provider: whoever watched the
// clip outranks three frames of it. An empty string is the owner CLEARING the box, which is a
// different fact from a refusal and gets a different row - no caption, no claim about who wrote it.
function ownerCaptionResult(text) {
  const t = String(text ?? '').trim().slice(0, STORED_CAPTION_LIMIT);
  return {
    ok: t.length > 0, owner: true, caption: t, reason: '', detail: '',
    seen: '', modelNote: '', modelUsed: '',
  };
}

// The row's five columns, derived from one result. Precedence, which Task 6 has to render and
// Task 8 has to audit:
//
//   caption + caption_source + caption_grounded describe the TEXT THAT IS DISPLAYED.
//   caption_reason describes the LAST ATTEMPT, and is only meaningful when `caption` is empty.
//
// A failed attempt therefore never deletes an owner's sentence and never re-labels it as
// machine-made - it just says, alongside it, that this attempt was refused. That combination
// (non-empty caption + non-empty reason) is expected and is not a contradiction; the queue must not
// read a non-empty `caption` as "this attempt worked".
function captionOutcome(row = {}, r = {}) {
  const ok = r.ok === true;
  if (r.owner === true) {
    return {
      caption: String(r.caption || '').slice(0, STORED_CAPTION_LIMIT),
      seen: String((row && row.seen) || ''),
      source: ok ? 'owner' : '',
      grounded: ok,
      reason: '',
    };
  }
  return {
    caption: String(ok ? (r.caption || '') : ((row && row.caption) || '')).slice(0, STORED_CAPTION_LIMIT),
    // The observation is kept even on a refusal (that is what the owner reads to explain the clip
    // themselves), and a refusal that saw nothing keeps whatever an earlier pass saw.
    seen: String(r.seen || (row && row.seen) || ''),
    // 'vision' is only ever reachable from here on `ok`, and `ok` is only ever set by the gate in
    // composeWork - so the gate stays the only writer of a non-empty AI caption, structurally.
    source: ok ? 'vision' : String((row && row.caption_source) || ''),
    grounded: ok ? true : (row && row.caption_grounded) === true,
    // A reason outside the known set is a bug upstream, and 'not-grounded' is the honest
    // translation of "we cannot vouch for this": the queue never renders a word it has no
    // sentence for.
    reason: ok ? '' : (GROUND_REASONS.has(r.reason) ? r.reason : 'not-grounded'),
  };
}

// `client` is anything with a `query(sql, params)` - the pg pool in production, a stub in a test.
// Returns the outcome it wrote plus `rowCount`, because a route that answers "saved" for a row that
// left the queue mid-compose would be making the same promise this feature exists to stop.
// `pageId` is optional and adds `and page_id = $8`: the door the owner types into has always been
// page-scoped in the WRITE, and moving it onto this statement must not quietly widen it to "any row
// of mine".
async function writeCaptionOutcome(client, row, r, { userId = '', pageId = '', warn = null } = {}) {
  const o = captionOutcome(row, r);
  const say = (msg, detail) => {
    if (typeof warn !== 'function') return;
    try { warn(msg, detail); } catch { /* a broken logger must not cost a caption its post */ }
  };
  const scoped = pageId ? `${CAPTION_OUTCOME_SQL} and page_id = $8` : CAPTION_OUTCOME_SQL;
  const params = [row && row.id, o.caption, o.seen, o.source, o.grounded, o.reason, userId];
  if (pageId) params.push(pageId);
  let rowCount = 0;
  let writeError = '';
  try {
    const res = await client.query(scoped, params);
    rowCount = Number((res && res.rowCount) || 0);
  } catch (e) {
    // A row deleted mid-import, or a database that is down, is not a reason to throw in the middle
    // of someone's folder sync. The caption is missing; the reel still posts.
    writeError = scrubSecret(errorText(e) || (e && e.message) || e);
    say('caption write failed', { row: row && row.id, error: writeError });
    // `writeError` is why a route can still answer honestly about a statement this swallowed: no
    // row was matched because no statement ran, which is not the same fact as "the reel left the
    // queue". A caller that shows a saved- confirmation without checking it would be lying.
    return { ...o, rowCount: 0, writeError };
  }
  if (!rowCount) {
    // The honest half of a 200 answer: the compose succeeded, and the row it was for is gone
    // (deleted, or posted between the read and this write). Warn, and let the caller decide whether
    // its answer should still say `ok`.
    say('caption outcome matched no row: the reel left the queue while its caption was being composed',
      { row: row && row.id, source: o.source, reason: o.reason });
  }
  return { ...o, rowCount, writeError };
}

// ---------------------------------------------------------------- the batch loop
//
// The sequential, deadline-bounded loop both batch triggers share (folder import and
// "AI captions for all"). It owns the wall clock and the report, and nothing else: it never
// touches a database or a provider, so the budget rule is written once and tested hermetically.
//
//   composeOne(row, { clipBudgetMs })  - compose AND persist this clip's caption, return the result
//   refuseOne(row, result)            - persist the budget's answer for a clip never started
//
// A row the budget cannot fit is never dropped in silence: refuseOne is what puts `caption-timeout`
// on it, because "why has this one no caption" is a question the owner can only read off the row.
// In the normal case exactly one of the two seams runs per row. A row whose compose THREW is the
// one exception, and it is deliberate: the throw means the caller's own write may never have run,
// so the loop stamps it once with the refusal bucket rather than leaving an unstamped row behind.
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
    // A row-level throw does not end the run. Both seams are the CALLER's code: composeOne reads
    // this page's settings and page name out of the database before it composes anything, and
    // refuseOne writes the row - so either can reject on a database that blinked, on a settings row
    // that failed to parse, or on a dependency that broke its contract. Unguarded, one such throw
    // aborted the loop: the rows after it were never composed and never stamped, and the per-row
    // outcome list the batch route is specified to return was lost (the route answered 400 for a
    // folder whose clips were fine). The loops this task replaced had a try/catch inside the per-row
    // body; this is that catch, in the one place both batch triggers share.
    try {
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
    } catch (e) {
      if (!result) {
        // composeOne never answered for this clip. "We cannot vouch for this caption" is this
        // module's own bucket and a reason Task 6 has a sentence for, so the row gets stamped with
        // it rather than keeping last week's silence - and the batch goes on to the next clip.
        result = {
          ...blank(), reason: 'not-grounded',
          detail: scrubSecret(`the caption step threw: ${errorText(e)}`),
        };
        try { await refuseOne(row, result); }
        catch { /* the stamp itself failed; the row is still in `failed` below, which is what the
                   owner and Task 8's audit read. A second failure must not abort the run twice. */ }
      }
      // A refusal whose refuseOne threw already has its reason in `result` (and its count in
      // `refused`); nothing is re-stamped, because re-stamping a write that just failed would only
      // cost the run another row's budget.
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
  captionFramesDir, FRAMES_SUBDIR, scrubSecret,
  captionOutcome, ownerCaptionResult, writeCaptionOutcome, CAPTION_OUTCOME_SQL,
  CAPTION_CLIP_BUDGET_MS, CAPTION_BATCH_BUDGET_MS, CAPTION_ROW_GAP_MS, DETAIL_LIMIT,
};
