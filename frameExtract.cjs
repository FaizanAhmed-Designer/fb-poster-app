// Turning a video file into a few small JPEGs. Everything here is about two things:
// finding ffmpeg without ever installing it, and never asking for more than three
// frames, because each image costs about 2048 tokens.
//
// The contract that matters most: extractFrames ALWAYS RESOLVES to
//   { ok, files: [{ path, bytes, dataUrl }], reason, note }
// and never rejects, whatever it is given. A rejected promise upstream means the reel
// posts with no caption at all, which is a worse outcome than a caption that says why
// it is missing. `reason` is one of no-ffmpeg | missing-file | unreadable-video |
// no-frames; `note` is the human/developer detail that goes with it (Task 5 shows it to
// the owner as `detail`), and it is never left blank on a failure path.
//
// Two runner seams, both called with ONE options object - never positionally - so an
// injected stand-in can destructure only the fields it cares about:
//   runProbe({ ffprobe, filePath })              -> { duration }
//   runFfmpeg({ ffmpeg, filePath, at, outPath }) -> writes one frame at outPath
// The `outPath` given to runFfmpeg is a temporary `.part` name, not the frame name; see
// PART_SUFFIX below.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const FRAME_FRACTIONS = [0.2, 0.5, 0.8];
const MIN_GAP_S = 0.5;
const SHORT_CLIP_S = 4;      // below this, three samples would be the same frame
const FRAME_LONG_EDGE = 720; // the LONG edge: width for landscape, height for portrait
const JPEG_QUALITY = 3;      // 2-31 in ffmpeg, lower is better
const PART_SUFFIX = '.part'; // the decode lands here, and only a finished decode becomes a frame
// A file smaller than this is a leftover, not a picture. Same floor the integration test
// asserts for a real frame (500 bytes); a truncated header from a killed ffmpeg is a handful.
const MIN_REUSABLE_BYTES = 500;
const NOTE_LIMIT = 300;

// What ffprobe/ffmpeg say when the file simply is not there, in the shape this machine's
// ffprobe actually writes it - `<path>: No such file or directory`, verified against
// tools/bin/ffprobe.exe, where a missing file, a missing folder and a missing drive all say
// exactly that. Deciding "missing" from the decoder's own words is deliberate: any other
// signal has to ask WHICH runner the caller passed, and a caller that wraps the probe in a
// retry or logging shim would then be told every deleted clip is a corrupt video.
//
// The anchor is load-bearing. The error text also contains the caller's file path twice - once
// in the echoed command line and once in the tool's own sentence - so the previous unanchored
// version classified EVERY probe failure on a clip that lives in a folder named
// `no such file or directory` as missing-file, and the owner was told the file was gone when it
// was on disk and merely unreadable. A path cannot contain a colon on Windows, and requiring
// `:` before the phrase and end-of-line after it means only the tool's own sentence can match.
const FILE_ABSENT_RE = /:\s*(?:no such file(?: or directory)?|file not found|system cannot find the path|cannot locate file)\s*$/im;

// `scale=-2:720` - what this used to do - fixes the HEIGHT, so a landscape 1920x1080 clip
// came back as 1280x720: about 1.8x the pixels and 2.5x the bytes of a portrait frame, while
// the comment claimed the long edge was capped. This caps the real long edge in both
// orientations (measured with the bundled ffmpeg: landscape 1920x1080 -> 720x406 at 21.2 KB,
// was 1280x720 at 53.0 KB; portrait 720x1280 -> 406x720 at 27.2 KB, unchanged).
const SCALE_LONG_EDGE = `scale='if(gte(iw,ih),${FRAME_LONG_EDGE},-2)':'if(gte(iw,ih),-2,${FRAME_LONG_EDGE})'`;

// Reads the platform, PATH and filesystem probe it was GIVEN rather than process's own, so the
// PATH branch is testable on any machine and the locator is not half-injectable. The second
// argument is optional: a caller with its own `which` still receives (name, { platform, env,
// existsSync }).
function defaultWhich(name, { platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  const ext = platform === 'win32' ? '.exe' : '';
  const found = String(env.PATH || '').split(path.delimiter)
    .map(d => path.join(d, `${name}${ext}`))
    .find(p => { try { return existsSync(p); } catch { return false; } });
  return found || null;
}

function locateBinaries({ env = process.env, existsSync = fs.existsSync, which = defaultWhich, resolveBase = () => __dirname, platform = process.platform } = {}) {
  const ext = platform === 'win32' ? '.exe' : '';
  const bundled = (name) => path.join(resolveBase(), 'tools', 'bin', `${name}${ext}`);
  const looked = [];
  const pick = (name) => {
    const explicit = env[`FBPOSTER_${name.toUpperCase()}`];
    if (explicit && existsSync(explicit)) return explicit;
    if (explicit) looked.push(`FBPOSTER_${name.toUpperCase()}=${explicit} (not found)`);
    const local = bundled(name);
    if (existsSync(local)) return local;
    looked.push(local);
    const onPath = which(name, { platform, env, existsSync });
    if (onPath) return onPath;
    looked.push(`${name} on PATH`);
    return null;
  };
  const ffmpeg = pick('ffmpeg');
  const ffprobe = pick('ffprobe');
  // Name every binary that is missing: an owner who is missing both is one download away
  // from either, and the sentence is the only diagnosis they get.
  const missing = [!ffmpeg && 'ffmpeg', !ffprobe && 'ffprobe'].filter(Boolean).join(' and ');
  if (!missing) return { ffmpeg, ffprobe, reason: '' };
  return { ffmpeg, ffprobe, reason: `Could not find ${missing} - looked in: ${looked.join(', ')}` };
}

// Pure, and the part worth testing: a bad duration must produce no work, not a
// command with NaN in it.
function frameTimestamps(duration) {
  const d = Number(duration);
  if (!Number.isFinite(d) || d <= 0) return [];
  if (d < SHORT_CLIP_S) return [Math.round((d / 2) * 1000) / 1000];
  const t = FRAME_FRACTIONS.map(f => Math.min(Math.max(d * f, 0.05), d - 0.05)).map(x => Math.round(x * 1000) / 1000);
  // Kept as defence for a sampler with more fractions; with [0.2, 0.5, 0.8] neither branch is
  // reachable, because 0.3*d >= MIN_GAP_S needs d >= 4s and d < 4s collapsed above.
  const merged = [];
  for (const x of t) if (!merged.length || x - merged[merged.length - 1] >= MIN_GAP_S) merged.push(x);
  return merged.length > 3 ? [merged[0], merged[Math.floor(merged.length / 2)], merged[merged.length - 1]] : merged;
}

const runProbeDefault = async ({ ffprobe, filePath }) => {
  const { stdout } = await execFileP(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', String(filePath),
  ], { windowsHide: true, timeout: 15_000, maxBuffer: 1 << 20 });
  const j = JSON.parse(stdout);
  return { duration: Number(j?.format?.duration) };
};

// `-f image2` is load-bearing, not decoration: outPath ends in `.part`, and ffmpeg chooses the
// muxer from the output extension - without it every decode dies with "Unable to choose an
// output format for 'frame-abc-0.jpg.part'". The real-ffmpeg integration test covers this.
const runFfmpegDefault = async ({ ffmpeg, filePath, at, outPath }) => {
  await execFileP(ffmpeg, [
    '-v', 'error', '-ss', String(at), '-i', String(filePath),
    '-frames:v', '1', '-f', 'image2', '-vf', SCALE_LONG_EDGE, '-q:v', String(JPEG_QUALITY),
    '-y', String(outPath),
  ], { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20 });
};

// The first line of whatever the tool said - that is the part a non-technical owner can act on.
//
// `String(err)` used to be the last resort here, and it threw on an error object built with a
// null prototype (no toString, no valueOf). describeError runs INSIDE extractFrames' own catch
// blocks, so that throw escaped as a rejected promise and broke the resolves-always contract
// every caller relies on - captionCompose hands this module to `deps.frames` and has no
// rejection to catch. A failure to describe an error is never worth losing the contract for.
function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try { return String(value); } catch { return ''; }
}

function describeError(err) {
  if (!err) return '';
  const raw = typeof err === 'string' ? err : (err?.stderr ?? err?.message ?? '');
  return asText(raw).split(/\r?\n/).map(s => s.trim()).filter(Boolean).join(' | ').slice(0, NOTE_LIMIT);
}

// Which sentence decides "the file is not there": the tool's own, not describeError's output.
// describeError joins the lines with ` | `, which buries the phrase mid-line and destroys the
// end-of-line anchor above; and the message it builds also repeats the caller's path from the
// echoed command line, which is how a folder named "no such file or directory" used to make
// every corrupt clip look deleted.
function probeSaidMissingFile(err) {
  if (!err) return false;
  const raw = typeof err === 'string' ? err : (err?.stderr ?? err?.message ?? '');
  return FILE_ABSENT_RE.test(asText(raw));
}

// A frame from an earlier run may be reused only if it is big enough to be a picture at all.
// Note this is the REUSE test, not a quality test: a frame decoded right now is never held to
// it (the brief's own fixture is an 8-byte PNG-magic buffer), so no image format is inspected
// anywhere in this file.
function isReusableFrame(p) {
  try { return fs.statSync(p).size >= MIN_REUSABLE_BYTES; } catch { return false; }
}

// Files are keyed on the caller's content hash, so re-running captions on the same clip reuses
// the frames instead of decoding the video twice. `reason` is not a mistake in the call: Task 5
// spreads locateBinaries() straight into this function, so the "looked in these folders" text
// arrives with it and can be put in front of the owner even when only ffprobe is missing.
async function extractFrames({ ffmpeg, ffprobe, filePath, dir, key = 'x', reason: lookupReason = '', runProbe = runProbeDefault, runFfmpeg = runFfmpegDefault } = {}) {
  const fail = (reason, note) => ({ ok: false, files: [], reason, note: String(note || '') });

  if (!ffmpeg || !ffprobe) {
    const missing = [!ffmpeg && 'ffmpeg', !ffprobe && 'ffprobe'].filter(Boolean).join(' and ');
    return fail('no-ffmpeg', `Cannot decode frames: ${missing} is not available${lookupReason ? ` - ${lookupReason}` : ''}`);
  }
  // Everything below writes files, so a directory that is not a usable string is fatal before
  // the first path.join - which would otherwise THROW and break the resolves-always contract.
  if (typeof dir !== 'string' || !dir.trim()) return fail('no-frames', 'no frame directory');

  let info;
  try { info = await runProbe({ ffprobe, filePath }); } catch (err) {
    const said = describeError(err);
    return fail(probeSaidMissingFile(err) ? 'missing-file' : 'unreadable-video', said || 'the video could not be read');
  }
  const stamps = frameTimestamps(info && info.duration);
  if (!stamps.length) {
    const got = info && 'duration' in info ? String(info.duration) : 'nothing';
    return fail('unreadable-video', `ffprobe reported duration "${got}", which gives no frame to sample`);
  }

  let lastError = '';
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { lastError = describeError(err); }

  // `key` is the caller's content hash, so a string is expected; anything that cannot be turned
  // into one is a naming problem, not a reason to reject the promise.
  let safeKey = 'x';
  try { safeKey = String(key).slice(0, 12); } catch { safeKey = 'x'; }
  const files = [];
  for (let i = 0; i < stamps.length; i++) {
    const outPath = path.join(dir, `frame-${safeKey}-${i}.jpg`);
    const partPath = outPath + PART_SUFFIX;
    try {
      if (!isReusableFrame(outPath)) {
        // Clear anything a previous crash left at the temp name first, then decode there and
        // rename: on the same volume a rename is atomic, so the frame path always holds either
        // a complete decode or nothing.
        fs.rmSync(partPath, { force: true });
        await runFfmpeg({ ffmpeg, filePath, at: stamps[i], outPath: partPath });
        if (!fs.existsSync(partPath)) throw new Error('the decoder exited without writing the frame');
        fs.renameSync(partPath, outPath);
      }
      // One read: `bytes` and the base64 payload describe the same bytes, with no window in
      // which the file could change between a stat and a second read.
      const buf = fs.readFileSync(outPath);
      if (!buf.length) { fs.rmSync(outPath, { force: true }); lastError = 'decoded an empty file'; continue; }
      files.push({ path: outPath, bytes: buf.length, dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}` });
    } catch (err) {
      // This frame is skipped; the others still describe the clip. But a half-written frame
      // must not be left where the next run would mistake it for a decoded one.
      lastError = describeError(err) || lastError;
      try { fs.rmSync(partPath, { force: true }); } catch { /* nothing to clean */ }
    }
  }
  if (!files.length) {
    const where = stamps.map(s => `${s}s`).join(', ');
    return fail('no-frames', `${stamps.length} frames were requested at ${where} and none survived${lastError ? `: ${lastError}` : ''}`);
  }
  return { ok: true, files, reason: '', note: '' };
}

module.exports = { FRAME_FRACTIONS, SHORT_CLIP_S, MIN_GAP_S, FRAME_LONG_EDGE, locateBinaries, frameTimestamps, extractFrames, runProbeDefault, runFfmpegDefault };
