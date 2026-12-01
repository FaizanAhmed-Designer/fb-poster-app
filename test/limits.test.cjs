const { test } = require('node:test');
const assert = require('node:assert');
const { usageInWindow, antiBurstWaitMs, ANTI_BURST_MIN_MS, GLOBAL_SPACING_MS, LIMIT, BLOCK_AT, HOURLY_LIMIT, WINDOW_MS, HOUR_MS, postDecision, postedOnZonedDay, pageDailyCapOf } = require('../limits.cjs');

test('usageInWindow counts only posts within the window', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const list = [
    new Date(now - 60_000).toISOString(),                    // inside
    new Date(now - WINDOW_MS + 60_000).toISOString(),        // exactly inside
    new Date(now - WINDOW_MS - 60_000).toISOString(),        // outside
    'garbage',                                               // ignored
  ];
  assert.strictEqual(usageInWindow(list, now), 2);
});

test('usageInWindow: empty and null lists are 0', () => {
  assert.strictEqual(usageInWindow([], Date.now()), 0);
  assert.strictEqual(usageInWindow(null, Date.now()), 0);
  assert.strictEqual(usageInWindow(undefined, Date.now()), 0);
});

test('usageInWindow: future dates count', () => {
  const now = Date.now();
  assert.strictEqual(usageInWindow([new Date(now + 1000).toISOString()], now), 1);
});

test('usageInWindow: custom window (hourly burst guard)', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const list = [
    new Date(now - HOUR_MS + 60_000).toISOString(), // inside hour
    new Date(now - HOUR_MS - 60_000).toISOString(), // outside hour
  ];
  assert.strictEqual(usageInWindow(list, now, HOUR_MS), 1);
});

test('limits constants: block threshold below limit, hourly below daily', () => {
  assert.ok(LIMIT > 0);
  assert.ok(BLOCK_AT >= 0 && BLOCK_AT < LIMIT);
  assert.ok(HOURLY_LIMIT > 0 && HOURLY_LIMIT < LIMIT);
});

test('antiBurstWaitMs: no last post means no wait', () => {
  assert.strictEqual(antiBurstWaitMs(null, Date.now()), 0);
  assert.strictEqual(antiBurstWaitMs(undefined, Date.now()), 0);
});

test('antiBurstWaitMs: recent post forces a wait (catch-up protection)', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const spacing = 10 * 60 * 1000;
  const lastPost = now - 2 * 60 * 1000; // posted 2 min ago
  const wait = antiBurstWaitMs(lastPost, now, spacing);
  assert.strictEqual(wait, 8 * 60 * 1000); // must wait 8 more minutes
});

test('antiBurstWaitMs: old post means no wait', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const spacing = 10 * 60 * 1000;
  const lastPost = now - 30 * 60 * 1000; // posted 30 min ago
  assert.strictEqual(antiBurstWaitMs(lastPost, now, spacing), 0);
});

test('antiBurstWaitMs: exactly at spacing boundary means no wait', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const spacing = 10 * 60 * 1000;
  assert.strictEqual(antiBurstWaitMs(now - spacing, now, spacing), 0);
});

test('anti-burst simulation: 10 backlogged videos never post as a burst', () => {
  // Simulates server coming online with 10 overdue videos. Each scheduler tick
  // may only release one post if spacing has elapsed. Verify no two posts are
  // ever closer than the spacing window.
  const spacing = 10 * 60 * 1000;
  let lastPostAt = null;
  const postedTimes = [];
  let backlog = 10;
  const start = Date.parse('2026-08-19T00:00:00Z');
  // Walk the clock in 30s ticks over ~2 hours.
  for (let t = start; backlog > 0 && t < start + 2 * 60 * 60 * 1000; t += 30_000) {
    const wait = antiBurstWaitMs(lastPostAt, t, spacing);
    if (wait === 0) {
      postedTimes.push(t);
      lastPostAt = t;
      backlog--;
    }
  }
  // First post goes immediately, then each subsequent must be >= spacing apart.
  for (let i = 1; i < postedTimes.length; i++) {
    assert.ok(postedTimes[i] - postedTimes[i - 1] >= spacing,
      `posts ${i - 1} and ${i} were too close: ${(postedTimes[i] - postedTimes[i - 1]) / 60000}m`);
  }
  assert.ok(postedTimes.length >= 1);
});

test('ANTI_BURST_MIN_MS is a positive spacing window', () => {
  assert.ok(ANTI_BURST_MIN_MS > 0);
});

test('postDecision: allows when under all limits and spacing elapsed', () => {
  const d = postDecision({ used24h: 5, limit24h: 30, used1h: 1, limit1h: 6, lastPostAt: null });
  assert.strictEqual(d.allowed, true);
  assert.strictEqual(d.reason, 'ok');
});

test('postDecision: blocks at daily limit (protects account)', () => {
  const d = postDecision({ used24h: 30, limit24h: 30, used1h: 0, limit1h: 6, lastPostAt: null });
  assert.strictEqual(d.allowed, false);
  assert.strictEqual(d.reason, 'daily_limit');
});

test('postDecision: blocks at hourly limit even if daily is fine', () => {
  const d = postDecision({ used24h: 10, limit24h: 30, used1h: 6, limit1h: 6, lastPostAt: null });
  assert.strictEqual(d.allowed, false);
  assert.strictEqual(d.reason, 'hourly_limit');
});

test('postDecision: blocks on anti-burst spacing when a recent post exists', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const d = postDecision({ used24h: 1, limit24h: 30, used1h: 1, limit1h: 6, lastPostAt: now - 60_000, now, spacingMs: 10 * 60 * 1000 });
  assert.strictEqual(d.allowed, false);
  assert.strictEqual(d.reason, 'anti_burst');
  assert.strictEqual(d.waitMs, 9 * 60 * 1000);
});

test('postDecision: daily limit takes priority over anti-burst', () => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const d = postDecision({ used24h: 30, limit24h: 30, used1h: 6, limit1h: 6, lastPostAt: now - 60_000, now });
  assert.strictEqual(d.reason, 'daily_limit');
});

test('postDecision: blockAt24h stops one post below the hard daily ceiling', () => {
  const d = postDecision({ used24h: 29, limit24h: 30, blockAt24h: 29, used1h: 0, limit1h: 6, lastPostAt: null });
  assert.strictEqual(d.allowed, false);
  assert.strictEqual(d.reason, 'daily_limit');
});

test('postDecision: blockAt1h stops one post below the hard hourly ceiling', () => {
  const d = postDecision({ used24h: 0, limit24h: 30, used1h: 5, limit1h: 6, blockAt1h: 5, lastPostAt: null });
  assert.strictEqual(d.allowed, false);
  assert.strictEqual(d.reason, 'hourly_limit');
});

test('postDecision: without blockAt it falls back to the hard limit (28/30 still allowed)', () => {
  const d = postDecision({ used24h: 28, limit24h: 30, used1h: 0, limit1h: 6, lastPostAt: null });
  assert.strictEqual(d.allowed, true);
  assert.strictEqual(d.reason, 'ok');
});

test('postDecision simulation: 50 backlogged videos never exceed hourly or daily caps', () => {
  const spacing = 10 * 60 * 1000;
  const limit24h = 30, limit1h = 6;
  const posts = [];
  let backlog = 50;
  const start = Date.parse('2026-08-19T00:00:00Z');
  // Walk 5 days in 1-min ticks.
  for (let t = start; backlog > 0 && t < start + 5 * 24 * 60 * 60 * 1000; t += 60_000) {
    const used24h = posts.filter(p => p > t - WINDOW_MS).length;
    const used1h = posts.filter(p => p > t - HOUR_MS).length;
    const lastPostAt = posts.length ? posts[posts.length - 1] : null;
    const d = postDecision({ used24h, limit24h, used1h, limit1h, lastPostAt, now: t, spacingMs: spacing });
    if (d.allowed) { posts.push(t); backlog--; }
  }
  // Verify no rolling 1h window ever exceeded the hourly cap, and no 24h window the daily cap.
  for (const p of posts) {
    const in1h = posts.filter(q => q > p - HOUR_MS && q <= p).length;
    const in24h = posts.filter(q => q > p - WINDOW_MS && q <= p).length;
    assert.ok(in1h <= limit1h, `hourly cap exceeded: ${in1h}`);
    assert.ok(in24h <= limit24h, `daily cap exceeded: ${in24h}`);
  }
  assert.ok(posts.length > 0);
});

// ---------------------------------------------------------------- the page's own day

// "Only 3 videos per page per day" is a promise about a DAY, and a rolling 24-hour window is
// not one. Three reels at 23:00, 23:20 and 23:40 Monday are still inside Tuesday's window, so
// a rolling count gives the owner two posts Monday and none Tuesday and cannot explain why.
test('postedOnZonedDay counts the page\'s own calendar day, not a rolling 24 hours', () => {
  const tz = 'Europe/London';
  // August, so BST: 22:00Z is 23:00 local. The three posts are 23:00, 23:20 and 23:40 on Monday.
  const mondayLate = ['2026-08-03T22:00:00Z', '2026-08-03T22:20:00Z', '2026-08-03T22:40:00Z'];
  const nowTuesdayMorning = Date.parse('2026-08-04T09:00:00Z');
  assert.equal(postedOnZonedDay(mondayLate, nowTuesdayMorning, tz), 0,
    'three posts made an hour before local midnight are not Tuesday\'s three posts');
  assert.equal(postedOnZonedDay(mondayLate, Date.parse('2026-08-03T22:50:00Z'), tz), 3,
    'and they are Monday\'s, in full');
  assert.equal(postedOnZonedDay([...mondayLate, '2026-08-04T08:00:00Z'], nowTuesdayMorning, tz), 1);
  // Local midnight, not the UTC hour: 23:30Z on the 4th is 19:30 EDT on the 4th, so a "now" on
  // the 5th must not count it, and a "now" on the 4th must.
  assert.equal(postedOnZonedDay(['2026-08-04T23:30:00Z'], Date.parse('2026-08-05T09:00:00Z'), 'America/New_York'), 0);
  assert.equal(postedOnZonedDay(['2026-08-04T23:30:00Z'], Date.parse('2026-08-04T23:00:00Z'), 'America/New_York'), 1);
  for (const junk of [null, undefined, [], ['not a date'], [NaN]]) {
    assert.equal(postedOnZonedDay(junk, nowTuesdayMorning, tz), 0, 'garbage counts as nothing, never as a crash');
  }
  assert.equal(postedOnZonedDay(['2026-08-03T12:00:00Z'], Date.parse('2026-08-03T13:00:00Z'), null), 1,
    'no timezone is the machine\'s own day, which is what a desktop without a setting has');
});

test('the page cap is the owner\'s override when they set one, and their own plan when they did not', () => {
  assert.equal(pageDailyCapOf({ reels_per_day: 3 }), 3, 'no explicit cap: the number of slots they plan is the number they get');
  assert.equal(pageDailyCapOf({ reels_per_day: 4, daily_page_cap: 3 }), 3, 'an override below the plan binds');
  assert.equal(pageDailyCapOf({ reels_per_day: 1, daily_page_cap: 5 }), 5, 'and above it does not silently cut planning short');
  assert.equal(pageDailyCapOf({ reels_per_day: 2, daily_page_cap: null }), 2);
  assert.equal(pageDailyCapOf({ reels_per_day: 2, daily_page_cap: undefined }), 2);
  assert.equal(pageDailyCapOf({ reels_per_day: 2, daily_page_cap: '' }), 2,
    'a cleared box is "no override", not zero - Number(null) is 0 and 0 is a legal cap here');
  assert.equal(pageDailyCapOf({ reels_per_day: 2, daily_page_cap: 0 }), 0, 'a page parked on purpose is a 0-cap page, not an unconfigured one');
  assert.equal(pageDailyCapOf({}), 3, 'a settings row with neither is the app default, not "unlimited"');
  assert.equal(pageDailyCapOf({ daily_page_cap: 'three' }), 3, 'a garbage override falls back to the default rather than to zero');
  assert.equal(pageDailyCapOf({ daily_page_cap: 999 }), 20, 'and it is bounded, because an unbounded cap is not a cap');
});

const OK_LIMITS = { used24h: 0, limit24h: LIMIT, used1h: 0, limit1h: HOURLY_LIMIT };

test('a page at its own daily count is refused before any account ceiling is mentioned', () => {
  const d = postDecision({ ...OK_LIMITS, usedToday: 3, pageCap: 3, now: 1000 });
  assert.equal(d.allowed, false);
  assert.equal(d.reason, 'page_daily_cap');
  assert.equal(d.pageCap, 3, 'the number the UI prints comes back with the refusal');
  // The ordering is the point. At 5 posts of a 30/day account the honest sentence is about the
  // page, and a "daily limit" refusal there is a false statement about the owner's account.
  assert.equal(postDecision({ ...OK_LIMITS, used24h: 5, usedToday: 3, pageCap: 3, now: 1000 }).reason, 'page_daily_cap');
  // Under the cap, nothing changes for every caller that never passed these fields.
  assert.equal(postDecision({ ...OK_LIMITS, now: 1000 }).reason, 'ok');
  assert.equal(postDecision({ ...OK_LIMITS, usedToday: 2, pageCap: 3, now: 1000 }).reason, 'ok');
  assert.equal(postDecision({ ...OK_LIMITS, usedToday: undefined, pageCap: undefined, now: 1000 }).reason, 'ok',
    'an absent cap is no cap at all, not a zero one');
});

test('two pages of one account cannot publish at the same moment', () => {
  assert.ok(GLOBAL_SPACING_MS > 0, 'the cross-page gap is on by default - 28 pages behind one IP is this install');
  const now = 10_000_000;
  // A different page posted 90 seconds ago. `lastPostAt` (this page's own) is old, so only the
  // global timestamp can see it.
  const d = postDecision({ ...OK_LIMITS, lastPostAt: now - 60 * 60_000, globalLastPostAt: now - 90_000, now });
  assert.equal(d.allowed, false);
  assert.equal(d.reason, 'ip_spacing');
  assert.ok(d.waitMs > 0 && d.waitMs <= GLOBAL_SPACING_MS, JSON.stringify(d));
  assert.equal(postDecision({ ...OK_LIMITS, lastPostAt: now - 60 * 60_000, globalLastPostAt: now - GLOBAL_SPACING_MS - 1, now }).reason, 'ok');
  assert.equal(postDecision({ ...OK_LIMITS, lastPostAt: now - 60 * 60_000, now }).reason, 'ok',
    'and no global timestamp at all is a first post, not a wait of the whole spacing');
  // anti_burst is the per-page rule and stays the more specific answer when both bite.
  assert.equal(postDecision({ ...OK_LIMITS, lastPostAt: now - 1000, globalLastPostAt: now - 1000, now }).reason, 'anti_burst');
});

test('a page cap refusal explains itself in the number the owner set', () => {
  // The route contract: 409 plus the two counts, so the client can offer the override instead
  // of printing a paragraph. Asserted against the source because server.cjs has no exports.
  const fs = require('node:fs');
  const path = require('node:path');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.cjs'), 'utf8');
  assert.match(server, /e\.pageDailyCap[\s\S]{0,220}usedToday[\s\S]{0,120}pageCap/);
  assert.match(server, /status\(409\)\.json\(\{ error: e\.message, pageDailyCap/, 'not a 400 - the client must be able to tell a choice from a mistake');
  const sched = fs.readFileSync(path.join(__dirname, '..', 'scheduler.cjs'), 'utf8');
  assert.match(sched, /err\.pageDailyCap = true/);
  assert.match(sched, /err\.ipSpacing = true/);
  assert.match(sched, /postNow\(rowId, \{ force = false \} = \{\}\)/, 'the escape hatch is a named parameter, not a flag on the row');
  assert.match(sched, /pageGuard\(row, \{ force: opts\.force === true \}\)/, 'and it is threaded to the one guard it releases');
});
