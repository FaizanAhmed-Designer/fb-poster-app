const test = require('node:test');
const assert = require('node:assert');
const {
  DEFAULTS, normalizeLimits, cutoffFor, selectBackupsToDelete, shouldRotateLog,
  pruneSql, rotatedName, retentionSql, BACKUP_NAME,
} = require('../retention.cjs');

const NOW = Date.parse('2026-10-04T12:00:00.000Z');
const DAY = 86_400_000;
const file = (name, ageDays) => ({ name, mtimeMs: NOW - ageDays * DAY, size: 100 });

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
  const fs = require('fs');
  const path = require('path');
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
