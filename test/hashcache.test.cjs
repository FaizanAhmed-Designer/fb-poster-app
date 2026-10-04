const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cacheKey, decideHit, parseCacheFile, serializeCacheFile, MAX_ENTRIES } = require('../hashCache.cjs');

const STAT = { size: 1000, mtimeMs: 1700000000123 };
// Real digests: the entry guard rejects short garbage so a corrupt file cannot
// masquerade as a cache hit.
const HEAD = 'a'.repeat(64);
const FULL = 'b'.repeat(64);
const ENTRY = { size: 1000, mtime: 1700000000123, head: HEAD, hash: FULL };

test('the key ignores the path, because a rolling folder renames every file', () => {
  assert.equal(cacheKey(STAT), '1000|1700000000123');
  assert.equal(cacheKey({ size: 1000, mtimeMs: 1700000000123 }), cacheKey(STAT));
});

test('an unchanged file with a matching first-block hash is a hit', () => {
  assert.equal(decideHit({ entry: ENTRY, stat: STAT, head: HEAD }), 'hit');
});

test('a rewritten file misses even when the path is the same', () => {
  assert.equal(decideHit({ entry: ENTRY, stat: { ...STAT, mtimeMs: STAT.mtimeMs + 1 }, head: HEAD }), 'miss');
  assert.equal(decideHit({ entry: ENTRY, stat: { ...STAT, size: 999 }, head: HEAD }), 'miss');
});

test('no entry at all is a miss', () => {
  assert.equal(decideHit({ entry: undefined, stat: STAT, head: HEAD }), 'miss');
  assert.equal(decideHit({ entry: null, stat: STAT }), 'miss');
});

// The whole point is to skip re-reading gigabytes, so a size+mtime match alone is
// not trusted: a different file with the same size and timestamp must not inherit
// another file's content hash, or a duplicate could be posted, or a real one skipped.
test('a size+mtime collision with different content is refused', () => {
  assert.equal(decideHit({ entry: ENTRY, stat: STAT, head: 'c'.repeat(64) }), 'miss');
});

test('a missing head hash is not trusted', () => {
  assert.equal(decideHit({ entry: { ...ENTRY, head: '' }, stat: STAT, head: HEAD }), 'miss');
  assert.equal(decideHit({ entry: ENTRY, stat: STAT, head: null }), 'miss');
});

test('the cache file survives a restart, and a corrupt one is discarded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbhash-'));
  const f = path.join(dir, 'hashes.json');
  const entries = { '1000|1700000000123': ENTRY };
  fs.writeFileSync(f, serializeCacheFile(entries), 'utf8');
  assert.deepEqual(parseCacheFile(fs.readFileSync(f, 'utf8')), entries);

  fs.writeFileSync(f, '{not json', 'utf8');
  assert.deepEqual(parseCacheFile(fs.readFileSync(f, 'utf8')), {});
  fs.writeFileSync(f, '[1,2,3]', 'utf8');
  assert.deepEqual(parseCacheFile(fs.readFileSync(f, 'utf8')), {}, 'an array is not a map');
  fs.writeFileSync(f, '"a string"', 'utf8');
  assert.deepEqual(parseCacheFile(fs.readFileSync(f, 'utf8')), {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only well-formed entries are kept when reading, and stale ones are dropped when writing', () => {
  const raw = JSON.stringify({
    good: { size: 1, mtime: 2, head: HEAD, hash: FULL },
    nohash: { size: 1, mtime: 2, head: HEAD },
    negative: { size: -5, mtime: 2, head: HEAD, hash: FULL },
    wrongTypes: { size: 'big', mtime: 'soon', head: 1, hash: 2 },
    tooShort: { size: 1, mtime: 2, head: 'ab', hash: 'cd' },
  });
  const parsed = parseCacheFile(raw);
  assert.deepEqual(Object.keys(parsed), ['good']);

  const many = {};
  for (let i = 0; i < MAX_ENTRIES + 500; i++) many[`${i}|${i}`] = { size: i, mtime: i, head: HEAD, hash: FULL };
  const written = JSON.parse(serializeCacheFile(many));
  assert.ok(Object.keys(written).length <= MAX_ENTRIES, `cache file grew to ${Object.keys(written).length}`);
});

test('a write never leaves a half-written cache behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbhash-'));
  const f = path.join(dir, 'hashes.json');
  fs.writeFileSync(f, 'PREEXISTING GARBAGE', 'utf8');
  const { writeFileAtomic } = require('../hashCache.cjs');
  writeFileAtomic(f, serializeCacheFile({ k: ENTRY }), fs);
  assert.equal(fs.readFileSync(f, 'utf8'), serializeCacheFile({ k: ENTRY }));
  assert.deepEqual(fs.readdirSync(dir).filter(n => n !== 'hashes.json'), [], 'temp file must be cleaned up');
  fs.rmSync(dir, { recursive: true, force: true });
});

// The claim of the whole cache is I/O, not dictionary behaviour: build it over real
// files and count how often the expensive full read happens.
test('a real file is fully hashed once, then served from cache across a rename', async () => {
  const { createHashCache } = require('../hashCache.cjs');
  const crypto = require('crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbhash-io-'));
  const cacheFile = path.join(dir, 'hashes.json');
  const video = path.join(dir, 'raw-001.mp4');
  fs.writeFileSync(video, Buffer.concat([Buffer.alloc(1024 * 1024, 7), Buffer.from('tail-of-the-clip')]));

  let fullReads = 0;
  const hashFull = async (fp) => { fullReads++; return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex'); };
  const cache = createHashCache({ file: cacheFile, hashFull });

  const s1 = fs.statSync(video);
  const a = await cache.get(video, s1);
  assert.equal(fullReads, 1, 'first sight must read the file');
  assert.equal(a.fromCache, false);

  const s2 = fs.statSync(video);
  const b = await cache.get(video, s2);
  assert.equal(b.hash, a.hash, 'same content must produce the same digest');
  assert.equal(b.fromCache, true, 'second sight must not re-read the whole file');
  assert.equal(fullReads, 1, `expected no extra full read, got ${fullReads}`);

  // This is the rolling-import case: the folder is renamed after every post.
  const renamed = path.join(dir, 'video-1.mp4');
  fs.renameSync(video, renamed);
  const c = await cache.get(renamed, fs.statSync(renamed));
  assert.equal(c.fromCache, true, 'a rename must not cost a gigabyte re-read');
  assert.equal(c.hash, a.hash);

  // Rewriting content in place must never be answered from cache.
  fs.writeFileSync(renamed, Buffer.concat([Buffer.alloc(1024 * 1024, 9), Buffer.from('different-tail')]));
  const d = await cache.get(renamed, fs.statSync(renamed));
  assert.equal(d.fromCache, false, 'changed content must be re-hashed');
  assert.notEqual(d.hash, a.hash);
  assert.equal(fullReads, 2);

  // And the cache must survive a restart, because the point is to skip work next
  // time the app starts, not just within one process. flush() is the caller's job -
  // the app calls it at the end of every import pass and again on shutdown.
  cache.flush();
  const reopened = createHashCache({ file: cacheFile, hashFull });
  const e = await reopened.get(renamed, fs.statSync(renamed));
  assert.equal(e.fromCache, true, 'the on-disk cache must be reused after a restart');
  assert.equal(e.hash, d.hash);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a disabled cache always reads the file', async () => {
  const { createHashCache } = require('../hashCache.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbhash-off-'));
  const f = path.join(dir, 'x.mp4');
  fs.writeFileSync(f, 'content');
  let reads = 0;
  const cache = createHashCache({ file: path.join(dir, 'h.json'), hashFull: async () => { reads++; return 'x'.repeat(64); }, enabled: false });
  await cache.get(f, fs.statSync(f));
  await cache.get(f, fs.statSync(f));
  assert.equal(reads, 2, 'FBPOSTER_HASH_CACHE=0 must fall back to hashing every time');
  assert.ok(!fs.existsSync(path.join(dir, 'h.json')), 'a disabled cache must not write anything');
  fs.rmSync(dir, { recursive: true, force: true });
});
