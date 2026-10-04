const { test } = require('node:test');
const assert = require('node:assert');
const { pickPage, verifyPageForAutopilot } = require('../tokenGate.cjs');

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-04T12:00:00.000Z');
const PAGE = '1202935069559033';

const account = (pages, extra = {}) => ({ id: 'acc-1', name: 'Ammar Bhi ID 1', fb_pages: pages, ...extra });
const okScope = (days = 30) => ({ isValid: true, hasPost: true, scopes: ['pages_manage_posts'], expiresAt: new Date(NOW + days * DAY) });
const deps = (scope, opts = {}) => ({
  checkTokenScopes: async (token) => {
    if (opts.throwOn) throw new Error(opts.throwOn);
    if (opts.expectToken && token !== opts.expectToken) throw new Error(`asked to verify the wrong token: ${token}`);
    return typeof scope === 'function' ? scope(token) : scope;
  },
});

test('a healthy page token passes, and reports how much life it has left', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'Gold Tracker', access_token: 'PT' }]),
    pageId: PAGE, deps: deps(okScope(30)), now: NOW,
  });
  assert.equal(r.ok, true);
  assert.equal(r.daysLeft, 30);
  assert.equal(r.pageName, 'Gold Tracker');
  assert.equal(r.warning, null);
});

test('a token already inside the 10-day window still passes, but carries the warning', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'Gold Tracker', access_token: 'PT' }]),
    pageId: PAGE, deps: deps(okScope(4)), now: NOW,
  });
  assert.equal(r.ok, true, 'a valid token must not be blocked for being old');
  assert.match(r.warning, /expires in 4 days/);
  assert.match(r.warning, /renew/i);
});

test('the page token is what gets verified, not the stored user token', async () => {
  await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PAGE_TOKEN' }], { fb_user_token: 'USER_TOKEN' }),
    pageId: PAGE, deps: deps(okScope(), { expectToken: 'PAGE_TOKEN' }), now: NOW,
  });
  assert.ok(true, 'deps would have thrown on the wrong token');
});

test('a page that is not on the account cannot start auto-pilot', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: 'other', name: 'Other', access_token: 'X' }]),
    pageId: PAGE, deps: deps(okScope()), now: NOW,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not on the connected account/i);
});

test('a page entry without a token is refused with the fix named', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: '' }]),
    pageId: PAGE, deps: deps(okScope()), now: NOW,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no token/i);
});

test('no account at all is the clearest refusal', async () => {
  const r = await verifyPageForAutopilot({ account: null, pageId: PAGE, deps: deps(okScope()), now: NOW });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no account/i);
});

test('a token Facebook no longer accepts is blocked as invalid, not as a network problem', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }]),
    pageId: PAGE, deps: deps({ isValid: false, hasPost: false, scopes: [], expiresAt: null }), now: NOW,
  });
  assert.equal(r.ok, false);
  assert.equal(r.unverified, undefined);
  assert.match(r.reason, /no longer accepts|no longer valid|rejected/i);
  assert.match(r.reason, /reconnect/i);
});

test('a token without post permission is blocked, because every auto post would fail', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }]),
    pageId: PAGE, deps: deps({ isValid: true, hasPost: false, scopes: ['pages_read_engagement'], expiresAt: null }), now: NOW,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /pages_manage_posts/);
  assert.match(r.reason, /regenerate|scope/i);
});

test('an expired token is refused, and the reason says auto-pilot is not posting', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }]),
    pageId: PAGE, deps: deps({ isValid: true, hasPost: true, scopes: [], expiresAt: new Date(NOW - 2 * DAY) }), now: NOW,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /expired 2 days ago/);
});

test('a never-expiring token is accepted as unknown life, not as expired', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }]),
    pageId: PAGE, deps: deps({ isValid: true, hasPost: true, scopes: [], expiresAt: null }), now: NOW,
  });
  assert.equal(r.ok, true);
  assert.equal(r.daysLeft, null);
});

test('Facebook being unreachable is its own answer: unverified, and never called invalid', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }]),
    pageId: PAGE, deps: deps(null, { throwOn: 'fetch failed' }), now: NOW,
  });
  assert.equal(r.ok, false);
  assert.equal(r.unverified, true, 'the UI must be able to tell "could not check" from "broken"');
  assert.match(r.reason, /could not reach Facebook/i);
  assert.doesNotMatch(r.reason, /no longer valid/);
});

test('pickPage matches ids as text so numeric page ids still resolve', () => {
  const acc = account([{ id: 1202935069559033, name: 'P', access_token: 'T' }]);
  assert.ok(pickPage(acc, PAGE));
  assert.equal(pickPage(acc, '999'), null);
  assert.equal(pickPage(null, PAGE), null);
  assert.equal(pickPage({ fb_pages: null }, PAGE), null);
});

// A live check against the owner's real account exposed this: page tokens carry no
// expiry of their own (debug_token returns 0), so the gate reported "no expiry set"
// while the ACCOUNT row held a token_expires_at only days away. The gate must fall
// back to it, and must pick whichever expiry comes first.
test('falls back to the account expiry when the page token reports none', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }], { token_expires_at: new Date(NOW + 4 * DAY) }),
    pageId: PAGE,
    deps: deps({ isValid: true, hasPost: true, scopes: [], expiresAt: null }),
    now: NOW,
  });
  assert.equal(r.ok, true);
  assert.equal(r.daysLeft, 4, 'the account expiry is what actually stops posting');
  assert.match(r.warning, /expires in 4 days/);
});

test('the earliest of page and account expiry wins', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }], { token_expires_at: new Date(NOW + 2 * DAY) }),
    pageId: PAGE,
    deps: deps({ isValid: true, hasPost: true, scopes: [], expiresAt: new Date(NOW + 90 * DAY) }),
    now: NOW,
  });
  assert.equal(r.daysLeft, 2);
  assert.match(r.warning, /expires in 2 days/);
});

test('an already-expired account expiry is refused even with an immortal page token', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }], { token_expires_at: new Date(NOW - 1 * DAY) }),
    pageId: PAGE,
    deps: deps({ isValid: true, hasPost: true, scopes: [], expiresAt: null }),
    now: NOW,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /expired/);
});

test('no expiry anywhere is reported as unknown, never as safe', async () => {
  const r = await verifyPageForAutopilot({
    account: account([{ id: PAGE, name: 'P', access_token: 'PT' }], { token_expires_at: null }),
    pageId: PAGE,
    deps: deps({ isValid: true, hasPost: true, scopes: [], expiresAt: null }),
    now: NOW,
  });
  assert.equal(r.ok, true);
  assert.equal(r.daysLeft, null);
  assert.equal(r.expiryKnown, false, 'callers must be able to tell "no expiry" from "unknown"');
  assert.match(r.warning, /expiry is unknown/i);
});
