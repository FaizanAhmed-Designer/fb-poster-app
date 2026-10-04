const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const F = require('../frameExtract.cjs');

test('frame timestamps sample the clip, not its opening', () => {
  assert.deepEqual(F.frameTimestamps(30).map(t => Math.round(t * 100) / 100), [6, 15, 24]);
});

test('a very short clip gets one frame, not three inside itself', () => {
  assert.deepEqual(F.frameTimestamps(3), [1.5]);
  assert.deepEqual(F.frameTimestamps(0.5), [0.25]);
});

test('a long clip still never exceeds three frames, because images cost 2048 tokens each', () => {
  const t = F.frameTimestamps(600);
  assert.equal(t.length, 3);
  assert.ok(t.every(x => x >= 0 && x <= 600));
});

test('garbage durations produce no frames rather than NaN timestamps', () => {
  for (const bad of [0, -5, NaN, undefined, null, 'abc', Infinity]) {
    assert.deepEqual(F.frameTimestamps(bad), [], String(bad));
  }
});

test('frames are merged when two land within half a second of each other', () => {
  // a 4s clip: 0.8, 2.0, 3.2 - distinct. a 1.0s clip: 0.2,0.5,0.8 -> all within 0.5
  assert.equal(F.frameTimestamps(1).length, 1);
});

test('ffmpeg is looked for in the bundled dir before PATH, and never installed', () => {
  const dir = 'D:\\app';
  const found = F.locateBinaries({
    env: {}, platform: 'win32',
    existsSync: (p) => p === path.join(dir, 'tools', 'bin', 'ffmpeg.exe') || p === path.join(dir, 'tools', 'bin', 'ffprobe.exe'),
    which: () => null,
    resolveBase: () => dir,
  });
  assert.equal(found.ffmpeg, path.join(dir, 'tools', 'bin', 'ffmpeg.exe'));
  assert.ok(!found.reason);
});

test('an explicit FBPOSTER_FFMPEG wins over everything', () => {
  const found = F.locateBinaries({
    env: { FBPOSTER_FFMPEG: 'D:\\mine\\ffmpeg.exe', FBPOSTER_FFPROBE: 'D:\\mine\\ffprobe.exe' },
    existsSync: () => true, which: () => null, resolveBase: () => 'D:\\app',
  });
  assert.equal(found.ffmpeg, 'D:\\mine\\ffmpeg.exe');
  assert.equal(found.ffprobe, 'D:\\mine\\ffprobe.exe');
});

test('when ffmpeg cannot be found the answer names the places it looked', () => {
  const found = F.locateBinaries({ env: {}, existsSync: () => false, which: () => null, resolveBase: () => 'D:\\app' });
  assert.equal(found.ffmpeg, null);
  assert.match(found.reason, /ffmpeg/i);
  assert.match(found.reason, /tools.bin|D:\\app/i, 'the message must say where it looked');
});

test('extracting without ffmpeg returns a reason instead of throwing', async () => {
  const r = await F.extractFrames({ ffmpeg: null, filePath: 'C:\\x\\a.mp4', dir: 'C:\\tmp' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-ffmpeg');
});

test('a video that ffprobe cannot read is reported, not crashed on', async () => {
  const r = await F.extractFrames({
    ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir: 'C:\\tmp',
    runProbe: async () => { throw new Error('boom'); },
    runFfmpeg: async () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unreadable-video');
});

test('a decoded frame comes back with the data URL prefix Groq requires', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-'));
  try {
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'abc123',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => { fs.writeFileSync(outPath, Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])); },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files.length, 3);
    assert.match(r.files[0].dataUrl, /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
    assert.ok(r.files.every(f => fs.existsSync(f.path)));
    // cleanup is the caller's, but the file names must not collide between clips
    assert.match(r.files[0].path, /abc123/);
    for (const f of r.files) fs.unlinkSync(f.path);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
