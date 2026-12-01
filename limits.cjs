const LIMIT = 30;
const BLOCK_AT = LIMIT - 1;
const HOURLY_LIMIT = 6;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const ANTI_BURST_MIN_MS = Math.max(1, Number(process.env.ANTI_BURST_MIN_MINUTES || 10)) * 60 * 1000;
// The gap between two posts on DIFFERENT pages of one account, on one machine, behind one IP.
// `ANTI_BURST_MIN_MS` is per page and does not see this: with 28 pages on this install, the
// scheduler can legally publish 28 reels inside half a minute, one per page, and a page-level
// rule is exactly what cannot tell that apart from a person posting normally. Facebook's
// account-level and IP-level abuse signals do.
const GLOBAL_SPACING_MS = Math.max(0, Number(process.env.GLOBAL_POST_GAP_MINUTES ?? 4)) * 60 * 1000;

const { zonedDayParts } = require('./scheduling.cjs');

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

// How many of these post times fall on the page's OWN calendar day.
//
// A rolling 24-hour window cannot answer "3 per day", in either direction: three reels published
// at 23:00, 23:20 and 23:40 on Monday still count as three against Tuesday's 09:00 post, and the
// owner who said "three a day" gets two on Monday and one on Tuesday for no reason they can see.
// So the cap is counted on the day the page lives in - its own timezone, midnight to midnight -
// which is the same day the schedule it was planned on is drawn across.
function postedOnZonedDay(postedAtList, now = Date.now(), tz = null) {
  const today = zonedDayParts(new Date(now), tz);
  return (postedAtList || []).filter((t) => {
    const d = new Date(t);
    if (isNaN(d.getTime())) return false;
    const p = zonedDayParts(d, tz);
    return p.year === today.year && p.month === today.month && p.date === today.date;
  }).length;
}

// The posted_at values of the last three days for one page. Three, because the longest a
// local day can be from `now` is just under 48 hours (a page at UTC+14 looking back at a post
// it made at 23:59 two days ago) and a day is 24; two would be tight enough to drop a post at
// the wrong moment. It is a handful of rows for one page, so the slack costs nothing.
async function getPostedTimesOnPage(pool, user, pageId, now = Date.now()) {
  const { rows } = await pool.query(
    `select posted_at from queue
      where user_id = $1 and page_id = $2 and status = 'posted'
        and posted_at >= now() - interval '3 days'`,
    [user, pageId]
  );
  return rows.map(r => r.posted_at);
}

// The cap a page is held to tonight: its own explicit override, or the number of slots it
// plans per day. A page that plans 3 and caps 5 gets 3 (planning is the binding constraint);
// a page that plans 4 and caps 3 gets 3, which is the case that used to be unenforceable
// because the plan was the only cap and "Post Now" never consulted it.
function pageDailyCapOf(settings) {
  const raw = settings && settings.daily_page_cap;
  const planned = Number(settings && settings.reels_per_day);
  // Not `Number(raw)` on a possibly-null value: Number(null) is 0, and 0 is a legal cap meaning
  // "this page posts nothing today". A cleared override and a deliberate zero would be the same
  // number, and every page that never set one would silently stop posting.
  const explicit = (raw === null || raw === undefined || raw === '') ? NaN : Number(raw);
  const n = Number.isFinite(explicit) && explicit >= 0 ? explicit : (Number.isFinite(planned) ? planned : 3);
  return Math.max(0, Math.min(20, Math.round(n)));
}

// Pure decision helper used by the scheduler. Returns whether a post may go out
// right now, and if not, why. Keeps all account-safety rules in one testable place.
// blockAt24h/blockAt1h are optional safety caps that sit one post BELOW the hard
// Facebook ceilings (limit24h/limit1h). Posting right up to Facebook's exact limit
// risks tripping their rate limiter when their day/hour boundary differs from ours,
// so we stop one early when a blockAt is supplied. Falls back to the hard limit.
//
// Order is deliberate, cheapest-and-most-specific first. A page that has had its three posts
// today should read "this page has had its 3 for today", not "you have hit the 30-per-day
// account ceiling" - which would be a false statement about the owner's own account.
function postDecision({ used24h, limit24h, used1h, limit1h, blockAt24h, blockAt1h, lastPostAt, now = Date.now(), spacingMs = ANTI_BURST_MIN_MS, usedToday, pageCap, globalLastPostAt, globalSpacingMs = GLOBAL_SPACING_MS }) {
  if (Number.isFinite(pageCap) && Number.isFinite(usedToday) && usedToday >= pageCap) {
    return { allowed: false, reason: 'page_daily_cap', usedToday, pageCap };
  }
  const cap24h = Number.isFinite(blockAt24h) ? Math.min(blockAt24h, limit24h) : limit24h;
  const cap1h = Number.isFinite(blockAt1h) ? Math.min(blockAt1h, limit1h) : limit1h;
  if (used24h >= cap24h) return { allowed: false, reason: 'daily_limit' };
  if (used1h >= cap1h) return { allowed: false, reason: 'hourly_limit' };
  const wait = antiBurstWaitMs(lastPostAt, now, spacingMs);
  if (wait > 0) return { allowed: false, reason: 'anti_burst', waitMs: wait };
  // The cross-page gap is checked after the per-page one so an owner sees the tighter, more
  // specific reason when both apply; the wait it names is the longer of the two in practice
  // because the same post updates both timestamps.
  const gap = antiBurstWaitMs(globalLastPostAt, now, globalSpacingMs);
  if (gap > 0) return { allowed: false, reason: 'ip_spacing', waitMs: gap };
  return { allowed: true, reason: 'ok' };
}

module.exports = {
  LIMIT, BLOCK_AT, HOURLY_LIMIT, WINDOW_MS, HOUR_MS, ANTI_BURST_MIN_MS, GLOBAL_SPACING_MS,
  usageInWindow, getUsageInWindow, getUsage24h, getUsage1h, getLastPostAt, antiBurstWaitMs,
  postedOnZonedDay, getPostedTimesOnPage, pageDailyCapOf, postDecision,
};
