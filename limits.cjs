const LIMIT = 30;
const BLOCK_AT = 29;
const HOURLY_LIMIT = 6;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function usageInWindow(postedAtList, now, windowMs = WINDOW_MS) {
  const cutoff = now - windowMs;
  return (postedAtList || []).filter(t => {
    const n = new Date(t).getTime();
    return Number.isFinite(n) && n >= cutoff;
  }).length;
}

async function getUsageInWindow(pool, user, windowMs, limit, blockAt, now = Date.now()) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM queue WHERE user_id = $1 AND status = 'posted' AND posted_at >= $2`,
    [user, new Date(now - windowMs).toISOString()]
  );
  const used = rows[0].n;
  return { used, limit, blockAt, remaining: Math.max(0, limit - used), windowMs };
}

function getUsage24h(pool, user, now) {
  return getUsageInWindow(pool, user, WINDOW_MS, LIMIT, BLOCK_AT, now);
}

function getUsage1h(pool, user, now) {
  return getUsageInWindow(pool, user, HOUR_MS, HOURLY_LIMIT, Math.max(0, HOURLY_LIMIT - 1), now);
}

module.exports = { LIMIT, BLOCK_AT, HOURLY_LIMIT, WINDOW_MS, HOUR_MS, usageInWindow, getUsageInWindow, getUsage24h, getUsage1h };