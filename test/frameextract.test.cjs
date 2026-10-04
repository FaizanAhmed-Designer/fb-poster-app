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

// What this proves is the SHORT-CLIP COLLAPSE: below SHORT_CLIP_S the sampler returns one
// midpoint frame, so `frameTimestamps(1).length` is 1.
// It is NOT a test of the MIN_GAP_S merge loop or the `merged.length > 3` slice at
// frameExtract.cjs:53-55, and no duration can ever reach them: the three fixed fractions are
// 0.3*d apart, which only meets the 0.5s gap at d >= 4s - and d < 4s has already returned the
// single frame. Those two branches are unreachable for the current sampler (removing both lines
// keeps the suite green), and are kept on purpose as the guard a future sampler with more
// fractions would need. See also the report's "dead defensive code" note.
test('a clip shorter than SHORT_CLIP_S collapses to one midpoint frame', () => {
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

// ---------------------------------------------------------------------------
// Round 1 review fixes. Every test below FAILS against the pre-review module;
// the finding it protects is in the name. Still hermetic: no binary is exec'd,
// no database, no network - only temp dirs the test cleans up itself.
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const DATA_PREFIX = 'data:image/jpeg;base64,';
// A stand-in for a decoded frame. The brief's fixture is an 8-byte PNG-magic buffer, so
// nothing here inspects image structure - only sizes and payloads.
const frameBytes = (n = 1200) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n)]);
const withTempDir = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fxtest-'));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
};
// Exactly the shape Node's promisified execFile rejects with when ffprobe exits non-zero:
// stderr is a property AND is appended to the message.
const ffprobeFailed = (filePath, why, code = 1) => Object.assign(
  new Error(`Command failed: ffprobe -v error ... ${filePath}\n${filePath}: ${why}`),
  { stderr: `${filePath}: ${why}`, code },
);

test('a leftover truncated frame is re-decoded instead of trusted (Important 1)', async () => {
  await withTempDir(async (dir) => {
    // 6 bytes of JPEG header and nothing else - what a killed ffmpeg leaves behind.
    const leftover = path.join(dir, 'frame-TRUNCATEDKEY-0.jpg');
    fs.writeFileSync(leftover, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04]));
    const good = frameBytes();
    let decodes = 0;
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'TRUNCATEDKEY',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => { decodes++; fs.writeFileSync(outPath, good); },
    });
    assert.equal(decodes, 3, 'a truncated leftover must be re-decoded, not handed to the vision model');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files.length, 3);
    assert.equal(fs.readFileSync(leftover).length, good.length, 'the corrupt bytes are still on disk');
    assert.equal(Buffer.from(r.files[0].dataUrl.slice(DATA_PREFIX.length), 'base64').length, good.length);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'no .part residue');
  });
});

test('a decode killed mid-write poisons nothing: no file at the frame path, and the next run re-decodes (Important 1)', async () => {
  await withTempDir(async (dir) => {
    const final0 = path.join(dir, 'frame-KILLEDKEY-0.jpg');
    const good = frameBytes();
    let attempts = 0;
    // First call stands in for the routine 30s ffmpeg timeout on a machine that just woke up:
    // it writes some bytes, then dies.
    const runner = async ({ outPath }) => {
      attempts++;
      if (attempts === 1) { fs.writeFileSync(outPath, Buffer.from([0xff, 0xd8, 0xff])); throw new Error('killed: timeout of 30000ms exceeded'); }
      fs.writeFileSync(outPath, good);
    };
    const first = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'KILLEDKEY',
      runProbe: async () => ({ duration: 10 }), runFfmpeg: runner,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.files.length, 2, 'the two frames that survived still describe the clip');
    assert.equal(fs.existsSync(final0), false, 'a partial frame must never reach the final path');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'the .part file must be cleaned up');

    const second = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'KILLEDKEY',
      runProbe: async () => ({ duration: 10 }), runFfmpeg: runner,
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.files.length, 3, 'the crashed clip is decodable on the next run, forever-poisoning is the bug');
    assert.equal(second.files[0].bytes, good.length);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'no .part residue');
  });
});

test('a complete frame already on disk is still reused, so a clip is never decoded twice (Important 1 must not cost the optimisation)', async () => {
  await withTempDir(async (dir) => {
    let decodes = 0;
    const args = () => ({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'REUSEKEY',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => { decodes++; fs.writeFileSync(outPath, frameBytes()); },
    });
    const first = await F.extractFrames(args());
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(decodes, 3);
    const second = await F.extractFrames(args());
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.files.length, 3);
    assert.equal(decodes, 3, 're-running captions on the same clip must not decode the video again');
    assert.deepEqual(second.files.map((f) => f.bytes), first.files.map((f) => f.bytes));
  });
});

test('when the probe says the file is gone the answer is missing-file and nothing is decoded (Important 2)', async () => {
  await withTempDir(async (dir) => {
    const gone = 'C:\\x\\gone.mp4'; // never consulted against the real disk - the probe says it
    let decoded = 0;
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: gone, dir, key: 'GONEKEY',
      runProbe: async () => { throw ffprobeFailed(gone, 'No such file or directory'); },
      runFfmpeg: async () => { decoded++; },
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'missing-file', JSON.stringify(r));
    assert.equal(decoded, 0);
    assert.match(r.note, /No such file or directory/, 'the owner needs the real words, not a bare code');
  });
});

test('a caller that wraps the probe in a retry shim still gets missing-file, not unreadable-video (Important 2)', async () => {
  await withTempDir(async (dir) => {
    const gone = 'C:\\x\\gone.mp4';
    // Any logging or retry wrapper around the probe is a DIFFERENT function object. If the
    // missing-file decision depends on runner identity, every deleted clip silently becomes
    // 'unreadable-video' and the owner is told their video file is broken when it is missing.
    const inner = async () => { throw ffprobeFailed(gone, 'No such file or directory'); };
    const retryShim = async (opts) => { try { return await inner(opts); } catch (err) { return await inner(opts); } };
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: gone, dir, key: 'SHIMKEY',
      runProbe: retryShim, runFfmpeg: async () => {},
    });
    assert.equal(r.reason, 'missing-file', JSON.stringify(r));
  });
});

test('a probe error that is NOT "gone" stays unreadable-video (Important 2 must not swallow the other reason)', async () => {
  await withTempDir(async (dir) => {
    const bad = 'C:\\x\\corrupt.mp4';
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: bad, dir, key: 'CORRUPTKEY',
      runProbe: async () => { throw ffprobeFailed(bad, 'Invalid data found when processing input'); },
      runFfmpeg: async () => {},
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unreadable-video', JSON.stringify(r));
  });
});

test('the no-ffmpeg answer names the binary and carries the searched folders (Important 3)', async () => {
  // Task 5 calls extractFrames({...bins}), so locateBinaries' own reason arrives as `reason`.
  const r = await F.extractFrames({
    ffmpeg: 'D:\\app\\tools\\bin\\ffmpeg.exe', ffprobe: null,
    reason: 'Could not find ffprobe - looked in: D:\\app\\tools\\bin\\ffprobe.exe, ffprobe on PATH',
    filePath: 'C:\\x\\a.mp4', dir: 'C:\\tmp',
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-ffmpeg');
  assert.match(r.note, /ffprobe/, 'which binary is missing must be said out loud');
  assert.match(r.note, /tools.bin|on PATH/i, 'Task 5 shows out.detail = fr.note, so the searched folders must be in it');

  const bare = await F.extractFrames({ ffmpeg: null, ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir: 'C:\\tmp' });
  assert.equal(bare.reason, 'no-ffmpeg');
  assert.match(bare.note, /ffmpeg/, 'a caller that passed nothing still gets a named binary');
});

test('the unreadable-video answer carries what ffprobe actually said (Important 3)', async () => {
  await withTempDir(async (dir) => {
    const bad = 'C:\\x\\weird.mp4';
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: bad, dir, key: 'WORDSKEY',
      runProbe: async () => { throw ffprobeFailed(bad, 'Permission denied'); },
      runFfmpeg: async () => {},
    });
    assert.equal(r.reason, 'unreadable-video');
    assert.match(r.note, /Permission denied/, 'the caught error text, never a blank note');
  });
});

test('a duration ffprobe cannot read is reported with the value that failed (Important 3)', async () => {
  await withTempDir(async (dir) => {
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'NANDURKEY',
      runProbe: async () => ({ duration: Number('abc') }),
      runFfmpeg: async () => {},
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unreadable-video');
    assert.match(r.note, /duration/i, 'the caller is told the probe returned a duration that yields no frame');
  });
});

test('the no-frames answer says how many frames were attempted and why they failed (Important 3)', async () => {
  await withTempDir(async (dir) => {
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'NOFRAMESKEY',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async () => { throw new Error('ffmpeg exited with code 3221225477'); },
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-frames');
    assert.match(r.note, /3/, 'how many stamps were attempted');
    assert.match(r.note, /ffmpeg exited/, 'the real error text, not an empty note');
  });
});

test('the decoder is handed a .part name, never the frame path (Important 1: a killed process never reaches the cleanup)', async () => {
  await withTempDir(async (dir) => {
    const asked = [];
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'PROTOCOL',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => { asked.push(outPath); fs.writeFileSync(outPath, frameBytes()); },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(asked.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.ok(asked[i].endsWith('.part'), `ffmpeg was told to write the final frame path ${path.basename(asked[i])} - a power loss there leaves a half frame that the next run reads as a picture`);
      assert.notEqual(asked[i], r.files[i].path, 'the decode target and the published frame path are different files');
      assert.match(r.files[i].path, /\.jpg$/, 'the frame path itself stays a .jpg');
    }
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'the .part name is renamed away, not left beside the frame');
  });
});

test('a caller that forgot the directory gets an answer, not a rejected promise (Important 4)', async () => {
  const r = await F.extractFrames({
    ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', key: 'NODIRKEY',
    runProbe: async () => ({ duration: 10 }),
    runFfmpeg: async ({ outPath }) => fs.writeFileSync(outPath, frameBytes()),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-frames');
  assert.equal(r.note, 'no frame directory');
  assert.deepEqual(r.files, []);

  const blank = await F.extractFrames({
    ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir: '   ', key: 'BLANKKEY',
    runProbe: async () => ({ duration: 10 }), runFfmpeg: async () => {},
  });
  assert.equal(blank.reason, 'no-frames', 'a whitespace dir is the same mistake');
});

test('a non-string key still resolves and still names the frames (Important 4)', async () => {
  await withTempDir(async (dir) => {
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 1234567890123,
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => fs.writeFileSync(outPath, frameBytes()),
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files.length, 3);
    assert.match(r.files[0].path, /123456789012/, 'String(key) is what the frame name carries');
    for (const f of r.files) fs.unlinkSync(f.path);

    // A key that cannot be stringified at all is still not allowed to reject.
    const weird = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: Object.create(null),
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => fs.writeFileSync(outPath, frameBytes()),
    });
    assert.equal(weird.ok, true, JSON.stringify(weird));
    for (const f of weird.files) fs.unlinkSync(f.path);
  });
});

test('both injected runners are called with one options object, never positionally (Minor 7)', async () => {
  await withTempDir(async (dir) => {
    let probeArg = null;
    const ffArgs = [];
    const r = await F.extractFrames({
      ffmpeg: 'BIN-ffmpeg', ffprobe: 'BIN-ffprobe', filePath: 'VID.mp4', dir, key: 'SHAPEKEY',
      runProbe: async (opts) => { probeArg = opts; return { duration: 6 }; },
      runFfmpeg: async (opts) => { ffArgs.push(opts); fs.writeFileSync(opts.outPath, frameBytes()); },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(probeArg, { ffprobe: 'BIN-ffprobe', filePath: 'VID.mp4' });
    assert.equal(ffArgs.length, 3);
    assert.deepEqual(Object.keys(ffArgs[0]).sort(), ['at', 'ffmpeg', 'filePath', 'outPath']);
    assert.equal(ffArgs[0].ffmpeg, 'BIN-ffmpeg');
    assert.equal(ffArgs[0].filePath, 'VID.mp4');
  });
});

test('bytes is the length of the payload that was actually read, not of a separate stat (Minor 8)', async () => {
  await withTempDir(async (dir) => {
    const good = frameBytes(1234);
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'ONEREADKEY',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => fs.writeFileSync(outPath, good),
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    for (const f of r.files) {
      assert.equal(f.bytes, good.length);
      assert.equal(Buffer.from(f.dataUrl.slice(DATA_PREFIX.length), 'base64').length, f.bytes, 'one read, one truth');
    }
  });
});

test('the PATH fallback honours the platform and env it was given, not the machine it runs on (Minor 11)', () => {
  // No `which` override: this exercises the module's own defaultWhich. The expected paths are
  // built with the same path module, so the assertions hold whatever the host is.
  const onWindows = F.locateBinaries({
    env: { PATH: 'Q:\\fake-bin-dir' }, platform: 'win32',
    existsSync: (p) => p === path.join('Q:\\fake-bin-dir', 'ffmpeg.exe') || p === path.join('Q:\\fake-bin-dir', 'ffprobe.exe'),
    resolveBase: () => 'Q:\\no-bundle-here',
  });
  assert.equal(onWindows.ffmpeg, path.join('Q:\\fake-bin-dir', 'ffmpeg.exe'), 'the injected platform decides the .exe');
  assert.equal(onWindows.ffprobe, path.join('Q:\\fake-bin-dir', 'ffprobe.exe'));
  assert.ok(!onWindows.reason);

  const onLinux = F.locateBinaries({
    env: { PATH: '/opt/fake-bin' }, platform: 'linux',
    existsSync: (p) => p === path.join('/opt/fake-bin', 'ffmpeg') || p === path.join('/opt/fake-bin', 'ffprobe'),
    resolveBase: () => '/no-bundle-here',
  });
  assert.equal(onLinux.ffmpeg, path.join('/opt/fake-bin', 'ffmpeg'), 'an injected linux platform must not borrow the host .exe');
  assert.equal(onLinux.ffprobe, path.join('/opt/fake-bin', 'ffprobe'));
});

// ---------------------------------------------------------------- Task 5 carried fixes.
// Both are contract fixes, and the contract belongs to the caller: captionCompose.cjs hands
// `extractFrames` to its `deps.frames` seam and treats a rejection as impossible, and it
// routes `missing-file` into the queue as "this clip is not on disk". A resolves-always module
// that mis-classifies is worse than one that throws, so both are pinned here.

test('a throw nobody can stringify still resolves, because resolves-always is the contract (Task 5 fix 1)', async () => {
  await withTempDir(async (dir) => {
    // Object.create(null) has no toString and no valueOf: `String(err)` inside the catch
    // threw, and the promise the whole caption path depends on rejected.
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'NULLPROBE',
      runProbe: async () => { throw Object.create(null); },
      runFfmpeg: async () => {},
    });
    assert.equal(r.ok, false, 'resolves, never rejects');
    assert.equal(r.reason, 'unreadable-video');
    assert.equal(r.note, 'the video could not be read', 'with no words to show, the standing sentence is shown');
  });
});

test('a decoder throw nobody can stringify resolves as no-frames and leaves nothing behind (Task 5 fix 1)', async () => {
  await withTempDir(async (dir) => {
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'NULLDECODE',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async () => { throw Object.create(null); },
    });
    assert.equal(r.ok, false, 'resolves, never rejects');
    assert.equal(r.reason, 'no-frames');
    assert.deepEqual(fs.readdirSync(dir), [], 'a failed decode leaves no half file at the frame path');
  });
});

test('a clip whose PATH contains "no such file" is not reported as missing (Task 5 fix 2)', async () => {
  await withTempDir(async (dir) => {
    // The echoed command line and the tool's own sentence both embed the caller's path, so an
    // unanchored "no such file" test classified EVERY probe failure on such a clip as
    // missing-file: the owner is told the file is gone when it is there and corrupt.
    const tricky = 'D:\\Videos\\no such file or directory\\clip.mp4';
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: tricky, dir, key: 'TRICKYPATH',
      runProbe: async () => { throw ffprobeFailed(tricky, 'Invalid data found when processing input'); },
      runFfmpeg: async () => {},
    });
    assert.equal(r.reason, 'unreadable-video', JSON.stringify(r));
    assert.match(r.note, /Invalid data found/, 'and the real sentence is still what the owner reads');
  });
});

test('the absent-file decision reads the tool sentence, and survives a shim that drops stderr (Task 5 fix 2)', async () => {
  await withTempDir(async (dir) => {
    const tricky = 'D:\\Videos\\no such file or directory\\clip.mp4';
    // A retry/logging shim commonly keeps `message` and discards `stderr`, so the message
    // fallback has to classify the same way the stderr does.
    const messageOnly = (why) => new Error(`Command failed: ffprobe -v error -show_entries format=duration -of json ${tricky}\n${tricky}: ${why}`);
    const corrupt = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: tricky, dir, key: 'MSGONLYBAD',
      runProbe: async () => { throw messageOnly('Invalid data found when processing input'); },
      runFfmpeg: async () => {},
    });
    assert.equal(corrupt.reason, 'unreadable-video', JSON.stringify(corrupt));

    const gone = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: tricky, dir, key: 'MSGONLYGONE',
      runProbe: async () => { throw messageOnly('No such file or directory'); },
      runFfmpeg: async () => {},
    });
    assert.equal(gone.reason, 'missing-file', 'the phrase in its own position still means gone');
  });
});

test('a missing clip on a long path is still missing-file (Task 5 fix 2)', async () => {
  await withTempDir(async (dir) => {
    // The owner-facing note is capped at 300 characters, and a deeply nested Windows path reaches
    // that cap before the tool's sentence ends. Classifying from the capped note therefore
    // reported "unreadable-video" for a file that simply is not there - the owner would be told
    // their video is broken when the honest sentence is "I cannot find it".
    const deep = `D:\\Users\\fixii\\Documents\\My Work\\client reels\\2026\\quarter-4\\campaign-autumn-launch\\raw footage\\selects\\${'x'.repeat(300)}\\gone.mp4`;
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: deep, dir, key: 'LONGPATH',
      runProbe: async () => { throw ffprobeFailed(deep, 'No such file or directory'); },
      runFfmpeg: async () => {},
    });
    assert.equal(r.reason, 'missing-file', JSON.stringify(r));
    assert.ok(r.note.length > 0 && r.note.length <= 300, `the note is present and stays capped (${r.note.length})`);
    assert.ok(!/no such file/i.test(r.note),
      'and the sentence the decision needed is the part the cap cut off - which is precisely why the decision is not taken from this string');
  });
});

