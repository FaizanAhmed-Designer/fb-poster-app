// Data retention. Nothing here runs on its own: server.cjs calls runRetention once
// a day. The decisions are pure so they can be tested without a database, and the
// destructive part (deleting backups, deleting the frames a caption was written from) is
// deliberately conservative.

const fs = require('fs');
const path = require('path');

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
// The frames a caption was written from: frameExtract.cjs names them `frame-<hash>-<i>.jpg`,
// writes the decode at `<name>.jpg.part` and renames, and nothing has ever deleted either.
// Anchored and extension-exact, because this folder lives under the data dir and a loose pattern
// here reaches for files that were never ours. The character after `frame-` must be alphanumeric:
// the key is a content hash or a row id, so `frame--0.jpg` is not something this app wrote, and
// a name the app cannot produce is a name the app does not delete. `.part` is included on purpose:
// a decode that died leaves one behind forever, and no reader ever looks for it.
const FRAME_NAME = /^frame-[A-Za-z0-9][A-Za-z0-9._-]*\.jpg(\.part)?$/;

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

// The frames a caption was written from are the cheapest thing in the data dir to lose: a clip
// that asks for a caption again simply decodes new ones. So unlike backups there is no `keep`
// floor and no "spare the newest copy" rule - a stale frame is a cache, not history. The age
// window is the one the owner already set for everything else (RETENTION_DAYS), because a second
// knob would only be a second thing to misunderstand, and a second scheduler would be a second
// thing to fail quietly.
function selectFramesToDelete(files, { now, retentionDays }) {
  const eligible = (files || []).filter((f) => {
    if (!f || typeof f.name !== 'string') return false;
    if (!FRAME_NAME.test(f.name)) return false;
    return Number.isFinite(Number(f.mtimeMs));
  });
  const cutoff = cutoffFor(now, retentionDays).getTime();
  return eligible.filter(f => Number(f.mtimeMs) <= cutoff).map(f => f.name);
}

// The destructive half, kept here so the daily pass in server.cjs stays three lines and this is
// the function a real-filesystem test can point at. It NEVER throws: a housekeeping job that
// took the backup prune and the log rotation down with it because one frame file was held open by
// Windows would be a worse bug than the pile it was trying to clear.
function pruneFramesDir({ dir, now = Date.now(), retentionDays = DEFAULTS.retentionDays } = {}) {
  const out = { deleted: 0, kept: 0, errors: [], absent: false, dir: String(dir || '') };
  if (typeof dir !== 'string' || !dir.trim()) { out.errors.push('no frame directory'); return out; }
  let names;
  try { names = fs.readdirSync(dir); } catch (e) {
    // A page that never asked for a caption has no frames folder at all. That is not a failure.
    if (e.code === 'ENOENT') { out.absent = true; return out; }
    out.errors.push(e.message);
    return out;
  }
  const files = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name));
      files.push({ name, mtimeMs: st.mtimeMs, size: st.size });
    } catch { /* vanished between the listing and the stat - nothing to age, nothing to delete */ }
  }
  const doomed = selectFramesToDelete(files, { now, retentionDays });
  const frames = files.filter(f => FRAME_NAME.test(f.name)).length;
  out.kept = Math.max(0, frames - doomed.length);
  for (const name of doomed) {
    // `name` came from readdirSync AND matched FRAME_NAME, which has no path separator in its
    // alphabet, so this join cannot reach outside `dir`. rmSync is not recursive: a directory
    // wearing a frame's name is refused rather than emptied.
    try { fs.rmSync(path.join(dir, name), { force: true }); out.deleted++; }
    catch (e) { out.errors.push(`${name}: ${e.message}`); }
  }
  return out;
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
  DEFAULTS, DAY_MS, MAX_RETENTION_DAYS, MIN_LOG_BYTES, BACKUP_NAME, FRAME_NAME,
  normalizeLimits, cutoffFor, selectBackupsToDelete, shouldRotateLog, rotatedName,
  pruneSql, retentionSql, selectFramesToDelete, pruneFramesDir,
};
