const LIMIT = 30;
const BLOCK_AT = LIMIT - 1;
const HOURLY_LIMIT = 6;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const ANTI_BURST_MIN_MS = Math.max(1, Number(process.env.ANTI_BURST_MIN_MINUTES || 10)) * 60 * 1000;

function usageInWindow(postedAtList, now, windowMs = WINDOW_MS) {
  const cutoff = now - windowMs;
  return (postedAtList || []).filter(t => {
    const n = new Date(t).getTime();
    return Number.isFinite(n) && n >= cutoff;
  }).length;
}

async function getUsageInWindow(pool, user, windowMs, limit, blockAt, now = Date.now(), pageId = null) {
  const params = [user, new Date(now - windowMs).toISOString()];
  let where = `user_id = $1 AND status = 'posted' AND posted_at >= $2`;
  if (pageId != null) { params.push(pageId); where += ` AND page_id = $3`; }
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM queue WHERE ${where}`, params);
  const used = rows[0].n;
  return { used, limit, blockAt, remaining: Math.max(0, limit - used), windowMs };
}

function getUsage24h(pool, user, now, pageId = null) {
  return getUsageInWindow(pool, user, WINDOW_MS, LIMIT, BLOCK_AT, now, pageId);
}

function getUsage1h(pool, user, now, pageId = null) {
  return getUsageInWindow(pool, user, HOUR_MS, HOURLY_LIMIT, HOURLY_LIMIT, now, pageId);
}

async function getLastPostAt(pool, user, now = Date.now(), pageId = null) {
  const params = [user];
  let where = `user_id = $1 AND status = 'posted'`;
  if (pageId != null) { params.push(pageId); where += ` AND page_id = $2`; }
  const { rows } = await pool.query(`SELECT max(posted_at) AS last FROM queue WHERE ${where}`, params);
  return rows[0] && rows[0].last ? new Date(rows[0].last).getTime() : null;
}

function antiBurstWaitMs(lastPostAt, now = Date.now(), spacingMs = ANTI_BURST_MIN_MS) {
  if (!lastPostAt) return 0;
  const elapsed = now - lastPostAt;
  return elapsed >= spacingMs ? 0 : spacingMs - elapsed;
}

// Pure decision helper used by the scheduler. Returns whether a post may go out
// right now, and if not, why. Keeps all account-safety rules in one testable place.
// blockAt24h/blockAt1h are optional safety caps that sit one post BELOW the hard
// Facebook ceilings (limit24h/limit1h). Posting right up to Facebook's exact limit
// risks tripping their rate limiter when their day/hour boundary differs from ours,
// so we stop one early when a blockAt is supplied. Falls back to the hard limit.
function postDecision({ used24h, limit24h, used1h, limit1h, blockAt24h, blockAt1h, lastPostAt, now = Date.now(), spacingMs = ANTI_BURST_MIN_MS }) {
  const cap24h = Number.isFinite(blockAt24h) ? Math.min(blockAt24h, limit24h) : limit24h;
  const cap1h = Number.isFinite(blockAt1h) ? Math.min(blockAt1h, limit1h) : limit1h;
  if (used24h >= cap24h) return { allowed: false, reason: 'daily_limit' };
  if (used1h >= cap1h) return { allowed: false, reason: 'hourly_limit' };
  const wait = antiBurstWaitMs(lastPostAt, now, spacingMs);
  if (wait > 0) return { allowed: false, reason: 'anti_burst', waitMs: wait };
  return { allowed: true, reason: 'ok' };
}

module.exports = { LIMIT, BLOCK_AT, HOURLY_LIMIT, WINDOW_MS, HOUR_MS, ANTI_BURST_MIN_MS, usageInWindow, getUsageInWindow, getUsage24h, getUsage1h, getLastPostAt, antiBurstWaitMs, postDecision };