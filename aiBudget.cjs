// What the AI provider's own rate-limit answer means, in one place.
//
// This module exists because a caption that could not be written used to be stamped
// "gave up after retries" - a sentence that hides the one fact the owner can act on.
// Groq answers a 429 with two different ceilings and they need opposite reactions:
//
//   tokens per MINUTE  - the budget comes back in seconds. Worth waiting for.
//   tokens per DAY     - the budget comes back in hours. Waiting is how a folder import
//                        burns its whole batch budget on calls that were never going to
//                        answer, and how the owner is told "try again shortly" for a
//                        ceiling that lifts tomorrow morning.
//
// The distinction is only available from the provider: the per-minute numbers ride in
// `x-ratelimit-*` headers on EVERY answer, while the daily total appears only inside the
// 429's own message text. So both are read here, defensively - a provider that rewords
// its message must cost this app the daily detail, not the caption.
//
// Pure by construction: no database, no network, no clock of its own beyond the `now`
// every function accepts. The recorder at the bottom is the only part that touches
// storage, and it takes the query function rather than reaching for a pool.

// Groq's durations are Go-format strings: "1.162s", "27m21.6s", "1h2m3s", "1ms", "663".
// A bare number is seconds, which is what the `retry-after` header uses. Unparseable
// input is null, never 0: 0 means "the wait is over", and guessing that from a string we
// did not understand would send the next request straight back into the same 429.
const DURATION_PART = /(\d+(?:\.\d+)?)(h|m(?!s)|s|ms|us|µs)/g;

function parseDurationMs(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  let total = 0;
  let matched = false;
  DURATION_PART.lastIndex = 0;
  for (const m of s.matchAll(DURATION_PART)) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2];
    if (unit === 'h') total += n * 3600_000;
    else if (unit === 'm') total += n * 60_000;
    else if (unit === 's') total += n * 1000;
    else if (unit === 'ms') total += n;
    else total += n / 1000;                       // us / µs
  }
  return matched ? Math.round(total) : null;
}

function headerRaw(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v == null || v === '' ? null : String(v);
  }
  const v = headers[name];
  return v == null || v === '' ? null : String(v);
}

function headerInt(headers, name) {
  const raw = headerRaw(headers, name);
  // Not Number(raw): Number(null) is 0, and "no header" turning into "zero tokens left"
  // would have the pacer wait out a ceiling that was never reported.
  if (raw == null || !/^-?\d+(?:\.\d+)?$/.test(raw.trim())) return null;
  return Math.round(Number(raw));
}

// The daily ceiling lives only in the message: "... on tokens per day (TPD): Limit
// 200000, Used 199287, Requested 2247. Please try again in 11m2.688s."
// Every group is optional and the whole shape is optional, so a reworded message yields
// a `null` daily block instead of a wrong number.
const DAILY_RE = /tokens per day \(TPD\):\s*Limit\s*(\d+)\s*,\s*Used\s*(\d+)\s*,\s*Requested\s*(\d+)/i;
const MINUTE_RE = /tokens per minute \(TPM\):\s*Limit\s*(\d+)\s*,\s*Used\s*(\d+)\s*,\s*Requested\s*(\d+)/i;
const REQUEST_RE = /requests per minute \(RPM\):\s*Limit\s*(\d+)\s*,\s*Used\s*(\d+)/i;
const TRY_AGAIN_RE = /try again in\s+([0-9hmsuµ.]+)/i;
const MODEL_RE = /for model [`']?([\w.\-/:@+]+)[`']?/i;

// One provider answer, reduced to what a caller can act on. `kind` is the decision the
// batch loop makes: 'per-day' stops the run, 'per-minute' waits, 'none' carries on.
function readProviderLimit({ status = 0, headers = null, message = '', now = Date.now() } = {}) {
  const text = String(message || '');
  const out = {
    kind: 'none',
    httpStatus: Number(status) || 0,
    message: text.slice(0, 300),
    model: (text.match(MODEL_RE) || [])[1] || '',
    retryAfterMs: null,
    perMinute: null,
    perDay: null,
    readAt: now,
  };
  const retryHeader = parseDurationMs(headerRaw(headers, 'retry-after'));
  const tryAgain = parseDurationMs((text.match(TRY_AGAIN_RE) || [])[1]);
  out.retryAfterMs = retryHeader ?? tryAgain;

  // Headers describe the per-minute ceilings and are present on successes too, which is
  // what lets the batch pace itself BEFORE it is refused rather than after.
  const tpLimit = headerInt(headers, 'x-ratelimit-limit-tokens');
  const tpRemaining = headerInt(headers, 'x-ratelimit-remaining-tokens');
  const tpReset = parseDurationMs(headerRaw(headers, 'x-ratelimit-reset-tokens'));
  if (tpLimit != null || tpRemaining != null) {
    out.perMinute = {
      limit: tpLimit, remaining: tpRemaining, resetMs: tpReset,
      resetsAt: tpReset != null ? now + tpReset : null,
    };
  }
  const rqLimit = headerInt(headers, 'x-ratelimit-limit-requests');
  const rqRemaining = headerInt(headers, 'x-ratelimit-remaining-requests');
  if (rqLimit != null || rqRemaining != null) out.requests = { limit: rqLimit, remaining: rqRemaining };

  const daily = text.match(DAILY_RE);
  const minute = text.match(MINUTE_RE);
  const requests = text.match(REQUEST_RE);
  if (daily) {
    out.kind = 'per-day';
    out.perDay = {
      limit: Number(daily[1]), used: Number(daily[2]), requested: Number(daily[3]),
      resetMs: tryAgain ?? out.retryAfterMs,
      resetsAt: (tryAgain ?? out.retryAfterMs) != null ? now + (tryAgain ?? out.retryAfterMs) : null,
    };
  } else if (minute) {
    out.kind = 'per-minute';
    out.perMinute = {
      ...(out.perMinute || {}),
      limit: Number(minute[1]), used: Number(minute[2]), requested: Number(minute[3]),
      remaining: out.perMinute?.remaining ?? Math.max(0, Number(minute[1]) - Number(minute[2])),
      resetMs: tryAgain ?? out.retryAfterMs,
      resetsAt: (tryAgain ?? out.retryAfterMs) != null ? now + (tryAgain ?? out.retryAfterMs) : null,
    };
  } else if (requests) {
    out.kind = 'per-minute';
    out.requests = { limit: Number(requests[1]), used: Number(requests[2]) };
  } else if (out.httpStatus === 429 || out.httpStatus === 503) {
    // A 429 whose wording we did not recognise is still a "come back later", and treating
    // it as a day-long wall would stop a batch that a one-minute wait would have saved.
    out.kind = 'per-minute';
  }
  return out;
}

// Groq bills a flat 2048 tokens per image regardless of its pixel size (console.groq.com/docs/vision),
// which is why sending three frames instead of one is a budget decision and not a quality
// one. The text part is estimated at four characters per token - an estimate is enough,
// because the only thing it decides is whether the next call fits inside this minute.
const TOKENS_PER_IMAGE = 2048;
const CHARS_PER_TOKEN = 4;

function estimateTokens({ images = 0, prompt = '', maxTokens = 700 } = {}) {
  const text = Math.ceil(String(prompt || '').length / CHARS_PER_TOKEN);
  // No images means no image cost: the custom-prompt path is a text call, and billing it
  // a frame would make the batch wait out a ceiling it was never going to hit.
  const imageCount = Math.max(0, Number(images) || 0);
  return Math.max(1, imageCount * TOKENS_PER_IMAGE + text + (Number(maxTokens) || 0));
}

// How long to wait before the next call can fit inside the per-minute ceiling. Always the
// same shape, because a caller that has to type-check the answer will eventually not.
// `capped` matters: a provider that advertises an hour is not waited out inside a batch
// loop, and the caller turns that into an honest row instead of a hung import.
function paceWaitMs(snapshot, costTokens, { capMs = 90_000, now = Date.now() } = {}) {
  const go = { ms: 0, capped: false };
  if (!snapshot || snapshot.kind === 'per-day') return go;
  const pm = snapshot.perMinute;
  if (!pm || pm.remaining == null || pm.remaining >= costTokens) return go;
  const fromReset = pm.resetsAt != null ? pm.resetsAt - now : null;
  const wait = fromReset != null && fromReset > 0 ? fromReset : (pm.resetMs ?? 0);
  if (wait <= 0) return go;
  return { ms: Math.min(wait, capMs), capped: wait > capMs };
}

// The sentence an owner reads. Never a raw provider string: it names an organization id
// and an upsell URL, and neither belongs in a queue row.
function describeBudget(snapshot) {
  if (!snapshot) return '';
  const at = (ms) => {
    if (ms == null) return '';
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  if (snapshot.kind === 'per-day' && snapshot.perDay) {
    const { limit, used } = snapshot.perDay;
    const when = at(snapshot.perDay.resetsAt);
    return `Today's AI word budget is used up (${used.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} tokens)`
      + (when ? ` — it resets at about ${when}` : '');
  }
  if (snapshot.kind === 'per-minute' && snapshot.perMinute) {
    const when = at(snapshot.perMinute.resetsAt);
    return `The AI service is asking this app to slow down for a minute`
      + (when ? ` (free again at about ${when})` : '');
  }
  return '';
}

// ---------------------------------------------------------------- the stored snapshot
//
// One row per model, replaced on every answer. This is state, not history: the UI asks
// "why did my captions fail" long after the log line scrolled away, and the answer has to
// survive a restart. Nothing here can throw into a caption - a budget board that is
// unavailable is a missing panel, not a lost post.
//
// The daily trio is COALESCEd rather than replaced, because the provider states its daily ceiling
// only inside a 429: a successful answer knows nothing about the day, and writing that ignorance
// over "198,409 of 200,000 used" blanked the one figure the owner was watching - at the exact
// moment they resumed posting, which is when it matters. `daily_seen_at` is stamped only when the
// numbers actually arrived, so a kept figure is never mistaken for a fresh one.
const BUDGET_SQL = `insert into ai_budget (model, kind, http_status, message, limit_tokens, remaining_tokens,
     daily_limit_tokens, daily_used_tokens, resets_at, seen_at, daily_seen_at)
   values ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), $10)
   on conflict (model) do update set
     kind = excluded.kind, http_status = excluded.http_status, message = excluded.message,
     limit_tokens = excluded.limit_tokens, remaining_tokens = excluded.remaining_tokens,
     daily_limit_tokens = coalesce(excluded.daily_limit_tokens, ai_budget.daily_limit_tokens),
     daily_used_tokens = coalesce(excluded.daily_used_tokens, ai_budget.daily_used_tokens),
     resets_at = coalesce(excluded.resets_at, ai_budget.resets_at),
     seen_at = now(),
     daily_seen_at = coalesce(excluded.daily_seen_at, ai_budget.daily_seen_at)`;

async function recordBudget(query, snapshot, model) {
  if (typeof query !== 'function' || !snapshot) return { recorded: false };
  const key = String(model || snapshot.model || '').trim();
  if (!key) return { recorded: false };
  const pm = snapshot.perMinute || null;
  const pd = snapshot.perDay || null;
  const resetsAt = pd?.resetsAt ?? pm?.resetsAt ?? null;
  const dailyKnown = pd?.limit != null || pd?.used != null;
  try {
    await query(BUDGET_SQL, [
      key.slice(0, 120),
      snapshot.kind,
      snapshot.httpStatus || null,
      String(snapshot.message || '').slice(0, 300),
      pm?.limit ?? null,
      pm?.remaining ?? null,
      pd?.limit ?? null,
      pd?.used ?? null,
      resetsAt != null ? new Date(resetsAt).toISOString() : null,
      // `null` here is the coalesce's other branch: keep the time the last real figure was read.
      dailyKnown ? new Date().toISOString() : null,
    ]);
    return { recorded: true };
  } catch {
    return { recorded: false };
  }
}

// The owner-facing read of the same table. One row per model, newest answer first, with the
// names the UI uses rather than the column names - so the Settings bar never has to know that
// `daily_limit_tokens` is the thing it is showing. A missing table (a database that has not run
// migration v13 yet) answers "nothing known" rather than throwing, because a budget bar that
// breaks the Settings screen is worse than a budget bar that is blank.
//
// `message` is deliberately NOT returned. The column keeps the provider's full text for the
// log, but that text opens with the account's organization id and ends with an upsell URL -
// and this is a response a browser renders. describeBudget() exists precisely so the owner
// gets "198,409 of 200,000, resets about 19:52" instead of a raw provider dump, and a route
// that forwarded the string would undo the one guarantee that made it safe to store.
async function readBudgets(query) {
  if (typeof query !== 'function') return [];
  let rows;
  try {
    ({ rows } = await query(`select model, kind, http_status, limit_tokens, remaining_tokens,
         daily_limit_tokens, daily_used_tokens, resets_at, seen_at, daily_seen_at
         from ai_budget order by seen_at desc nulls last limit 8`));
  } catch { return []; }
  return (rows || []).map(r => ({
    model: r.model,
    kind: r.kind,
    httpStatus: Number(r.http_status || 0),
    perMinuteLimit: r.limit_tokens === null ? null : Number(r.limit_tokens),
    perMinuteRemaining: r.remaining_tokens === null ? null : Number(r.remaining_tokens),
    dailyLimit: r.daily_limit_tokens === null ? null : Number(r.daily_limit_tokens),
    dailyUsed: r.daily_used_tokens === null ? null : Number(r.daily_used_tokens),
    resetsAt: r.resets_at ? new Date(r.resets_at).getTime() : null,
    seenAt: r.seen_at ? new Date(r.seen_at).getTime() : null,
    dailySeenAt: r.daily_seen_at ? new Date(r.daily_seen_at).getTime() : null,
  }));
}

module.exports = {
  TOKENS_PER_IMAGE, CHARS_PER_TOKEN,
  parseDurationMs, readProviderLimit, estimateTokens, paceWaitMs, describeBudget,
  recordBudget, readBudgets, BUDGET_SQL,
};
