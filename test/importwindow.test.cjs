const { test } = require('node:test');
const assert = require('node:assert');
const { DEFAULT_IMPORT_BATCH, normalizeBatchSize, planAdmission } = require('../importWindow.cjs');

test('normalizeBatchSize: falls back to the default for anything unusable', () => {
  assert.equal(DEFAULT_IMPORT_BATCH, 25);
  for (const bad of [undefined, null, '', 'abc', {}, NaN, 0, -5, -Infinity]) {
    assert.equal(normalizeBatchSize(bad), 25, `expected default for ${String(bad)}`);
  }
});

test('normalizeBatchSize: accepts numeric strings, floors fractions, clamps high', () => {
  assert.equal(normalizeBatchSize('30'), 30);
  assert.equal(normalizeBatchSize(12), 12);
  assert.equal(normalizeBatchSize(1.7), 1);
  assert.equal(normalizeBatchSize(100000), 200);
});

test('planAdmission: a 100-file folder with an empty window admits exactly 25', () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ name: `video-${i + 1}.mp4` }));
  const r = planAdmission({ batch: 25, active: 0, items });
  assert.equal(r.admit.length, 25);
  assert.equal(r.waiting.length, 75);
  assert.deepEqual(r.admit, items.slice(0, 25).map(i => i.name), 'admission follows folder order');
  assert.deepEqual(r.waiting, items.slice(25).map(i => i.name));
});

test('planAdmission: rolling refill tops the window back up as posts clear it', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ name: `video-${i + 1}.mp4` }));
  // 24 rows still active (one just posted and was deleted) -> only one new slot.
  const r = planAdmission({ batch: 25, active: 24, items });
  assert.deepEqual(r.admit, ['video-1.mp4']);
  assert.equal(r.waiting.length, 59);
  assert.equal(r.room, 0);
});

test('planAdmission: a full window admits nothing new', () => {
  const items = [{ name: 'a.mp4' }, { name: 'b.mp4' }];
  const r = planAdmission({ batch: 25, active: 25, items });
  assert.deepEqual(r.admit, []);
  assert.deepEqual(r.waiting, ['a.mp4', 'b.mp4']);
});

test('planAdmission: rows already in the window are relinked, not re-admitted', () => {
  // The folder rename shifted paths, so 20 of the 25 active rows are seen again by
  // hash. They must refresh their path without consuming one of the remaining slots.
  const items = [
    ...Array.from({ length: 20 }, (_, i) => ({ name: `video-${i + 1}.mp4`, inWindow: true })),
    ...Array.from({ length: 10 }, (_, i) => ({ name: `new-${i + 1}.mp4` })),
  ];
  const r = planAdmission({ batch: 25, active: 20, items });
  assert.equal(r.inWindow.length, 20);
  assert.deepEqual(r.admit, ['new-1.mp4', 'new-2.mp4', 'new-3.mp4', 'new-4.mp4', 'new-5.mp4']);
  assert.equal(r.waiting.length, 5);
});

test('planAdmission: an over-full window never goes negative', () => {
  const r = planAdmission({ batch: 25, active: 40, items: [{ name: 'x.mp4' }] });
  assert.deepEqual(r.admit, []);
  assert.deepEqual(r.waiting, ['x.mp4']);
  assert.equal(r.room, 0);
});

test('planAdmission: tolerates garbage active counts and missing items', () => {
  assert.deepEqual(planAdmission({ batch: 25, active: undefined, items: [] }), {
    admit: [], waiting: [], inWindow: [], room: 25,
  });
  // A negative count is impossible in the DB; treat it as an empty window.
  assert.equal(planAdmission({ batch: 25, active: -3, items: null }).room, 25);
});
