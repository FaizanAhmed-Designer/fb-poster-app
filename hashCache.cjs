const crypto = require('crypto');
const path = require('path');

// A folder sync used to re-read every video in the folder from disk to hash it,
// which on a few hundred clips is minutes of I/O every five minutes. Content
// identity is what is being asked for, so it is cached against (size, mtime) -
// path-independent on purpose, because the rolling import renames every file in
// the folder each time one posts.
//
// size+mtime alone could collide: two different clips with the same byte length
// and the same timestamp would inherit each other's hash, which would either
// skip a video that should post or post a duplicate. So a hit is only honoured
// after the first block of the file is re-read and matches the stored head hash -
// about a millisecond of I/O instead of the whole file.

const MAX_ENTRIES = 5000;
const HEAD_BYTES = 1024 * 1024;

function cacheKey(stat) {
  return `${Number(stat && stat.size)}|${Math.round(Number(stat && stat.mtimeMs))}`;
}

function isEntry(e) {
  return !!e && typeof e === 'object'
    && Number.isFinite(Number(e.size)) && Number(e.size) >= 0
    && Number.isFinite(Number(e.mtime)) && Number(e.mtime) >= 0
    && typeof e.head === 'string' && e.head.length >= 8
    && typeof e.hash === 'string' && e.hash.length >= 8;
}

// 'hit' = trust entry.hash. 'miss' = read the file and recompute.
function decideHit({ entry, stat, head }) {
  if (!isEntry(entry)) return 'miss';
  if (!head) return 'miss';
  if (Number(entry.size) !== Number(stat.size)) return 'miss';
  if (Math.round(Number(entry.mtime)) !== Math.round(Number(stat.mtimeMs))) return 'miss';
  if (entry.head !== head) return 'miss';
  return 'hit';
}

function parseCacheFile(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) if (isEntry(v)) out[k] = v;
  return out;
}

// The cache is a speed-up, never a source of truth: it is capped so it cannot grow
// with a lifetime of imports, and it is dropped wholesale rather than trusted if it
// ever exceeds what was written.
function serializeCacheFile(map) {
  const entries = Object.entries(map).filter(([, v]) => isEntry(v));
  const kept = entries.length > MAX_ENTRIES ? entries.slice(entries.length - MAX_ENTRIES) : entries;
  return JSON.stringify(Object.fromEntries(kept));
}

function writeFileAtomic(file, text, fsImpl = require('fs')) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fsImpl.writeFileSync(tmp, text, 'utf8');
    fsImpl.renameSync(tmp, file);
  } catch (e) {
    try { fsImpl.rmSync(tmp, { force: true }); } catch { /* nothing else to clean */ }
    throw e;
  }
}

function readHead(fp, fsImpl = require('fs')) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const stream = fsImpl.createReadStream(fp, { start: 0, end: HEAD_BYTES - 1 });
    stream.on('data', d => h.update(d));
    stream.on('end', () => resolve(h.digest('hex')));
    stream.on('error', reject);
  });
}

// hashFull must produce the same digest the app already stores in queue.file_hash,
// or cached entries would never agree with rows written before this existed.
function createHashCache({
  file,
  hashFull,
  fs: fsImpl = require('fs'),
  enabled = true,
  log = () => {},
}) {
  let map = {};
  let dirty = false;
  let loaded = false;

  function load() {
    if (loaded || !enabled) return;
    loaded = true;
    try {
      map = parseCacheFile(fsImpl.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') log(`hash cache unreadable, starting empty (${e.message})`);
      map = {};
    }
  }

  function flush() {
    if (!enabled || !dirty) return;
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, serializeCacheFile(map), fsImpl);
      dirty = false;
    } catch (e) {
      log(`hash cache not saved (${e.message})`);
    }
  }

  async function get(fp, stat) {
    if (!enabled) return { hash: await hashFull(fp), fromCache: false };
    load();
    const key = cacheKey(stat);
    try {
      const head = await readHead(fp, fsImpl);
      if (decideHit({ entry: map[key], stat, head }) === 'hit') {
        return { hash: map[key].hash, fromCache: true };
      }
      const hash = await hashFull(fp);
      map[key] = { size: Number(stat.size), mtime: Math.round(Number(stat.mtimeMs)), head, hash };
      dirty = true;
      return { hash, fromCache: false };
    } catch (e) {
      // An unreadable file must not be answered from cache under any circumstances.
      map[key] && delete map[key];
      dirty = true;
      throw e;
    }
  }

  return { get, flush, cacheFilePath: file, enabled, size: () => Object.keys(map).length };
}

module.exports = {
  MAX_ENTRIES, HEAD_BYTES,
  cacheKey, decideHit, isEntry, parseCacheFile, serializeCacheFile, writeFileAtomic,
  readHead, createHashCache,
};
