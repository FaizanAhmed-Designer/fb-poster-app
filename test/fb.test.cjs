const { test } = require('node:test');
const assert = require('node:assert');
const { isRateLimit } = require('../fb.cjs');

test('isRateLimit: error code 368 is a rate limit', () => {
  assert.ok(isRateLimit({ code: 368, message: 'An error occurred' }));
});

test('isRateLimit: (#368) in the message is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'User request limit reached. (#368)' }));
});

test('isRateLimit: rate limit text is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'You have hit a rate limit. Please try again later.' }));
});

test('isRateLimit: temporarily blocked is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'You are temporarily blocked from posting.' }));
});

test('isRateLimit: other errors are not rate limits', () => {
  assert.ok(!isRateLimit({ code: 100, message: 'Invalid parameter' }));
  assert.ok(!isRateLimit({ code: 190, message: 'Bad token' }));
});

test('isRateLimit: missing/invalid error is not a rate limit', () => {
  assert.ok(!isRateLimit(null));
  assert.ok(!isRateLimit({}));
});
