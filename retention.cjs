// Data retention. Nothing here runs on its own: server.cjs calls runRetention once
// a day. The decisions are pure so they can be tested without a database, and the
// destructive part (deleting backups) is deliberately conservative.

const DEFAULTS = {
  retentionDays: 30,
  keepBackups: 7,
  logMaxBytes: 10 * 1024 * 1024,
};
const DAY_MS = 86_400_000;
const MAX_RETENTION_DAYS = 3650;
const MIN_LOG_BYTES = 1024 * 1024;
// A pg_dump in flight is not a candidate, and mtime can land a few seconds in the
// past while the file is still being written.
const FRESH_GRACE_MS = 2 * 60 * 1000;
const BACKUP_NAME = /^fb_poster-[A-Za-z0-9._-]+\.sql$/;
const IDENT = /^[a-z_][a-z0-9_]*$/;

// Absent (null / undefined / empty string) and unparseable both mean "not set", so
// the default applies. A real number is then treated per field below.
function asNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? n : null;
}

// Each limit treats a bad value differently, on purpose.
//   retentionDays is a window: 0 or negative would sweep away all history, which is
//   not a meaningful request, so the default is used instead.
//   keepBackups is a floor: 0 clearly means "prune aggressively", not "keep none",
//   so it is lifted to the minimum rather than replaced.
//   logMaxBytes is a threshold: anything numeric is honoured, clamped into a range
//   where rotation cannot thrash.
function normalizeLimits({ retentionDays, keepBackups, logMaxBytes } = {}) {
  const rd = asNumber(retentionDays);
  const kb = asNumber(keepBackups);
  const lb = asNumber(logMaxBytes);
  return {
    retentionDays: rd !== null && rd >= 1 ? Math.min(MAX_RETENTION_DAYS, rd) : DEFAULTS.retentionDays,
    keepBackups: kb !== null ? Math.min(1000, Math.max(1, kb)) : DEFAULTS.keepBackups,
    logMaxBytes: lb !== null ? Math.min(1024 * 1024 * 1024, Math.max(MIN_LOG_BYTES, lb)) : DEFAULTS.logMaxBytes,
  };
}

function cutoffFor(now, retentionDays) {
  return new Date(new Date(now).getTime() - retentionDays * DAY_MS);
}

// Newest first; a file is only proposed once it is BOTH outside the newest `keep`
// and past the age window, and the newest surviving file is always spared so a
// rotation can never leave an install with zero backups.
function selectBackupsToDelete(files, { now, keep, retentionDays }) {
  const eligible = (files || []).filter((f) => {
    if (!f || typeof f.name !== 'string') return false;
    if (!BACKUP_NAME.test(f.name)) return false;
    const mtime = Number(f.mtimeMs);
    return Number.isFinite(mtime);
  });
  const sorted = eligible.slice().sort((a, b) => Number(b.mtimeMs) - Number(a.mtimeMs));
  if (!sorted.length) return [];
  const cutoff = cutoffFor(now, retentionDays).getTime();
  const doomed = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i < keep) continue;
    const f = sorted[i];
    if (Number(f.mtimeMs) > cutoff) continue;
    if (new Date(now).getTime() - Number(f.mtimeMs) < FRESH_GRACE_MS) continue;
    // Always keep something: spare the newest candidate if it is all that is left.
    if (sorted.length - doomed.length <= 1) break;
    doomed.push(f.name);
  }
  return doomed;
}

function shouldRotateLog(sizeBytes, maxBytes) {
  const size = Number(sizeBytes);
  const max = Number(maxBytes);
  if (!Number.isFinite(size) || !Number.isFinite(max) || max <= 0) return false;
  return size >= max;
}

function rotatedName(base, generation) {
  return `${base}.${Math.max(1, Math.floor(Number(generation) || 1))}`;
}

// Identifiers come from this file's own call sites, never from a request, but they
// are checked anyway: one day someone will pass a name built from config.
function pruneSql(table, column, cutoff) {
  if (!IDENT.test(table)) throw new Error(`illegal table name: ${table}`);
  if (!IDENT.test(column)) throw new Error(`illegal column name: ${column}`);
  return {
    text: `delete from ${table} where ${column} < $1`,
    values: [new Date(cutoff).toISOString()],
  };
}

// webhook_log stamps its rows `sent_at`, not `created_at`. Getting this wrong does
// not throw at startup - the prune just fails quietly once a day forever - so the
// columns are listed here and cross-checked against localdb.cjs by the tests.
function retentionSql(now, retentionDays) {
  const cutoff = cutoffFor(now, retentionDays);
  return [
    pruneSql('monitor_events', 'occurred_at', cutoff),
    pruneSql('webhook_log', 'sent_at', cutoff),
  ];
}

module.exports = {
  DEFAULTS, DAY_MS, MAX_RETENTION_DAYS, MIN_LOG_BYTES, BACKUP_NAME,
  normalizeLimits, cutoffFor, selectBackupsToDelete, shouldRotateLog, rotatedName,
  pruneSql, retentionSql,
};
