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

test('a file that is not a video is reported as unreadable', { skip: bins.ffmpeg ? false : 'no ffmpeg' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
  try {
    const fake = path.join(dir, 'notavideo.mp4');
    fs.writeFileSync(fake, 'this is a text file pretending to be an mp4');
    const r = await F.extractFrames({ ...bins, filePath: fake, dir, key: 'fakekey' });
    assert.equal(r.ok, false);
    assert.ok(['unreadable-video', 'no-frames'].includes(r.reason), r.reason);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
