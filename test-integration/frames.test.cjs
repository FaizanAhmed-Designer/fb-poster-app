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


// The free caption path, against the real binary. This is the only test that proves the numbers the
// caption is built from come out of an actual decode: `parseSignalstats` is unit-tested on captured
// text, and `composeCaptionForRow` is unit-tested with injected facts, so without this file the
// whole mode could be reading a key name that ffmpeg does not emit and every hermetic test would
// still be green.
test('the caption measured on this machine reads real numbers off a real clip, and asks nothing of a provider',
  { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const L = require('../captionLocal.cjs');
  const C = require('../captionCompose.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flocal-'));
  try {
    const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
    const clip = path.join(dir, 'measured.mp4');
    // 320x240 landscape, 10 seconds, a test pattern with a known mid-grey range.
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=10:size=320x240:rate=15',
      '-pix_fmt', 'yuv420p', '-y', clip,
    ], { windowsHide: true, timeout: 60_000 });

    const facts = await L.measureFacts({ ...bins, filePath: clip });
    assert.ok(facts, 'measureFacts returned nothing on a clip ffmpeg just decoded');
    assert.equal(facts.width, 320, JSON.stringify(facts));
    assert.equal(facts.height, 240);
    assert.ok(facts.durationS >= 9 && facts.durationS <= 11, `duration read ${facts.durationS}s off a 10s clip`);
    assert.ok(facts.samples >= 10, `only ${facts.samples} samples from a 10s clip at 2fps`);
    assert.ok(facts.brightness > 0 && facts.brightness < 255, `brightness ${facts.brightness} is not a 0-255 reading`);
    assert.ok(Number.isFinite(facts.saturation), 'saturation came back non-numeric, so the key name is wrong');

    // The caption goes through the same orchestrator the paid modes use, with the provider deps
    // replaced by ones that would throw if the free path ever reached for them.
    const explode = () => { throw new Error('the free caption path contacted a provider'); };
    const r = await C.composeCaptionForRow(
      { id: 'real-clip', file_path: clip, file_name: 'measured.mp4', file_hash: 'realk', meta_context: '', page_id: 'p1' },
      { ai_caption_mode: 'local', pageName: 'Curio Animals', ai_enabled: false, ai_api_key: '' },
      {
        frames: async ({ row, dir: outDir }) => F.extractFrames({ ...bins, filePath: row.file_path, dir: outDir, key: 'realk' }),
        measure: async ({ row }) => L.measureFacts({ ...bins, filePath: row.file_path }),
        model: explode, textModel: explode,
      },
      { framesDir: dir },
    );
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'local');
    assert.equal(r.measured, true);
    assert.equal(r.costTokens, 0);
    assert.match(r.seen, /320x240/, 'the evidence line carries the shape it really read');
    assert.match(r.caption, /10 seconds/, `the caption does not carry the measured length: ${r.caption}`);
    assert.doesNotMatch(r.caption, /lion|beach|sunset|dog/, r.caption);
    console.log(`  free caption off a real decode: "${r.caption.replace(/\n/g, ' / ')}" [${r.seen}]`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 249 of the owner's queued rows point at files that are not on this computer. That is the common
// case, not an edge case, so the no-file path is proven against a real ffprobe here rather than
// only against a stub that quotes it back: it must answer with a caption and a plain statement that
// nothing was measured - never with a decode attempt, and never with a refusal.
test('a row whose file is not on this machine gets a words-only caption, decided before any decode',
  { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const L = require('../captionLocal.cjs');
  const C = require('../captionCompose.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flocal-'));
  try {
    const gone = path.join(dir, 'not-here.mp4');
    assert.equal(await L.measureFacts({ ...bins, filePath: gone }), null, 'no file is no facts, not a crash');

    let measured = 0;
    const r = await C.composeCaptionForRow(
      { id: 'gone-row', file_path: gone, file_name: 'not-here.mp4', file_hash: 'gonek', meta_context: '', page_id: 'p1' },
      { ai_caption_mode: 'local', pageName: 'Curio Animals' },
      {
        frames: async ({ row, dir: outDir }) => F.extractFrames({ ...bins, filePath: row.file_path, dir: outDir, key: 'gonek' }),
        measure: async () => { measured++; return null; },
      },
      { framesDir: dir },
    );
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.measured, false);
    assert.equal(measured, 0, 'nothing was measured on a row with no file, so nothing should have been asked');
    assert.match(r.caption, /Curio Animals/i, r.caption);
    assert.doesNotMatch(r.caption, /seconds|light|colour|color|shot|vertical|take/, `picture words without a picture: ${r.caption}`);
    assert.match(r.detail, /not measured/, JSON.stringify(r));
    assert.deepEqual(fs.readdirSync(dir), [], 'a run that found no file leaves no frames behind');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The bug these two tests exist for: `metadata=print:key=lavfi.signalstats.YAVG` prints that one
// key and nothing else, so SATAVG, HUEMED and YDIF all parsed as absent and every clip read
// "saturation 0, hue 0, 0 luma jumps" - a caption claiming "the light never jumps" for a clip with
// hard light changes in it, and one claiming muted colour for a rainbow. Brightness looked alive, which is
// how a single-key filter passes a test that only checks the caption carries a length.
test('a colourful, still clip reads colourful - so the saturation key is really being printed',
  { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const L = require('../captionLocal.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsat-'));
  try {
    const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
    const clip = path.join(dir, 'bars.mp4');
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'smptebars=duration=4:size=320x240:rate=15',
      '-pix_fmt', 'yuv420p', '-y', clip,
    ], { windowsHide: true, timeout: 60_000 });

    const f = await L.measureFacts({ ...bins, filePath: clip });
    assert.ok(f, 'no facts from a clip ffmpeg decoded a moment ago');
    assert.ok(f.saturation > 20, `SMPTE bars read saturation ${f.saturation} - the colour key is not reaching the parser`);
    assert.equal(f.lightJumps, 0, `a still pattern read ${f.lightJumps} luma jumps`);
    assert.ok(f.samples >= 6, `only ${f.samples} samples from 4s at 2fps`);
    console.log(`  bars: brightness ${f.brightness}, saturation ${f.saturation}, hue ${f.hue}, jumps ${f.lightJumps}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The pair that decides the caption's cut claim. `signalstats` reports YDIF, the luma difference
// from the previous frame, and the two cases are far apart on this machine: ordinary movement
// (testsrc2, the busiest test pattern here) tops out around 10, while a real black-to-white join
// reads about 219. So a threshold taken from "motion" would have made every moving clip claim
// "there are hard light changes in it", which is the same class of lie the paid path's gate was built to stop.
test('a moving clip does NOT read as cut, and a clip with a real join does',
  { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const L = require('../captionLocal.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcut-'));
  try {
    const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
    const moving = path.join(dir, 'moving.mp4');
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=6:size=320x240:rate=15',
      '-pix_fmt', 'yuv420p', '-y', moving,
    ], { windowsHide: true, timeout: 60_000 });

    const m = await L.measureFacts({ ...bins, filePath: moving });
    assert.ok(m, 'no facts from a moving clip');
    assert.equal(m.lightJumps, 0,
      `a clip with nothing but movement read ${m.lightJumps} luma jumps - the threshold is inside the motion range, so every moving clip would claim a light jump`);

    const joined = path.join(dir, 'joined.mp4');
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x240:d=3',
      '-f', 'lavfi', '-i', 'color=white:s=320x240:d=3',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-pix_fmt', 'yuv420p', '-y', joined,
    ], { windowsHide: true, timeout: 60_000 });

    const j = await L.measureFacts({ ...bins, filePath: joined });
    assert.ok(j, 'no facts from the joined clip');
    assert.ok(j.lightJumps >= 1, `a black-to-white join read ${j.lightJumps} luma jumps - the counter cannot see a real black-to-white join, so the caption would claim an even light for a clip that changes`);
    console.log(`  moving: ${m.lightJumps} jumps of ${m.samples} samples | joined: ${j.lightJumps} jumps of ${j.samples} samples`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The whole free chain, on the real binaries and the real Windows OCR engine: a clip whose frames
// carry burned-in text -> ffmpeg decodes them -> the shipped script reads the text -> the caption is
// about the thing the video named. Nothing here talks to a network, and the phrase under test is one
// the test itself drew into the picture, so a pass proves the chain and a failure says which link.
test('a clip with text burned into it gets a caption about that text, with no provider and no credits',
  { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const L = require('../captionLocal.cjs');
  const O = require('../frameOcr.cjs');
  const C = require('../captionCompose.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focr-'));
  try {
    const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
    // 720x1280 with a 60px face: the text fits the frame width (at 360 wide it was being cut off and
    // the engine read ".er Sage G"), and the frame that gets OCR'd is the same long-edge-720 scaling
    // the real clips use, so this measures the chain rather than a test-only image quality.
    const clip = path.join(dir, 'labelled.mp4');
    await execFileP(bins.ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x203040:s=720x1280:d=6:r=15',
      '-vf', "drawtext=text='Greater Sage Grouse':fontcolor=white:fontsize=60:x=(w-text_w)/2:y=h*0.4",
      '-pix_fmt', 'yuv420p', '-y', clip,
    ], { windowsHide: true, timeout: 60_000 });

    const fr = await F.extractFrames({ ...bins, filePath: clip, dir, key: 'labelled' });
    assert.equal(fr.ok, true, JSON.stringify(fr));
    const read = await O.readFrameText({ framePaths: fr.files.map((f) => f.path) });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.language, 'en-US', 'the engine says which language it used');
    const cleaned = O.cleanScreenText(read.frameText);
    assert.equal(cleaned.ok, true, `nothing was read off a frame that plainly says it: ${JSON.stringify(read.frameText)}`);
    assert.match(cleaned.subject, /Greater Sage Grouse/i, JSON.stringify(cleaned));

    const r = await C.composeCaptionForRow(
      { id: 'labelled-row', file_path: clip, file_name: 'labelled.mp4', file_hash: 'labelled', meta_context: '', page_id: 'p1' },
      { ai_caption_mode: 'local', pageName: 'Curio Animals' },
      {
        frames: async () => fr,
        measure: async () => L.measureFacts({ ...bins, filePath: clip }),
        screen: async () => read,
      },
      { framesDir: dir },
    );
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hasSubject, true, 'the video named itself, so the caption may use that name');
    assert.match(r.caption, /^Greater Sage Grouse/i, r.caption);
    assert.equal(r.costTokens, 0);
    assert.match(r.seen, /on screen: "Greater Sage Grouse"/, r.seen);
    console.log(`  read off the picture: "${cleaned.subject}" -> caption: ${JSON.stringify(r.caption.replace(/\n/g, ' / '))}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Windows OCR is an operating-system feature, not a guarantee: on a machine with no recognizer
// language, or no PowerShell, the caption must fall back to what ffmpeg measured and say so, rather
// than lose the caption or claim a subject it could not read.
test('no OCR engine means a caption with no subject, not a caption that fails',
  { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const O = require('../frameOcr.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focr-'));
  try {
    const frame = path.join(dir, 'x.jpg');
    fs.writeFileSync(frame, Buffer.alloc(2048, 9));
    const r = await O.readFrameText({
      framePaths: [frame],
      runPowerShell: async () => '{"language":"none-installed","frames":[]}',
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'ocr-failed', JSON.stringify(r));
    assert.match(r.detail, /no OCR recognizer/i, r.detail);

    const gone = await O.readFrameText({ framePaths: [path.join(dir, 'nope.jpg')] });
    // A path that is not there is answered as "nothing readable", not as a failure: the script reads
    // the frames it was given and says so per frame, and the caption layer then has no subject to
    // quote. Either way the row still gets a caption - which is the promise this whole path makes.
    assert.equal(gone.ok, true, JSON.stringify(gone));
    assert.deepEqual(gone.frameText, [''], 'a missing file reads as no text');
    assert.equal(O.cleanScreenText(gone.frameText).ok, false, 'and no text is no subject');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
