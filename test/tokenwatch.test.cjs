const { test } = require('node:test');
const assert = require('node:assert');
const {
  TOKEN_WARN_DAYS, DAY_MS, dayKey, daysUntil, shouldWarnToday, warningText,
} = require('../tokenWatch.cjs');

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-04T12:00:00.000Z');

test('the warning window starts 10 days out, as the owner asked', () => {
  assert.equal(TOKEN_WARN_DAYS, 10);
});

test('daysUntil: rounds up to whole days and rejects garbage', () => {
  assert.equal(daysUntil(new Date(NOW + 10 * DAY), NOW), 10);
  assert.equal(daysUntil(new Date(NOW + 10 * DAY + 1000), NOW), 11, 'a token with 10d+1s is still 11 days of cover');
  assert.equal(daysUntil(new Date(NOW - 3 * DAY), NOW), -3);
  assert.equal(daysUntil(null, NOW), null);
  assert.equal(daysUntil('not a date', NOW), null);
  // new Date(null) is the epoch, not an invalid date — a never-recorded expiry must
  // not become "expired in 1970" and start nagging every day.
  for (const empty of [null, undefined, '', NaN]) {
    assert.equal(daysUntil(empty, NOW), null, `expected unknown for ${String(empty)}`);
  }
});

test('dayKey: a stable local calendar day, so "already warned today" is decidable', () => {
  assert.equal(dayKey(NOW), dayKey(NOW + 3600_000));
  assert.notEqual(dayKey(NOW), dayKey(NOW + DAY));
});

test('warns inside the window, and only once per calendar day', () => {
  const soon = new Date(NOW + 4 * DAY);
  assert.equal(shouldWarnToday({ expiresAt: soon, lastWarnedOn: null, now: NOW }), true);
  assert.equal(shouldWarnToday({ expiresAt: soon, lastWarnedOn: dayKey(NOW), now: NOW }), false, 'same day = no second toast');
  assert.equal(shouldWarnToday({ expiresAt: soon, lastWarnedOn: dayKey(NOW - DAY), now: NOW }), true, 'next day warns again');
});

test('the day it expires still counts as a warning day', () => {
  assert.equal(shouldWarnToday({ expiresAt: new Date(NOW + 6 * 3600_000), lastWarnedOn: null, now: NOW }), true);
});

test('does not warn while the token has plenty of life, nor when expiry is unknown', () => {
  assert.equal(shouldWarnToday({ expiresAt: new Date(NOW + 11 * DAY), lastWarnedOn: null, now: NOW }), false);
  assert.equal(shouldWarnToday({ expiresAt: new Date(NOW + 400 * DAY), lastWarnedOn: null, now: NOW }), false);
  assert.equal(shouldWarnToday({ expiresAt: null, lastWarnedOn: null, now: NOW }), false);
});

test('an expired token nags daily until it is fixed', () => {
  const dead = new Date(NOW - 2 * DAY);
  assert.equal(shouldWarnToday({ expiresAt: dead, lastWarnedOn: null, now: NOW }), true);
  assert.equal(shouldWarnToday({ expiresAt: dead, lastWarnedOn: dayKey(NOW), now: NOW }), false);
});

test('a renewed token that leaves the window stops the warnings', () => {
  const was = new Date(NOW + 2 * DAY);
  const nowExtended = new Date(NOW + 60 * DAY);
  assert.equal(shouldWarnToday({ expiresAt: was, lastWarnedOn: dayKey(NOW - DAY), now: NOW }), true);
  assert.equal(shouldWarnToday({ expiresAt: nowExtended, lastWarnedOn: dayKey(NOW - DAY), now: NOW }), false);
});

test('warning text names the account, the days left, and what to do', () => {
  assert.match(warningText('Gold Tracker', 10), /Gold Tracker/);
  assert.match(warningText('Gold Tracker', 10), /expires in 10 days/);
  assert.match(warningText('Gold Tracker', 1), /expires in 1 day\b(?!s)/);
  assert.match(warningText('Gold Tracker', 10), /renew|auto-pilot/i);
});

test('expired text says it already stopped working', () => {
  const t = warningText('Gold Tracker', -2);
  assert.match(t, /expired 2 days ago/);
  assert.match(t, /reconnect/i);
  assert.doesNotMatch(t, /expires in/, 'an expired token must not be described as future');
});

test('unknown days left never produces a nonsense count', () => {
  assert.match(warningText('Gold Tracker', null), /Gold Tracker/);
  assert.doesNotMatch(warningText('Gold Tracker', null), /NaN|undefined|null days/);
});

test('DAY_MS agrees with the arithmetic the window uses', () => {
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
});
