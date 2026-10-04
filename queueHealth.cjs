const path = require('path');
const { isRemote } = require('./mediaSource.cjs');

// Maps queued rows to the set of file_paths that are actually on disk, reading
// each directory once instead of stat-ing every file. Windows paths collide
// case-insensitively, so names are compared lower-cased. A directory that
// cannot be listed falls back to per-file checks; if those fail too the file
// counts as missing.
//
// A stored asset is never looked at on disk: path.dirname() of a URL is a hostname, the
// listing fails, and every hosted row would be reported as "N video files missing" on a
// page that has nothing wrong with it. Reachability of the URL is the scheduler's problem
// at post time, not this health check's.
function resolveFileExistence(rows, fs = require('fs')) {
  const byDir = new Map();
  const existing = new Set();
  for (const r of rows) {
    const p = r.file_path;
    if (!p) continue;
    if (isRemote(p)) { existing.add(p); continue; }
    const dir = path.dirname(p);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(p);
  }

  for (const [dir, paths] of byDir) {
    let names = null;
    try {
      names = new Set(fs.readdirSync(dir).map(n => String(n).toLowerCase()));
    } catch {
      names = null;
    }
    for (const p of paths) {
      if (names) {
        if (names.has(path.basename(p).toLowerCase())) existing.add(p);
      } else {
        try {
          if (fs.existsSync(p)) existing.add(p);
        } catch { /* unreadable path counts as missing */ }
      }
    }
  }
  return existing;
}

// Buckets queued rows so the user can see why a page will not post. Each row
// lands in exactly one bucket, so ready + noTime + missing === total. A missing
// file outranks a missing time: re-scheduling cannot fix an absent video.
function classifyQueueHealth({ rows, existing, pageConnected }) {
  for (const r of rows) {
    if (typeof r.status !== 'string') {
      throw new TypeError('classifyQueueHealth: every row must carry a status (select it in the query)');
    }
  }
  const health = { total: 0, ready: 0, noTime: 0, missing: 0, blockers: [] };
  for (const r of rows) {
    if (r.status !== 'queued') continue;
    health.total++;
    if (!existing.has(r.file_path)) health.missing++;
    else if (!r.scheduled_for) health.noTime++;
    else health.ready++;
  }
  if (!pageConnected) health.blockers.push('token');
  if (health.missing) health.blockers.push('files');
  if (health.noTime) health.blockers.push('schedule');
  health.ok = health.blockers.length === 0;
  return health;
}

module.exports = { resolveFileExistence, classifyQueueHealth };
