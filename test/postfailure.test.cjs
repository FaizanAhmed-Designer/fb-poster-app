const { test } = require('node:test');
const assert = require('node:assert');
const {
  MAX_POST_ATTEMPTS, REASONS, classifyFailure, shouldRetry, failureNote,
} = require('../postFailure.cjs');

test('a video whose file is gone is permanent, with a reason that says it will never post', () => {
  const e = new Error('boom');
  e.missingFile = true;
  const c = classifyFailure(e);
  assert.equal(c.kind, 'permanent');
  assert.match(c.reason, /missing/i);
  assert.match(c.reason, /will not be posted/i);
  assert.equal(shouldRetry(c, 0), false, 'lost videos are never retried');
});

test('an unreadable video is permanent', () => {
  const e = new Error('ffprobe exited 1');
  e.invalidVideo = true;
  const c = classifyFailure(e);
  assert.equal(c.kind, 'permanent');
  assert.match(c.reason, /corrupt|not a valid/i);
  assert.equal(shouldRetry(c, 2), false);
});

test('a disconnected page, out-of-credits and logged-out are permanent (user action needed)', () => {
  for (const flag of [{ pageDisconnected: true }, { insufficientCredits: true }, { status: 402 }, { status: 401 }]) {
    const e = Object.assign(new Error('x'), flag);
    assert.equal(classifyFailure(e).kind, 'permanent', `expected permanent for ${JSON.stringify(flag)}`);
  }
});

test('anything else is retryable and keeps the real error text', () => {
  const c = classifyFailure(new Error('socket hang up'));
  assert.equal(c.kind, 'retryable');
  assert.equal(c.reason, 'socket hang up');
});

test('reasons are capped so a huge upstream body cannot bloat the queue row', () => {
  const c = classifyFailure(new Error('x'.repeat(4000)));
  assert.ok(c.reason.length <= 500, `reason length ${c.reason.length}`);
});

test('retry budget: reschedule while attempts remain, give up after the last one', () => {
  const c = classifyFailure(new Error('network'));
  for (let a = 1; a < MAX_POST_ATTEMPTS; a++) {
    assert.equal(shouldRetry(c, a), true, `attempt ${a} should retry`);
  }
  assert.equal(shouldRetry(c, MAX_POST_ATTEMPTS), false);
  assert.equal(shouldRetry(c, MAX_POST_ATTEMPTS + 5), false);
});

test('failureNote tells a retryer where the video went', () => {
  const when = new Date('2026-10-06T12:00:00.000Z');
  assert.match(failureNote({ kind: 'retryable', reason: 'network' }, 1, when), /attempt 1 of 3/i);
  assert.match(failureNote({ kind: 'retryable', reason: 'network' }, 1, when), /moved to the end of the queue/i);
  assert.match(failureNote({ kind: 'retryable', reason: 'network' }, 1, when), /2026/i);
});

test('failureNote explains a give-up instead of pretending it is scheduled', () => {
  const note = failureNote({ kind: 'retryable', reason: 'network' }, MAX_POST_ATTEMPTS, null);
  assert.match(note, /no more attempts/i);
  assert.match(note, /network/);
});

test('failureNote for a permanent loss uses the canonical reason', () => {
  const e = new Error('gone');
  e.missingFile = true;
  assert.equal(failureNote(classifyFailure(e), 1, null), REASONS.missingFile);
});
