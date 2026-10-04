const { daysUntil, warningText, TOKEN_WARN_DAYS } = require('./tokenWatch.cjs');

// Auto-pilot plans posts days ahead and nobody is watching when they fire, so a
// page may only be handed to it after Facebook confirms the token can post.
// This runs the check against the live page token, and keeps "could not verify"
// distinct from "verified broken" — the user needs to know which one to act on.

function pickPage(account, pageId) {
  const pages = account && Array.isArray(account.fb_pages) ? account.fb_pages : [];
  const want = String(pageId);
  return pages.find(p => p && String(p.id) === want) || null;
}

function fail(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

async function verifyPageForAutopilot({ account, pageId, deps, now = Date.now() }) {
  if (!account) {
    return fail('No account is connected for this page. Add its Facebook token first, then turn on auto-pilot.');
  }
  const page = pickPage(account, pageId);
  if (!page) {
    return fail(`This page is not on the connected account "${account.name}". Reconnect the account to load its pages, then turn on auto-pilot.`);
  }
  if (!page.access_token) {
    return fail(`This page has no token of its own yet. Reconnect "${account.name}" to fetch page tokens, then turn on auto-pilot.`);
  }

  let scope;
  try {
    scope = await deps.checkTokenScopes(page.access_token);
  } catch (e) {
    return fail(`Could not reach Facebook to verify this token (${String(e.message || e).slice(0, 160)}). Auto-pilot needs a verified token — check your connection and try again.`,
      { unverified: true });
  }

  if (!scope || scope.isValid === false) {
    return fail('Facebook no longer accepts this token. Reconnect the account to get a fresh one before turning on auto-pilot.');
  }
  if (!scope.hasPost) {
    return fail('This token cannot publish videos — it is missing the pages_manage_posts scope. Regenerate it with pages_manage_posts enabled, then turn on auto-pilot.');
  }

  // Page tokens usually carry no expiry of their own (debug_token returns 0), while
  // the ACCOUNT row holds the user token's real expiry. Looking only at the page
  // token tells the user "no expiry set" days before posting actually stops, so take
  // whichever comes first and say so when neither is known.
  const candidates = [scope.expiresAt, account.token_expires_at].filter(d => daysUntil(d, now) !== null);
  const expiry = candidates.length
    ? new Date(Math.min(...candidates.map(d => new Date(d).getTime())))
    : null;
  const daysLeft = daysUntil(expiry, now);
  const expiryKnown = daysLeft !== null;
  if (expiryKnown && daysLeft <= 0) {
    return fail(warningText(page.name || account.name, daysLeft));
  }
  const label = page.name || account.name;
  const warning = !expiryKnown
    ? warningText(label, null)
    : (daysLeft <= TOKEN_WARN_DAYS ? warningText(label, daysLeft) : null);
  return { ok: true, daysLeft, expiryKnown, pageName: page.name || '', warning };
}

module.exports = { pickPage, verifyPageForAutopilot };
