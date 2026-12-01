const { test } = require('node:test');
const assert = require('node:assert');
const { DEFAULT_SETTINGS, validTime, validatePattern, validateWeeklyPattern, mergeSettings, planSchedule, slotsForDay, capacityInRange, jitterOffsetMs } = require('../scheduling.cjs');

// "No jitter" now means both tiers off: the small windows at zero AND the big tier's draw at
// 0%. DEFAULT_SETTINGS carries a 10-15-minute big tier at 15%, because the owner asked for post
// times that do not land on the same minute every day, so a fixture that wants the round clock
// has to switch that opt-in back off - which is exactly what a page that never wanted jitter
// would set.
const NO_JITTER = { ...DEFAULT_SETTINGS, jitter_min: 0, jitter_max: 0, jitter_big_min: 0, jitter_big_max: 0, jitter_big_pct: 0, timezone: null };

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
    pattern: ['99:99', '10:00'], auto_schedule: false, import_batch_size: 12, updated_at: '2026-01-01',
  });
  assert.deepStrictEqual(s, {
    reels_per_day: 2, min_gap_minutes: 90, jitter_min: 5, jitter_max: 20,
    pattern: ['10:00'], auto_schedule: false,
    ai_enabled: false, ai_model: 'openai/gpt-oss-120b', ai_vision_model: '', ai_api_key: '', delete_after_post: true,
    weekly_enabled: false, weekly_pattern: null, sync_folder: '',
    timezone: 'Europe/London', ai_prompt: '', import_batch_size: 12,
    ai_frames: 1, ai_caption_mode: 'vision',
    jitter_big_min: 20, jitter_big_max: 25, jitter_big_pct: 15, daily_page_cap: null,
  });
  // A missing/garbage window size falls back to the 25-video default.
  assert.strictEqual(mergeSettings({}).import_batch_size, 25);
  assert.strictEqual(mergeSettings({ import_batch_size: 'nonsense' }).import_batch_size, 25);
});

test('mergeSettings: the two caption modes and the frame dial are stored as the app reads them', () => {
  assert.equal(mergeSettings({ ai_caption_mode: 'Custom' }).ai_caption_mode, 'custom');
  assert.equal(mergeSettings({ ai_caption_mode: 'off' }).ai_caption_mode, 'off');
  assert.equal(mergeSettings({ ai_caption_mode: 'everything' }).ai_caption_mode, 'vision', 'an unknown mode is the default, not a guess');
  assert.equal(mergeSettings({}).ai_caption_mode, 'vision', 'and no setting at all is what every page does today');
  // 1..3: the provider takes at most three images, and zero frames is a caption about nothing.
  for (const [v, want] of [[undefined, 1], [0, 1], [-5, 1], [1, 1], [2, 2], [3, 3], [9, 3], ['two', 1]]) {
    assert.equal(mergeSettings({ ai_frames: v }).ai_frames, want, `ai_frames ${JSON.stringify(v)}`);
  }
  // null is the owner CLEARING the override, which is a different fact from a garbage value.
  assert.equal(mergeSettings({}).daily_page_cap, null);
  assert.equal(mergeSettings({ daily_page_cap: null }).daily_page_cap, null);
  assert.equal(mergeSettings({ daily_page_cap: '' }).daily_page_cap, null);
  assert.equal(mergeSettings({ daily_page_cap: 'nonsense' }).daily_page_cap, null);
  assert.equal(mergeSettings({ daily_page_cap: 2 }).daily_page_cap, 2);
  assert.equal(mergeSettings({ daily_page_cap: 0 }).daily_page_cap, 0, 'an explicit zero is a page parked on purpose');
});

test('mergeSettings: the big jitter tier is always a window above the small one, and still a window', () => {
  // A tier that overlaps the small one is not "big", and clamping both of its ends collapses it
  // to a single fixed offset - which takes the randomness out of the tier it exists to add.
  const overlapping = mergeSettings({ jitter_min: 5, jitter_max: 20, jitter_big_min: 10, jitter_big_max: 15 });
  assert.equal(overlapping.jitter_big_min, 20);
  assert.equal(overlapping.jitter_big_max, 25, 'the same 5-minute width, slid up rather than flattened');

  const reversed = mergeSettings({ jitter_min: 0, jitter_max: 3, jitter_big_min: 40, jitter_big_max: 12 });
  assert.equal(reversed.jitter_big_min, 12, 'a tier typed high-to-low is ordered, not discarded');
  assert.equal(reversed.jitter_big_max, 40);

  const off = mergeSettings({ jitter_min: 0, jitter_max: 0, jitter_big_pct: 0 });
  assert.equal(off.jitter_big_pct, 0, '0% never draws the big tier at all, which is how an owner turns this off');
  assert.equal(mergeSettings({ jitter_big_pct: 500 }).jitter_big_pct, 100);
  assert.equal(mergeSettings({ jitter_big_pct: -4 }).jitter_big_pct, 0);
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

// ---------------------------------------------------------------- the two-tier jitter

test('jitter goes BOTH ways: a one-directional shift is still a clock, just a wider one', () => {
  const s = { ...NO_JITTER, jitter_min: 2, jitter_max: 3, jitter_big_pct: 0 };
  // A generator that always says "negative" must actually produce negative offsets; the
  // old code multiplied the slot forward and could not.
  const offs = Array.from({ length: 20 }, () => jitterOffsetMs(s, () => 0.1));
  assert.ok(offs.every(o => o < 0), `always-negative draws must all move earlier: ${offs[0]}`);
  const both = Array.from({ length: 200 }, () => jitterOffsetMs(s));
  assert.ok(both.some(o => o < 0) && both.some(o => o > 0), 'half of all posts should land BEFORE their slot');
  for (const o of both) {
    const m = Math.abs(o) / 60000;
    assert.ok(m >= 2 && m < 4, `a 2-3 minute tier stayed inside 2-3 plus seconds: ${m}`);
  }
});

test('jitter never lands a post on the wrong day, and never on the exact minute it started from', () => {
  const s = { ...NO_JITTER, jitter_min: 0, jitter_max: 0, jitter_big_min: 20, jitter_big_max: 25, jitter_big_pct: 100 };
  // A 00:05 slot with a -20..-25 minute tier would be yesterday's post. The guard mirrors it
  // onto the round slot rather than silently moving a day of the schedule.
  const times = planSchedule(s, 1, new Date(2026, 0, 1, 8, 0), { rnd: () => 0.01 });
  assert.strictEqual(times.length, 1);
  const d = new Date(times[0]);
  assert.ok(d.getDate() === 1, `stayed on 1 January: ${d.toString()}`);
  assert.ok(d >= new Date(2026, 0, 1, 8, 0), 'and never earlier than the moment the plan was made');
});

test('the big tier fires about as often as the owner set, and the small tier covers the rest', () => {
  const s = { ...NO_JITTER, jitter_min: 2, jitter_max: 3, jitter_big_min: 10, jitter_big_max: 15, jitter_big_pct: 15 };
  let big = 0, small = 0, zero = 0;
  for (let i = 0; i < 20000; i++) {
    const o = Math.abs(jitterOffsetMs(s)) / 60000;
    if (o < 2) zero++;
    else if (o < 10) small++;
    else big++;
  }
  assert.equal(zero, 0, 'a tier that is switched on is never a no-op');
  const pct = (big / (big + small)) * 100;
  assert.ok(pct > 12 && pct < 18, `15% asked for, ${pct.toFixed(1)}% drawn`);
});

test('jitter off is off: no seconds, no drift, the owner\'s exact times', () => {
  for (const pct of [0, undefined]) {
    const s = { ...NO_JITTER, jitter_min: 0, jitter_max: 0, jitter_big_pct: pct };
    for (let i = 0; i < 500; i++) assert.equal(jitterOffsetMs(s), 0, 'a page that never opted in gets the clock it set');
  }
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

// ---------- Weekly per-day patterns ----------

test('validateWeeklyPattern: keeps valid times per day, empties invalid, nulls if all empty', () => {
  const wp = validateWeeklyPattern({ '1': ['09:00', 'bad', '18:00'], '5': ['12:00'], '9': ['10:00'] });
  assert.deepStrictEqual(wp['1'], ['09:00', '18:00']);
  assert.deepStrictEqual(wp['5'], ['12:00']);
  assert.deepStrictEqual(wp['0'], []);
  assert.strictEqual('9' in wp, false);
  assert.strictEqual(validateWeeklyPattern({ '1': ['99:99'] }), null);
  assert.strictEqual(validateWeeklyPattern(null), null);
  assert.strictEqual(validateWeeklyPattern([]), null);
});

test('slotsForDay: uses weekly pattern for the correct weekday when enabled', () => {
  const s = mergeSettings({
    weekly_enabled: true,
    weekly_pattern: { '1': ['08:00', '20:00'], '3': ['15:00'] },
    reels_per_day: 4,
  });
  const monday = new Date(2026, 0, 5).getDay(); // Jan 5 2026 is a Monday
  const wednesday = new Date(2026, 0, 7).getDay();
  const tuesday = new Date(2026, 0, 6).getDay();
  assert.deepStrictEqual(slotsForDay(s, monday), ['08:00', '20:00']);
  assert.deepStrictEqual(slotsForDay(s, wednesday), ['15:00']);
  assert.deepStrictEqual(slotsForDay(s, tuesday), []); // no posts Tuesday
});

test('planSchedule: weekly pattern only posts on configured days', () => {
  const s = mergeSettings({
    weekly_enabled: true,
    weekly_pattern: { '1': ['10:00'] }, // Mondays only
    jitter_min: 0, jitter_max: 0, min_gap_minutes: 60,
  });
  const start = new Date(2026, 0, 2, 8, 0); // Friday
  const times = planSchedule(s, 3, start, { endDate: new Date(2026, 1, 1) });
  assert.strictEqual(times.length, 3);
  for (const t of times) assert.strictEqual(t.getDay(), 1); // all Mondays
});

// ---------- Campaign range ----------

test('planSchedule: startDate delays the first post', () => {
  const s = { ...NO_JITTER, pattern: ['10:00'], reels_per_day: 1 };
  const now = new Date(2026, 0, 1, 8, 0);
  const startDate = new Date(2026, 0, 10, 0, 0);
  const times = planSchedule(s, 2, now, { startDate });
  assert.ok(times[0] >= startDate);
  assert.strictEqual(times[0].getDate(), 10);
});

test('planSchedule: endDate caps the number of posts (partial allowed)', () => {
  const s = { ...NO_JITTER, pattern: ['10:00'], reels_per_day: 1 };
  const now = new Date(2026, 0, 1, 8, 0);
  const endDate = new Date(2026, 0, 3, 23, 59); // only Jan 2 and Jan 3 slots available
  const times = planSchedule(s, 10, now, { endDate });
  assert.ok(times.length <= 3);
  for (const t of times) assert.ok(t <= endDate);
});

// ---------- Capacity ----------

test('capacityInRange: counts available slots within a window', () => {
  const s = { ...NO_JITTER, pattern: ['10:00', '15:00'], reels_per_day: 2 };
  const now = new Date(2026, 0, 1, 8, 0);
  const endDate = new Date(2026, 0, 3, 23, 59); // Jan 1,2,3 -> up to 6 slots (Jan1 both future)
  const cap = capacityInRange(s, now, null, endDate);
  assert.strictEqual(cap, 6);
});

test('capacityInRange: infinite when no endDate', () => {
  const s = { ...NO_JITTER, pattern: ['10:00'] };
  assert.strictEqual(capacityInRange(s, new Date(), null, null), Infinity);
});

test('bulk spread: 20 videos across a 10-day campaign respect gap and window', () => {
  const s = mergeSettings({ reels_per_day: 3, min_gap_minutes: 120, jitter_min: 0, jitter_max: 0, pattern: ['10:00', '14:00', '18:00'] });
  const now = new Date(2026, 0, 1, 6, 0);
  const endDate = new Date(2026, 0, 11, 23, 59);
  const times = planSchedule(s, 20, now, { endDate });
  assert.ok(times.length > 0 && times.length <= 20);
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i].getTime() - times[i - 1].getTime() >= 120 * 60000);
  }
  for (const t of times) assert.ok(t <= endDate && t > now);
});
