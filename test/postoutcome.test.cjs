const { test } = require('node:test');
const assert = require('node:assert');
const { recordFailure } = require('../postOutcome.cjs');
const { REASONS, MAX_POST_ATTEMPTS } = require('../postFailure.cjs');

const ROW = { id: 'row-1', attempts: 0 };

function stubPool() {
  const calls = [];
  return {
    calls,
    query(sql, params) { calls.push({ sql: String(sql).trim().replace(/\s+/g, ' '), params }); return Promise.resolve({ rows: [], rowCount: 1 }); },
  };
}
const last = p => p.calls[p.calls.length - 1];
const setOf = sql => sql.match(/set (.*) where id/i)[1];
const col = (sql, name) => {
  const m = setOf(sql).match(new RegExp(`${name} = ([^,]+)`, 'i'));
  return m ? m[1].trim() : null;
};

test('a lost video is parked as failed with the plain-language reason', async () => {
  const pool = stubPool();
  const err = new Error('gone'); err.missingFile = true;
  const out = await recordFailure({ pool, row: ROW, err });
  assert.equal(out.retry, false);
  assert.equal(out.attempts, 1);
  assert.equal(col(last(pool).sql, 'status'), `'failed'`);
  assert.equal(last(pool).params[1], REASONS.missingFile);
  assert.ok(/attempts = \$3/.test(last(pool).sql));
});

test('a transient failure goes back to the queue at the slot it was given', async () => {
  const pool = stubPool();
  const when = new Date('2026-10-06T19:00:00.000Z');
  const out = await recordFailure({ pool, row: ROW, err: new Error('socket hang up'), when });
  assert.equal(out.retry, true);
  assert.deepEqual(col(last(pool).sql, 'status'), `'queued'`);
  assert.deepEqual(col(last(pool).sql, 'scheduled_for'), '$4::timestamptz');
  assert.equal(last(pool).params[3], when.toISOString());
  assert.match(out.note, /moved to the end of the queue/i);
});

test('a retry needs a slot: refusing to silently requeue at the old time', async () => {
  await assert.rejects(
    () => recordFailure({ pool: stubPool(), row: ROW, err: new Error('network') }),
    /needs the slot/,
  );
});

test('the resumable upload survives a retry but is cleared when the row is parked', async () => {
  const pool = stubPool();
  const session = { videoId: 'V123', offset: 4096, sessionAt: Date.parse('2026-10-04T10:00:00.000Z') };
  await recordFailure({ pool, row: ROW, err: new Error('network'), when: new Date('2026-10-05T12:00:00Z'), session });
  assert.deepEqual(last(pool).params.slice(4), ['V123', 4096, '2026-10-04T10:00:00.000Z']);

  const lost = new Error('gone'); lost.missingFile = true;
  await recordFailure({ pool, row: ROW, err: lost });
  assert.equal(col(last(pool).sql, 'upload_video_id'), 'null');
  assert.match(setOf(last(pool).sql), /upload_offset = 0/);
});

test('the last allowed attempt parks the video instead of looping forever', async () => {
  const pool = stubPool();
  const row = { id: 'row-2', attempts: MAX_POST_ATTEMPTS - 1 };
  const out = await recordFailure({ pool, row, err: new Error('network'), when: new Date('2026-10-05T12:00:00Z') });
  assert.equal(out.retry, false);
  assert.equal(out.attempts, MAX_POST_ATTEMPTS);
  assert.equal(col(last(pool).sql, 'status'), `'failed'`);
  assert.match(out.note, /no more attempts/i);
});

test('a row revived by a backup restore still counts its attempts from the database', async () => {
  const pool = stubPool();
  const out = await recordFailure({ pool, row: { id: 'r', attempts: '1' }, err: new Error('network'), when: new Date() });
  assert.equal(out.attempts, 2);
});
