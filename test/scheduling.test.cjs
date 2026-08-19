const { test } = require('node:test');
const assert = require('node:assert');
const { DEFAULT_SETTINGS, validTime, validatePattern, mergeSettings, planSchedule } = require('../scheduling.cjs');

const NO_JITTER = { ...DEFAULT_SETTINGS, jitter_min: 0, jitter_max: 0 };

test('validTime: strict HH:MM only', () => {
  assert.ok(validTime('09:05'));
  assert.ok(validTime('23:59'));
  assert.ok(validTime('00:00'));
  assert.ok(!validTime('24:00'));
  assert.ok(!validTime('12:60'));
  assert.ok(!validTime('9:5'));
  assert.ok(!validTime('99:99'));
  assert.ok(!validTime('12:00 '));
  assert.ok(!validTime(''));
  assert.ok(!validTime(null));
  assert.ok(!validTime(1200));
});

test('validatePattern: rejects all-invalid input', () => {
  assert.strictEqual(validatePattern(['99:99', '12:60', 'oops']), null);
  assert.strictEqual(validatePattern([]), null);
  assert.strictEqual(validatePattern(null), null);
  assert.strictEqual(validatePattern('12:00'), null);
});

test('validatePattern: dedupes, sorts nothing, caps at 4', () => {
  assert.deepStrictEqual(validatePattern(['12:00', '12:00', '15:00']), ['12:00', '15:00']);
  assert.strictEqual(validatePattern(['08:00', '09:00', '10:00', '11:00', '12:00']).length, 4);
  assert.deepStrictEqual(validatePattern(['99:99', '15:00', 'bad']), ['15:00']);
});

test('mergeSettings: null row returns defaults', () => {
  const s = mergeSettings(null);
  assert.deepStrictEqual(s, DEFAULT_SETTINGS);
});

test('mergeSettings: null columns fall back to defaults', () => {
  const s = mergeSettings({ reels_per_day: null, min_gap_minutes: null, jitter_min: null, jitter_max: null, pattern: null, auto_schedule: null });
  assert.deepStrictEqual(s, DEFAULT_SETTINGS);
});

test('mergeSettings: valid values pass through, bad pattern falls back', () => {
  const s = mergeSettings({
    reels_per_day: 2, min_gap_minutes: 90, jitter_min: 5, jitter_max: 20,
    pattern: ['99:99', '10:00'], auto_schedule: false, updated_at: '2026-01-01',
  });
  assert.deepStrictEqual(s, {
    reels_per_day: 2, min_gap_minutes: 90, jitter_min: 5, jitter_max: 20,
    pattern: ['10:00'], auto_schedule: false,
  });
});

test('mergeSettings: clamps out-of-range numbers', () => {
  const s = mergeSettings({ reels_per_day: 99, min_gap_minutes: 9999, jitter_min: 999, jitter_max: 0 });
  assert.strictEqual(s.reels_per_day, 4);
  assert.strictEqual(s.min_gap_minutes, 240);
  assert.strictEqual(s.jitter_min, 120);
  assert.ok(s.jitter_max >= s.jitter_min);
});

test('planSchedule: posts at pattern slots when jitter is 0', () => {
  const now = new Date(2026, 0, 1, 8, 0);
  const times = planSchedule(NO_JITTER, 3, now); // pattern 12:00 / 15:00 / 19:00
  assert.strictEqual(times.length, 3);
  assert.deepStrictEqual(times.map(d => d.getHours()), [12, 15, 19]);
  for (const t of times) assert.ok(t > now);
});

test('planSchedule: never pulls a post before its slot (regression: old max-gap clamp)', () => {
  const s = { ...NO_JITTER, pattern: ['12:00', '19:00'] }; // gap 7h > old max 4h
  const times = planSchedule(s, 2, new Date(2026, 0, 1, 8, 0));
  assert.strictEqual(times[0].getHours(), 12);
  assert.strictEqual(times[1].getHours(), 19); // was 16:00 before the fix
});

test('planSchedule: enforces min gap by pushing later', () => {
  const s = { ...NO_JITTER, min_gap_minutes: 120, pattern: ['12:00', '13:00'] };
  const times = planSchedule(s, 2, new Date(2026, 0, 1, 8, 0));
  assert.strictEqual(times[0].getHours(), 12);
  assert.ok(times[1] >= new Date(2026, 0, 1, 14, 0)); // 12:00 + 120min
});

test('planSchedule: gaps hold across day boundary (prev persists)', () => {
  const s = { ...NO_JITTER, min_gap_minutes: 120, pattern: ['23:30', '23:40'] };
  const times = planSchedule(s, 2, new Date(2026, 0, 1, 8, 0));
  assert.ok(times[1].getTime() - times[0].getTime() >= 120 * 60000);
});

test('planSchedule: returns exactly count across multiple days', () => {
  const s = { ...NO_JITTER, reels_per_day: 2, pattern: ['10:00'] };
  const times = planSchedule(s, 5, new Date(2026, 0, 1, 8, 0));
  assert.strictEqual(times.length, 5);
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i].getTime() > times[i - 1].getTime());
    assert.ok(times[i].getTime() - times[i - 1].getTime() >= 120 * 60000);
  }
});

test('planSchedule: throws instead of infinite-looping on degenerate settings', () => {
  const s = { ...NO_JITTER, pattern: [], reels_per_day: 3 };
  assert.throws(() => planSchedule(s, 10, new Date()), /could not fit schedule/);
});
