const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  DEFAULTS, normalizeLimits, cutoffFor, selectBackupsToDelete, shouldRotateLog,
  pruneSql, rotatedName, retentionSql, BACKUP_NAME,
  FRAME_NAME, selectFramesToDelete,
} = require('../retention.cjs');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.cjs'), 'utf8');

const NOW = Date.parse('2026-10-04T12:00:00.000Z');
const DAY = 86_400_000;
const file = (name, ageDays) => ({ name, mtimeMs: NOW - ageDays * DAY, size: 100 });
const frame = (name, ageDays) => ({ name, mtimeMs: NOW - ageDays * DAY, size: 24_000 });

test('the defaults keep enough history to undo a bad week', () => {
  assert.equal(DEFAULTS.retentionDays, 30);
  assert.equal(DEFAULTS.keepBackups, 7);
  assert.equal(DEFAULTS.logMaxBytes, 10 * 1024 * 1024);
});

test('limits are clamped into a safe range', () => {
  assert.deepEqual(normalizeLimits({}), DEFAULTS);
  assert.deepEqual(normalizeLimits({ retentionDays: 'abc', keepBackups: null, logMaxBytes: undefined }), DEFAULTS);
  // A zero or negative retention would delete everything, so it is never honoured.
  assert.equal(normalizeLimits({ retentionDays: 0 }).retentionDays, DEFAULTS.retentionDays);
  assert.equal(normalizeLimits({ retentionDays: -5 }).retentionDays, DEFAULTS.retentionDays);
  assert.equal(normalizeLimits({ keepBackups: 0 }).keepBackups, 1, 'never keep zero backups');
  assert.equal(normalizeLimits({ keepBackups: -3 }).keepBackups, 1);
  assert.equal(normalizeLimits({ retentionDays: 99999 }).retentionDays, 3650, 'clamped high');
  assert.equal(normalizeLimits({ logMaxBytes: 1 }).logMaxBytes, 1024 * 1024, 'a 1-byte cap would rotate constantly');
});

test('the cutoff is exactly the retention window before now', () => {
  assert.equal(cutoffFor(NOW, 30).getTime(), NOW - 30 * DAY);
  assert.equal(cutoffFor(new Date(NOW), 7).getTime(), NOW - 7 * DAY);
});

test('backups: newest ones are kept no matter their age', () => {
  const files = [file('fb_poster-2026-10-04.sql', 0), file('fb_poster-2026-10-03.sql', 1), file('fb_poster-2026-09-01.sql', 33)];
  assert.deepEqual(selectBackupsToDelete(files, { now: NOW, keep: 7, retentionDays: 30 }), []);
  assert.deepEqual(selectBackupsToDelete(files, { now: NOW, keep: 1, retentionDays: 30 }), ['fb_poster-2026-09-01.sql']);
});

test('surplus backups are only deleted once they are also past the age window', () => {
  // Three young files and a 400-day-old one. The count floor alone must not delete
  // recent files: an app that throws away last week's backups because you changed
  // the retention number would be worse than no pruning at all.
  const files = [
    file('fb_poster-a.sql', 0), file('fb_poster-b.sql', 1),
    file('fb_poster-c.sql', 2), file('fb_poster-old.sql', 100),
  ];
  assert.deepEqual(selectBackupsToDelete(files, { now: NOW, keep: 2, retentionDays: 365 }), [],
    'nothing is past the age window, so nothing goes');
  assert.deepEqual(selectBackupsToDelete(files, { now: NOW, keep: 2, retentionDays: 30 }), ['fb_poster-old.sql']);
});

test('backups: at least one is always kept, even if every copy is stale', () => {
  const files = [file('fb_poster-old1.sql', 400), file('fb_poster-old2.sql', 500)];
  const doomed = selectBackupsToDelete(files, { now: NOW, keep: 1, retentionDays: 30 });
  assert.equal(doomed.length, 1);
  assert.deepEqual(doomed, ['fb_poster-old2.sql'], 'the older one goes, the newest survives');
});

test('backups: only our own backup files are ever eligible', () => {
  const files = [
    { name: 'fb_poster-2026-10-03.sql', mtimeMs: NOW, size: 10 },
    { name: 'notes.txt', mtimeMs: NOW, size: 10 },
    { name: 'fb_poster-pre-restart-2026-10-03T04-54-45.sql', mtimeMs: NOW, size: 10 },
    { name: 'anything.sql.bak', mtimeMs: NOW, size: 10 },
    { name: '../escape.sql', mtimeMs: NOW, size: 10 },
    { name: 'sub/dir/fb_poster-x.sql', mtimeMs: NOW, size: 10 },
  ];
  const doomed = selectBackupsToDelete(files, { now: NOW - 10 * DAY, keep: 1, retentionDays: 1 });
  assert.ok(doomed.every(n => BACKUP_NAME.test(n)), `unmatched names proposed: ${doomed}`);
  assert.ok(!doomed.includes('../escape.sql'), 'must never reach outside the backup dir');
});

test('a backup written in the last few minutes is never deleted', () => {
  // Guard against a rotation racing an in-flight pg_dump.
  const files = [file('fb_poster-fresh.sql', 0), file('fb_poster-old.sql', 90)];
  const fresh = { name: 'fb_poster-fresh.sql', mtimeMs: NOW - 1000, size: 10 };
  const doomed = selectBackupsToDelete([fresh, files[1]], { now: NOW, keep: 1, retentionDays: 30 });
  assert.ok(!doomed.includes('fb_poster-fresh.sql'), 'a seconds-old backup must be spared');
  assert.deepEqual(doomed, ['fb_poster-old.sql']);
});

test('the log rotates only past its size cap', () => {
  assert.equal(shouldRotateLog(DEFAULTS.logMaxBytes - 1, DEFAULTS.logMaxBytes), false);
  assert.equal(shouldRotateLog(DEFAULTS.logMaxBytes, DEFAULTS.logMaxBytes), true);
  assert.equal(shouldRotateLog(0, DEFAULTS.logMaxBytes), false);
  assert.equal(shouldRotateLog('nonsense', DEFAULTS.logMaxBytes), false);
});

test('rotation shifts one generation and drops the oldest', () => {
  assert.equal(rotatedName('app.log', 1), 'app.log.1');
  assert.equal(rotatedName('app.log', 3), 'app.log.3');
});

test('prune SQL is parameterised and bounded, never an interpolated age', () => {
  const q = pruneSql('monitor_events', 'occurred_at', new Date(NOW - 30 * DAY));
  assert.match(q.text, /delete from monitor_events where occurred_at < \$1/);
  assert.deepEqual(q.values, [new Date(NOW - 30 * DAY).toISOString()]);
  assert.doesNotMatch(q.text, /interval|'30 days'/, 'no string-built intervals');
  // Identifiers come from code, never user input, but a bad call must not splice SQL.
  assert.throws(() => pruneSql('monitor_events; drop table queue', 'occurred_at', new Date()), /illegal table name/);
  assert.throws(() => pruneSql('monitor_events', 'x = 1 or', new Date()), /illegal column name/);
});

test('the columns retention prunes on really exist in the schema', () => {
  // A wrong column name never throws at startup: the daily prune just fails quietly,
  // forever. This is the check that catches it.
  const ldb = fs.readFileSync(path.join(__dirname, '..', 'localdb.cjs'), 'utf8');
  for (const { text, values } of retentionSql(NOW, 30)) {
    const [, table, column] = text.match(/^delete from (\w+) where (\w+) < \$1$/) || [];
    assert.ok(table && column, `unrecognised prune statement: ${text}`);
    const at = ldb.indexOf(`create table if not exists ${table}`);
    assert.ok(at >= 0, `${table} is not created by localdb.cjs`);
    const end = ldb.indexOf(')`', at);
    assert.ok(end > at, `${table} definition is malformed`);
    const body = ldb.slice(at, end);
    // Built from a string with doubled backslashes, not a template literal: inside a
    // template literal \s collapses to a plain "s" and the match silently breaks.
    assert.ok(new RegExp('(^|\\s)' + column + '(\\s+|,|$)', 'm').test(body),
      `${table} has no ${column} column - retention would fail silently every day`);
    assert.equal(values.length, 1);
    assert.ok(!Number.isNaN(Date.parse(values[0])));
  }
});

// ---------- RULING-19: the frames a caption was written from ----------
// frameExtract.cjs decodes up to three JPEGs per clip into <data dir>/frames/ and nothing has
// ever deleted them, so one clip costs ~20-30 KB per frame per caption pass, forever. These are
// the decisions; the real deleting is proved against the real filesystem in
// test-integration/frames.test.cjs.

test('frames: past the window they go, inside it they stay', () => {
  const files = [
    frame('frame-9f2c1a7b3d0e-0.jpg', 2),
    frame('frame-9f2c1a7b3d0e-1.jpg', 29),
    frame('frame-44ab9900cdef-0.jpg', 30.5),
    frame('frame-44ab9900cdef-2.jpg', 400),
  ];
  assert.deepEqual(selectFramesToDelete(files, { now: NOW, retentionDays: 30 }),
    ['frame-44ab9900cdef-0.jpg', 'frame-44ab9900cdef-2.jpg']);
});

test('frames: only frames are ever eligible', () => {
  // The frames folder sits under the data dir, which also holds the app's own files. One
  // careless pattern here deletes something the owner never asked to lose.
  const doomed = selectFramesToDelete([
    frame('notes.txt', 90),
    frame('hash-cache.json', 90),
    frame('frame-abc.jpg.png', 90),
    frame('frames-1.jpg', 90),
    frame('frame--0.jpg', 90),
    frame('sub/dir/frame-x-0.jpg', 90),
    frame('../escape-0.jpg', 90),
    frame('frame-abc-0.JPG', 90),
    { name: 'frame-abc-0.jpg', mtimeMs: NaN, size: 1 },
    frame('frame-a1b2c3d4e5f6-2.jpg', 90),
  ], { now: NOW, retentionDays: 30 });
  assert.deepEqual(doomed, ['frame-a1b2c3d4e5f6-2.jpg'], 'exactly the frame shape, nothing that could reach outside the folder');
  assert.ok(doomed.every(n => FRAME_NAME.test(n)));
});

test('frames: a decode that died mid-write is pruned on the same age rule', () => {
  // frameExtract writes to `<name>.jpg.part` and renames, so a killed ffmpeg can leave a .part
  // behind forever. It is not a picture and nothing reads it, so it goes with the frames.
  const doomed = selectFramesToDelete([
    frame('frame-abc123-0.jpg.part', 45),
    frame('frame-abc123-1.jpg.part', 1),
  ], { now: NOW, retentionDays: 30 });
  assert.deepEqual(doomed, ['frame-abc123-0.jpg.part']);
});

test('frames: nothing is spared as "the newest", because a frame can always be decoded again', () => {
  // Deliberately unlike backups, where a run that deletes every copy would leave the owner with
  // no way back. A stale frame costs one ffmpeg run for a clip that asks for a caption again.
  const allStale = [frame('frame-aaa-0.jpg', 60), frame('frame-aaa-1.jpg', 61), frame('frame-bbb-0.jpg', 900)];
  assert.equal(selectFramesToDelete(allStale, { now: NOW, retentionDays: 30 }).length, 3);
});

test('frames: the window the backups already use is the window frames use', () => {
  // No new setting and no second scheduler: one age, decided by the same normalised limits.
  const files = [frame('frame-aaa-0.jpg', 8), frame('frame-bbb-0.jpg', 12)];
  assert.deepEqual(selectFramesToDelete(files, { now: NOW, retentionDays: normalizeLimits({}).retentionDays }), [],
    'the 30-day default spares a two-week-old frame');
  assert.deepEqual(selectFramesToDelete(files, { now: NOW, retentionDays: normalizeLimits({ retentionDays: 7 }).retentionDays }),
    ['frame-aaa-0.jpg', 'frame-bbb-0.jpg']);
});

test('frames: runRetention is the only thing that prunes them, and it reports how many went', () => {
  // RULING-19: frameExtract puts JPEGs under <data dir>/frames/ and nothing deleted them, so a
  // busy page grows forever. The fix hooks the existing daily retention pass - it must not add a
  // second scheduler and must not add a setting nobody asked for. This is the only copy of that
  // contract: it used to be asserted on the same runRetention slice in test/setupguide.test.cjs
  // too, and one prune claim in two files is one prune claim that can drift.
  const pass = server.slice(server.indexOf('async function runRetention()'), server.indexOf('function startRetention'));
  assert.ok(pass.length > 200, 'the retention pass was found');
  assert.match(pass, /const frames = retention\.pruneFramesDir\(/, 'deletion goes through the tested pruner, not an ad-hoc loop');
  assert.match(pass, /dir: captionFramesDir\(\)/, 'the same directory captionCompose hands the decoder');
  assert.match(pass, /retentionDays: limits\.retentionDays/, 'with the window the pass already normalised - no new setting');
  assert.match(pass, /framesDeleted/, 'the daily summary counts them, so an owner can see the prune happened');
  assert.doesNotMatch(pass, /catch\s*\{\s*\}/, 'a prune that fails is not swallowed silently');
  assert.doesNotMatch(pass, /setInterval|setTimeout/, 'the prune adds no timer of its own');
  assert.equal((server.match(/startFramesPrune|framesPruneTimer|pruneFrames\(\)/g) || []).length, 0,
    'no second scheduler for frames, anywhere in the file');
});
