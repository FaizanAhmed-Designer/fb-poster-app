const { test } = require('node:test');
const assert = require('node:assert');
const { usageInWindow, antiBurstWaitMs, ANTI_BURST_MIN_MS, LIMIT, BLOCK_AT, HOURLY_LIMIT, WINDOW_MS, HOUR_MS, postDecision } = require('../limits.cjs');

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