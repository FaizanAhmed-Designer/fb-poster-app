const { test } = require('node:test');
const assert = require('node:assert');
const { createSingleFlight } = require('../singleflight.cjs');

const delay = ms => new Promise(r => setTimeout(r, ms));

test('single-flight: rejects a second call while the first is running', async () => {
  const gate = createSingleFlight();
  let firstStarted = false;
  const p1 = gate.run(async () => { firstStarted = true; await delay(50); return 'one'; });
  await delay(5);
  assert.ok(firstStarted);
  assert.ok(gate.isBusy());
  await assert.rejects(() => gate.run(async () => 'two'), err => err.busy === true);
  assert.strictEqual(await p1, 'one');
  assert.ok(!gate.isBusy());
});

test('single-flight: allows sequential calls after release', async () => {
  const gate = createSingleFlight();
  assert.strictEqual(await gate.run(async () => 1), 1);
  assert.strictEqual(await gate.run(async () => 2), 2);
  assert.ok(!gate.isBusy());
});

test('single-flight: releases the lock even when the fn throws', async () => {
  const gate = createSingleFlight();
  await assert.rejects(() => gate.run(async () => { throw new Error('boom'); }), /boom/);
  assert.ok(!gate.isBusy());
  assert.strictEqual(await gate.run(async () => 'ok'), 'ok');
});

test('single-flight: concurrent burst — only one runs, rest are rejected', async () => {
  const gate = createSingleFlight();
  let running = 0, maxConcurrent = 0, completed = 0, rejected = 0;
  const tasks = Array.from({ length: 10 }, () =>
    gate.run(async () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await delay(30);
      running--;
      completed++;
    }).catch(err => { if (err.busy) rejected++; })
  );
  await Promise.all(tasks);
  assert.strictEqual(maxConcurrent, 1, 'never more than one upload at a time');
  assert.strictEqual(completed, 1);
  assert.strictEqual(rejected, 9);
});
