const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { resolveFileExistence, classifyQueueHealth } = require('../queueHealth.cjs');

// Builds a fake fs: `dirs` maps a directory to the names actually on disk.
// A null value means readdirSync throws (directory gone / unreadable).
function fakeFs(dirs, opts = {}) {
  const calls = { readdir: [], existsSync: [] };
  return {
    calls,
    readdirSync(dir) {
      calls.readdir.push(dir);
      if (!(dir in dirs)) throw new Error('ENOENT: no such file or directory');
      const v = dirs[dir];
      if (v === null) throw new Error('EACCES: permission denied');
      return v.slice();
    },
    existsSync(p) {
      calls.existsSync.push(p);
      if (opts.existsSync) return opts.existsSync(p);
      const dir = path.dirname(p), base = path.basename(p).toLowerCase();
      const v = dirs[dir];
      return Array.isArray(v) && v.some(n => n.toLowerCase() === base);
    },
  };
}

test('resolveFileExistence: one readdir per directory, not per file', () => {
  const D = 'C:\\videos\\batch';
  const rows = [1, 2, 3].map(i => ({ file_path: `${D}\\video-${i}.mp4` }));
  rows.push({ file_path: 'E:\\other\\a.mp4' });
  const fs = fakeFs({ [D]: ['video-1.mp4', 'video-2.mp4', 'video-3.mp4'], 'E:\\other': ['a.mp4'] });
  const existing = resolveFileExistence(rows, fs);
  assert.strictEqual(existing.size, 4);
  assert.strictEqual(fs.calls.readdir.length, 2, 'readdir must run once per distinct directory');
  assert.deepStrictEqual(fs.calls.existsSync, [], 'must not stat per file when readdir succeeded');
});

test('resolveFileExistence: matches names case-insensitively on Windows', () => {
  const D = 'D:\\v';
  const fs = fakeFs({ [D]: ['VIDEO-1.MP4'] });
  const existing = resolveFileExistence([{ file_path: `${D}\\video-1.mp4` }], fs);
  assert.ok(existing.has(`${D}\\video-1.mp4`), 'case difference must not read as a missing file');
});

test('resolveFileExistence: reports only the files that are present', () => {
  const D = 'D:\\v';
  const fs = fakeFs({ [D]: ['here.mp4'] });
  const gone = 'C:\\Users\\Faizan ahmed\\Downloads\\x\\video-9.mp4';
  const existing = resolveFileExistence([{ file_path: `${D}\\here.mp4` }, { file_path: gone }], fs);
  assert.deepStrictEqual([...existing], [`${D}\\here.mp4`]);
});

test('resolveFileExistence: falls back to existsSync when a directory cannot be listed', () => {
  const D = 'D:\\locked';
  const fs = fakeFs({ [D]: null }, { existsSync: p => p.endsWith('ok.mp4') });
  const existing = resolveFileExistence(
    [{ file_path: `${D}\\ok.mp4` }, { file_path: `${D}\\nope.mp4` }], fs);
  assert.deepStrictEqual([...existing], [`${D}\\ok.mp4`]);
  assert.strictEqual(fs.calls.existsSync.length, 2, 'each file in an unlistable dir is checked individually');
});

test('resolveFileExistence: ignores rows without a path', () => {
  const fs = fakeFs({});
  assert.strictEqual(resolveFileExistence([{ file_path: null }, { file_path: '' }], fs).size, 0);
  assert.strictEqual(fs.calls.readdir.length, 0);
});

const R = (over = {}) => ({ id: 'r', status: 'queued', file_path: 'D:\\v\\a.mp4', scheduled_for: '2026-10-02T12:00:00Z', ...over });

test('classifyQueueHealth: rejects rows with no status instead of silently skipping them', () => {
  // Regression: the health endpoint once selected id/file_path/scheduled_for
  // without status, so every row was skipped and the banner reported all-clear
  // for 247 unpostable videos. A missing status must be loud, never benign.
  assert.throws(
    () => classifyQueueHealth({ rows: [{ id: 'r', file_path: 'D:\\v\\a.mp4', scheduled_for: null }], existing: new Set(), pageConnected: true }),
    /status/i);
});

test('classifyQueueHealth: empty queue is neither ready nor blocked', () => {
  const h = classifyQueueHealth({ rows: [], existing: new Set(), pageConnected: true });
  assert.deepStrictEqual(
    { total: h.total, ready: h.ready, noTime: h.noTime, missing: h.missing, ok: h.ok },
    { total: 0, ready: 0, noTime: 0, missing: 0, ok: true });
});

test('classifyQueueHealth: a scheduled row whose file is present is ready', () => {
  const rows = [R(), R({ id: 'b', file_path: 'D:\\v\\b.mp4' })];
  const h = classifyQueueHealth({ rows, existing: new Set(['D:\\v\\a.mp4']), pageConnected: true });
  assert.strictEqual(h.ready, 1, 'the row with a present file is ready');
  assert.strictEqual(h.missing, 1, 'the row with an absent file is blocked');
  assert.strictEqual(h.ok, false, 'a missing file must not report all-clear');
});

test('classifyQueueHealth: unscheduled rows are counted separately from missing files', () => {
  const rows = [R({ scheduled_for: null }), R({ id: 'b' })];
  const h = classifyQueueHealth({ rows, existing: new Set(['D:\\v\\a.mp4']), pageConnected: true });
  assert.strictEqual(h.noTime, 1);
  assert.strictEqual(h.missing, 0);
});

test('classifyQueueHealth: a missing file outranks a missing time, and buckets stay exclusive', () => {
  // One row blocked two ways must land in exactly one bucket so counts sum to total.
  const rows = [R({ scheduled_for: null, file_path: 'C:\\gone\\a.mp4' })];
  const h = classifyQueueHealth({ rows, existing: new Set(), pageConnected: true });
  assert.strictEqual(h.missing, 1);
  assert.strictEqual(h.noTime, 0);
  assert.strictEqual(h.ready, 0);
  assert.strictEqual(h.ready + h.noTime + h.missing, h.total);
});

test('classifyQueueHealth: processing rows are in flight, not blocked', () => {
  const rows = [R({ status: 'processing' }), R({ status: 'posted', file_path: 'C:\\gone\\b.mp4' })];
  const h = classifyQueueHealth({ rows, existing: new Set(), pageConnected: true });
  assert.strictEqual(h.total, 0, 'only queued rows are part of the pre-flight check');
});

test('classifyQueueHealth: a page with no connected token blocks everything', () => {
  const rows = [R()];
  const h = classifyQueueHealth({ rows, existing: new Set(['D:\\v\\a.mp4']), pageConnected: false });
  assert.strictEqual(h.ok, false);
  assert.ok(h.blockers.includes('token'), 'token must be named as a blocker');
});

test('classifyQueueHealth: all-clear when everything is scheduled and present', () => {
  const rows = [R(), R({ id: 'b', file_path: 'D:\\v\\b.mp4' })];
  const h = classifyQueueHealth({ rows, existing: new Set(['D:\\v\\a.mp4', 'D:\\v\\b.mp4']), pageConnected: true });
  assert.strictEqual(h.ok, true);
  assert.strictEqual(h.ready, 2);
  assert.deepStrictEqual(h.blockers, []);
});
