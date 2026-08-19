const { test } = require('node:test');
const assert = require('node:assert');
const { usageInWindow, LIMIT, BLOCK_AT, HOURLY_LIMIT, WINDOW_MS, HOUR_MS } = require('../limits.cjs');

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