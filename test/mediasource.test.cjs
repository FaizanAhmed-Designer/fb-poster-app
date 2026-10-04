// The byte source behind a Facebook upload. Local mode is the one that must not change,
// so its test is a recorded syscall trace rather than a behaviour description: if the
// abstraction makes different calls than fs.openSync/readSync/closeSync made before, the
// installed app is what breaks.
const test = require('node:test');
const assert = require('node:assert');
const { fileSource, rangeSource, sourceFor, rowProblem, isRemote } = require('../mediaSource.cjs');

const CHUNK = 8 * 1024 * 1024;

test('fileSource makes exactly the calls the old byte pump made', () => {
  const log = [];
  const fakeFs = {
    statSync: (p) => { log.push(['statSync', p]); return { size: 1234 }; },
    openSync: (p, m) => { log.push(['openSync', p, m]); return 42; },
    readSync: (fd, buf, off, len, pos) => { log.push(['readSync', fd, off, len, pos]); buf.fill(7); return len; },
    closeSync: (fd) => { log.push(['closeSync', fd]); },
  };
  const src = fileSource('D:\\videos\\a.mp4', fakeFs);
  assert.equal(src.size, 1234, 'size comes from statSync, before any HTTP call');
  assert.equal(src.kind, 'file');
  src.open();
  const b = src.read(8, 100);
  assert.ok(Buffer.isBuffer(b) && b.length === 100);
  src.close();
  assert.deepEqual(log, [
    ['statSync', 'D:\\videos\\a.mp4'],
    ['openSync', 'D:\\videos\\a.mp4', 'r'],
    ['readSync', 42, 0, 100, 8],
    ['closeSync', 42],
  ], 'same order, same positional arguments - the pump itself is unchanged');
});

test('fileSource reads a short tail as the short buffer, never a padded one', () => {
  // A 20-byte file asked for as 8 MB must yield 20 bytes: Content-Length and the offset
  // advance come from what was actually read, so a padded buffer would corrupt the reel.
  const fakeFs = {
    statSync: () => ({ size: 20 }),
    openSync: () => 1,
    readSync: (fd, buf, off, len) => { buf.fill(9, 0, 20); return 20; },
    closeSync: () => {},
  };
  const src = fileSource('x.mp4', fakeFs);
  src.open();
  assert.equal(src.read(0, CHUNK).length, 20);
});

test('fileSource refuses to read before open and closes its descriptor once', () => {
  const closed = [];
  const fakeFs = { statSync: () => ({ size: 5 }), openSync: () => 3, readSync: () => 5, closeSync: (h) => closed.push(h) };
  const src = fileSource('x.mp4', fakeFs);
  assert.throws(() => src.read(0, 1), /not open/i, 'a read with no descriptor must not reach fs');
  src.open();
  src.close();
  src.close();
  assert.deepEqual(closed, [3], 'double close must not close a recycled descriptor');
});

const reply = (spec) => async (url, opts) => {
  const headers = (opts && opts.headers) || {};
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(headers.Range || ''));
  if (!m) throw new Error('rangeSource must send a bytes=N-M header, sent: ' + JSON.stringify(headers));
  const [start, end] = [Number(m[1]), Number(m[2])];
  if (spec.ignoreRange) {
    return { status: 200, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(spec.total).buffer };
  }
  if (spec.notFound && start >= spec.notFound) {
    return { status: 416, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(0).buffer };
  }
  const got = Math.min(end, spec.total - 1) - start + 1;
  const body = new Uint8Array(got);
  for (let i = 0; i < got; i++) body[i] = (start + i) % 251;
  return {
    status: 206,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-range' ? `bytes ${start}-${start + got - 1}/${spec.total}` : String(spec.total)) },
    arrayBuffer: async () => body.buffer,
  };
};

test('rangeSource streams the same window from a remote asset as fs would', async () => {
  const src = rangeSource({ url: 'https://res.cloudinary.com/x/v1/reel.mp4', size: 1000, fetchFn: reply({ total: 1000 }) });
  assert.equal(src.kind, 'remote');
  src.open();
  const head = await src.read(0, 4);
  assert.equal(head.length, 4, 'a 4 byte window is 4 bytes');
  assert.equal(head[3], 3, 'and they are the bytes at 0..3, not the bytes at the head of the file');
  const mid = await src.read(990, 400);
  assert.equal(mid.length, 10, 'a read past the end returns the remainder, like a short fs read');
  assert.equal(mid[0], 990 % 251, 'starting at the offset that was asked for');
  src.close();
});

test('rangeSource refuses a server that ignores the Range header', async () => {
  // 200 + the whole file is the one answer that would silently upload 8 MB of the wrong
  // bytes: the first chunk would pass, the reel would be corrupt, Facebook would accept it.
  const src = rangeSource({ url: 'https://cdn/x.mp4', size: 5000, fetchFn: reply({ total: 5000, ignoreRange: true }) });
  src.open();
  await assert.rejects(() => src.read(0, 8), /206|range/i);
});

test('rangeSource refuses an asset whose length changed under us', async () => {
  // The declared size is what Facebook was told in the start phase. A total that disagrees
  // means the bytes we are streaming are not the bytes that were reserved.
  const src = rangeSource({ url: 'https://cdn/x.mp4', size: 1000, fetchFn: reply({ total: 999999 }) });
  src.open();
  await assert.rejects(() => src.read(0, 8), /size|length|changed|mismatch/i);
});

test('rangeSource refuses a range the server will not serve', async () => {
  const src = rangeSource({ url: 'https://cdn/x.mp4', size: 100, fetchFn: reply({ total: 100, notFound: 50 }) });
  src.open();
  await assert.rejects(() => src.read(60, 8), /416|unsatisfiable|past/i);
});

test('sourceFor picks the implementation from the row, which is the whole mode switch', () => {
  const fakeFs = { statSync: () => ({ size: 11 }), openSync: () => 1, readSync: () => 11, closeSync: () => {} };
  const local = sourceFor({ file_path: 'D:\\videos\\a.mp4', file_size: 11 }, { fs: fakeFs });
  assert.equal(local.kind, 'file', 'a desktop row is opened exactly as it is today');
  const hosted = sourceFor({ file_path: 'https://res.cloudinary.com/x/reel.mp4', file_size: 220 }, { fetchFn: reply({ total: 220 }) });
  assert.equal(hosted.kind, 'remote', 'a hosted row is streamed, never opened');
  assert.equal(hosted.size, 220, 'the size comes from the queue column, not a local stat');
});

test('rangeSource refuses input it cannot stream honestly', () => {
  assert.throws(() => rangeSource({ url: 'D:\\videos\\a.mp4', size: 10 }), /http/i);
  assert.throws(() => rangeSource({ url: 'https://cdn/x.mp4', size: 0 }), /size/i);
  assert.throws(() => rangeSource({ url: 'https://cdn/x.mp4', size: 'abc' }), /size/i);
});

test('rowProblem decides what the scheduler may conclude, without a disk for remote rows', () => {
  const exists = (p) => p === 'D:\\videos\\there.mp4';
  assert.equal(rowProblem({ file_path: 'D:\\videos\\there.mp4' }, exists), null);
  assert.equal(rowProblem({ file_path: 'D:\\videos\\gone.mp4' }, exists), 'video file not found',
    'a desktop row whose file moved is still the real answer it always gave');
  assert.equal(rowProblem({ file_path: '', }, exists), 'video file not found');

  // A hosted row must never be measured against the container filesystem: /data has no
  // video in it, so the old check parked every row with "the file is missing".
  const neverLook = () => { throw new Error('rowProblem looked at the disk for a remote row'); };
  assert.equal(rowProblem({ file_path: 'https://cdn/x.mp4', file_size: 500 }, neverLook), null);
  assert.match(String(rowProblem({ file_path: 'https://cdn/x.mp4', file_size: 0 }, neverLook)), /size/i);
  assert.match(String(rowProblem({ file_path: 'https://cdn/x.mp4' }, neverLook)), /size/i);
});

test('isRemote tells the two sources apart without touching the filesystem', () => {
  assert.equal(isRemote('https://res.cloudinary.com/a/b.mp4'), true);
  assert.equal(isRemote('http://cdn.example/x.mp4'), true);
  assert.equal(isRemote('D:\\videos\\reel.mp4'), false);
  assert.equal(isRemote('/data/uploads/reel.mp4'), false);
  assert.equal(isRemote(''), false);
  assert.equal(isRemote(null), false);
});
