// Token expiry nagging, decided as pure functions so the cadence is testable.
// The owner's rule: start warning 10 days out and repeat once per day until the
// token is renewed — not every time the monitor happens to look.

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_WARN_DAYS = 10;

function daysUntil(expiresAt, now = Date.now()) {
  // new Date(null) is the epoch, not an invalid date — an account that never
  // recorded an expiry must read as "unknown", not as "expired in 1970".
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return null;
  const t = new Date(expiresAt).getTime();
  if (!Number.isFinite(t)) return null;
  const ms = t - new Date(now).getTime();
  return Math.ceil(ms / DAY_MS);
}

// Local calendar day, so "already told the user today" survives whatever hour the
// monitor tick lands on.
function dayKey(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function shouldWarnToday({ expiresAt, lastWarnedOn, now = Date.now(), warnDays = TOKEN_WARN_DAYS }) {
  const daysLeft = daysUntil(expiresAt, now);
  if (daysLeft === null) return false;
  if (daysLeft > warnDays) return false;
  return lastWarnedOn !== dayKey(now);
}

function pluralDays(n) {
  return n === 1 ? '1 day' : `${n} days`;
}

function warningText(name, daysLeft) {
  const who = `"${name}"`;
  if (daysLeft === null) {
    return `Token expiry is unknown for ${who} — open the account and refresh its token to check it can still post.`;
  }
  if (daysLeft === 0) {
    return `Token for ${who} has just expired — auto-pilot is not posting. Reconnect the account to keep posting.`;
  }
  if (daysLeft < 0) {
    return `Token for ${who} expired ${pluralDays(Math.abs(daysLeft))} ago — auto-pilot is not posting. Reconnect the account to resume.`;
  }
  return `Token for ${who} expires in ${pluralDays(daysLeft)} — renew it now so auto-pilot keeps posting without a gap.`;
}

module.exports = { DAY_MS, TOKEN_WARN_DAYS, daysUntil, dayKey, shouldWarnToday, warningText };
