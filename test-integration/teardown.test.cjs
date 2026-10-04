// The integration suite's own teardown, checked with fakes.
//
// This file never boots a server and never touches a database: it exercises the
// *ordering and error-priority* of H.runTeardown(), which is the one place that decides
// what a red integration run actually tells you. The bug it pins is the nested
// `finally` the two real test files used to write out: a scratch drop that threw from
// inside the finally REPLACED the pending "the suite changed a real database" error, so
// the run stayed red (good) but reported the leak instead of the damage (bad) - and
// damage to the owner's data is the reason this harness exists at all.
const test = require('node:test');
const assert = require('node:assert');
const H = require('./app.cjs');

const DAMAGE = 'the suite changed a real database: fb_poster.queue 12->13';
const LEAK = 'scratch temp dir could not be removed';
const DROPLEAK = 'the scratch database is gone but this process created it';

function failWith(message) {
  return async () => { throw new Error(message); };
}
function ok() {
  return async () => {};
}

test('the damage diagnosis is the error a red run reports, even when the teardown also fails', async () => {
  const order = [];
  await assert.rejects(
    H.runTeardown({ tmp: 'scratch' }, {
      verify: async () => { order.push('verify'); throw new Error(DAMAGE); },
      drop: async () => { order.push('drop'); throw new Error(DROPLEAK); },
      clean: () => { order.push('cleanup'); throw new Error(LEAK); },
    }),
    (err) => {
      // the damage message leads; the teardown failures are recorded behind it, not in
      // its place - Task 8's audit reads this text.
      assert.ok(err.message.startsWith(DAMAGE), `damage message was replaced: ${err.message}`);
      assert.match(err.message, /scratch temp dir could not be removed/, 'the leak is still reported');
      assert.match(err.message, /scratch database is gone/, 'and so is the second one');
      return true;
    },
  );
});

test('teardown still runs to completion after the damage check throws', async () => {
  // Nothing may be left holding the cleartext database password because an earlier
  // step failed: this is the property the old flat try/finally was written for, and it
  // has to survive the error-priority fix rather than being traded away for it.
  const order = [];
  await assert.rejects(H.runTeardown({ tmp: 'scratch' }, {
    verify: async () => { order.push('verify'); throw new Error(DAMAGE); },
    drop: async () => { order.push('drop'); },
    clean: () => { order.push('cleanup'); },
  }), new RegExp(DAMAGE));
  assert.deepEqual(order, ['verify', 'drop', 'cleanup']);
});

test('a teardown failure with no damage still goes red', async () => {
  // No false green: the run leaked, so it must say so.
  await assert.rejects(H.runTeardown({ tmp: 'scratch' }, {
    verify: ok(),
    drop: failWith(DROPLEAK),
    clean: failWith(LEAK),
  }), (err) => {
    assert.equal(err.message.startsWith(DROPLEAK), true, err.message);
    assert.match(err.message, /scratch temp dir could not be removed/, 'the second failure is not swallowed');
    return true;
  });

  await assert.rejects(H.runTeardown({ tmp: 'scratch' }, {
    verify: ok(),
    drop: ok(),
    clean: failWith(LEAK),
  }), new RegExp(LEAK), 'a cleanup-only failure is still a failure');
});

test('a clean run tears down in the documented order and throws nothing', async () => {
  const order = [];
  const app = { tmp: 'scratch' };
  await H.runTeardown(app, {
    verify: async () => { order.push('verify'); },
    drop: async () => { order.push('drop'); },
    clean: (a) => { order.push('cleanup'); assert.equal(a, app, 'cleanup gets the app whose temp dir it removes'); },
  });
  assert.deepEqual(order, ['verify', 'drop', 'cleanup'], 'damage is checked before anything is removed');
});
