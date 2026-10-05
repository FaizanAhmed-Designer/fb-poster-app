// Decodes frames from a clip this test generates itself. If ffmpeg is not installed
// on the machine, the test says so out loud rather than passing quietly - a silent
// skip here would hide the only part of the feature that cannot be faked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const F = require('../frameExtract.cjs');

const bins = F.locateBinaries({ env: process.env });

test('ffmpeg and ffprobe are findable on a machine set up for this feature', { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
  const clip = path.join(dir, 'testsrc.mp4');
  try {
    const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=320x240:rate=15',
      '-pix_fmt', 'yuv420p', '-y', clip,
    ], { windowsHide: true, timeout: 60_000 });
    assert.ok(fs.statSync(clip).size > 1000, 'the generated clip is empty');

    const r = await F.extractFrames({ ...bins, filePath: clip, dir, key: 'integrationtestkey' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files.length, 3, 'an 8 second clip should give three distinct frames');
    for (const f of r.files) {
      assert.match(f.dataUrl, /^data:image\/jpeg;base64,/);
      assert.ok(f.bytes > 500 && f.bytes < 400_000, `frame is ${f.bytes} bytes - outside the sane range`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Round 1 review: same skip wording as the first test. A bare 'no ffmpeg' would drop the
// folders that were searched, which is the whole point of skipping out loud here.
test('a file that is not a video is reported as unreadable', { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
  try {
    const fake = path.join(dir, 'notavideo.mp4');
    fs.writeFileSync(fake, 'this is a text file pretending to be an mp4');
    const r = await F.extractFrames({ ...bins, filePath: fake, dir, key: 'fakekey' });
    assert.equal(r.ok, false);
    assert.ok(['unreadable-video', 'no-frames'].includes(r.reason), r.reason);
    assert.ok(r.note.length > 0, 'the failure must carry what ffprobe actually said, not a blank note');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Important 2, against the real binary: this is the only proof that the missing-file decision
// comes from what ffprobe says, since a hermetic test can only quote it back.
test('a clip that was deleted from disk is reported as missing-file, not as a broken video', { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
  try {
    const gone = path.join(dir, 'was-here.mp4');
    fs.writeFileSync(gone, 'a file that existed and then did not');
    fs.unlinkSync(gone);
    const r = await F.extractFrames({ ...bins, filePath: gone, dir, key: 'deletedkey' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'missing-file', JSON.stringify(r));
    assert.match(r.note, /no such file|does not exist/i, `ffprobe said: ${r.note}`);
    assert.deepEqual(fs.readdirSync(dir), [], 'a run that never got a duration leaves no files behind');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Minor 6: `scale=-2:720` capped the HEIGHT, so a landscape clip came back 1280x720 - the
// comment's "long edge" was a lie and the token/byte cost was understated. Measured here.
test('a landscape clip is capped on its long edge, not its height', { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
  try {
    const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
    const clip = path.join(dir, 'landscape.mp4');
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=6:size=1280x720:rate=15',
      '-pix_fmt', 'yuv420p', '-y', clip,
    ], { windowsHide: true, timeout: 60_000 });

    const r = await F.extractFrames({ ...bins, filePath: clip, dir, key: 'landscapekey' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files.length, 3);
    for (const f of r.files) {
      // Ask the real tool what the decoded picture measures, rather than trusting the filter.
      const { stdout } = await execFileP(bins.ffprobe, [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', f.path,
      ], { windowsHide: true, timeout: 15_000 });
      const [w, h] = stdout.trim().split(',').map(Number);
      assert.equal(Math.max(w, h), 720, `a 1280x720 clip produced a ${w}x${h} frame - the long edge is not capped`);
      assert.ok(w * h <= 720 * 406 + 720, `${w}x${h} is more pixels than a 720-long-edge frame should hold`);
      console.log(`  landscape frame: ${w}x${h}, ${f.bytes} bytes, data URL ${f.dataUrl.length} chars`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// RULING-19. Decoding three frames per clip costs ~20-30 KB each and nothing has ever deleted
// them, so a page that re-runs captions grows the folder forever. The prune lives in the daily
// retention pass (server.cjs runRetention), which no route test can reach - FBPOSTER_AUTOMATION=0
// keeps every timer off, by design, so a test can never be raced by a background delete. What is
// proven here is the destructive half on a real filesystem: real files, real mtimes, a real
// unlink - and the directory the caption writer actually writes into.
test('the frames a caption was written from are pruned on the retention window, and only those', () => {
  const R = require('../retention.cjs');
  const { captionFramesDir } = require('../captionCompose.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
  const DAY_MS = 86_400_000;
  try {
    // The same helper captionCompose's DEFAULT_DEPS hands to the decoder, so the prune cannot
    // drift into deleting a folder nobody writes to.
    const frames = captionFramesDir({ FBPOSTER_DATA_DIR: dir });
    fs.mkdirSync(frames, { recursive: true });

    const make = (name, ageDays) => {
      const p = path.join(frames, name);
      fs.writeFileSync(p, Buffer.alloc(600, 7));            // big enough to be a real frame
      const when = new Date(Date.now() - ageDays * DAY_MS);
      fs.utimesSync(p, when, when);
      return p;
    };
    const stale = make('frame-9f2c1a7b3d0e-0.jpg', 45);
    const stale2 = make('frame-9f2c1a7b3d0e-1.jpg', 46);
    const stalePart = make('frame-44ab9900cdef-2.jpg.part', 45);   // a decode that died mid-write
    const fresh = make('frame-44ab9900cdef-0.jpg', 3);
    const justInside = make('frame-aabbccddeeff-1.jpg', 29);
    const foreign = path.join(frames, 'do-not-touch.txt');
    fs.writeFileSync(foreign, 'something the owner put in this folder');

    const out = R.pruneFramesDir({ dir: frames, retentionDays: 30 });

    assert.equal(out.deleted, 3, JSON.stringify(out));
    for (const gone of [stale, stale2, stalePart]) {
      assert.ok(!fs.existsSync(gone), `${path.basename(gone)} was past the window and should be gone`);
    }
    for (const kept of [fresh, justInside]) {
      assert.ok(fs.existsSync(kept), `${path.basename(kept)} is inside the window and must survive`);
    }
    assert.ok(fs.existsSync(foreign), 'a file that is not a frame is never a candidate');
    assert.equal(out.kept, 2, JSON.stringify(out));
    assert.deepEqual(out.errors, [], 'a clean pass reports no failures, so the count means something');

    // A page that never asked for a caption has no frames folder at all. The daily pass must
    // not throw over that - it would take the log rotation and the backup prune down with it.
    const absent = R.pruneFramesDir({ dir: path.join(dir, 'no-such-place', 'frames'), retentionDays: 30 });
    assert.equal(absent.deleted, 0);
    assert.equal(absent.absent, true, 'and it says which of the two zeros it was');
    assert.ok(fs.existsSync(dir), 'nothing outside the frames folder was touched');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

