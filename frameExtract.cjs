// Turning a video file into a few small JPEGs. Everything here is about two things:
// finding ffmpeg without ever installing it, and never asking for more than three
// frames, because each image costs about 2048 tokens.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const FRAME_FRACTIONS = [0.2, 0.5, 0.8];
const MIN_GAP_S = 0.5;
const SHORT_CLIP_S = 4;      // below this, three samples would be the same frame
const FRAME_WIDTH = 720;      // long edge; enough for a caption, cheap to send
const JPEG_QUALITY = 3;       // 2-31 in ffmpeg, lower is better

function defaultWhich(name) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const found = (process.env.PATH || '').split(path.delimiter)
    .map(d => path.join(d, `${name}${ext}`))
    .find(p => { try { return fs.existsSync(p); } catch { return false; } });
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
    const onPath = which(name);
    if (onPath) return onPath;
    looked.push(`${name} on PATH`);
    return null;
  };
  const ffmpeg = pick('ffmpeg');
  const ffprobe = pick('ffprobe');
  if (ffmpeg && ffprobe) return { ffmpeg, ffprobe, reason: '' };
  return { ffmpeg, ffprobe, reason: `Could not find ${!ffmpeg ? 'ffmpeg' : 'ffprobe'} - looked in: ${looked.join(', ')}` };
}

// Pure, and the part worth testing: a bad duration must produce no work, not a
// command with NaN in it.
function frameTimestamps(duration) {
  const d = Number(duration);
  if (!Number.isFinite(d) || d <= 0) return [];
  if (d < SHORT_CLIP_S) return [Math.round((d / 2) * 1000) / 1000];
  const t = FRAME_FRACTIONS.map(f => Math.min(Math.max(d * f, 0.05), d - 0.05)).map(x => Math.round(x * 1000) / 1000);
  const merged = [];
  for (const x of t) if (!merged.length || x - merged[merged.length - 1] >= MIN_GAP_S) merged.push(x);
  return merged.length > 3 ? [merged[0], merged[Math.floor(merged.length / 2)], merged[merged.length - 1]] : merged;
}

const runProbeDefault = async (ffprobe, filePath) => {
  const { stdout } = await execFileP(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', filePath,
  ], { windowsHide: true, timeout: 15_000, maxBuffer: 1 << 20 });
  const j = JSON.parse(stdout);
  return { duration: Number(j?.format?.duration) };
};

// Called with a single options object, so an injected runner can destructure just
// what it needs (the tests reach for `outPath` alone).
const runFfmpegDefault = async ({ ffmpeg, filePath, at, outPath }) => {
  await execFileP(ffmpeg, [
    '-v', 'error', '-ss', String(at), '-i', filePath,
    '-frames:v', '1', '-vf', `scale=-2:${FRAME_WIDTH}`, '-q:v', String(JPEG_QUALITY),
    '-y', outPath,
  ], { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20 });
};

// Files are keyed on the caller's content hash, so re-running captions on the same
// clip reuses the frames instead of decoding the video twice.
async function extractFrames({ ffmpeg, ffprobe, filePath, dir, key = 'x', runProbe = runProbeDefault, runFfmpeg = runFfmpegDefault } = {}) {
  if (!ffmpeg || !ffprobe) return { ok: false, files: [], reason: 'no-ffmpeg', note: '' };
  // Only the real binary touches the owner's file, so only then is "the file is gone"
  // a distinct answer. A caller that injects a runner is simulating a clip we never
  // read from disk, so we must not pre-check its (often fake) path.
  if (runProbe === runProbeDefault && !fs.existsSync(filePath)) return { ok: false, files: [], reason: 'missing-file', note: '' };
  let info;
  try { info = await runProbe(ffprobe, filePath); } catch { return { ok: false, files: [], reason: 'unreadable-video', note: '' }; }
  const stamps = frameTimestamps(info && info.duration);
  if (!stamps.length) return { ok: false, files: [], reason: 'unreadable-video', note: '' };
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
  const files = [];
  for (let i = 0; i < stamps.length; i++) {
    const outPath = path.join(dir, `frame-${key.slice(0, 12)}-${i}.jpg`);
    try {
      if (!fs.existsSync(outPath)) await runFfmpeg({ ffmpeg, filePath, at: stamps[i], outPath });
      const bytes = fs.statSync(outPath).size;
      if (!bytes) { fs.rmSync(outPath, { force: true }); continue; }
      files.push({ path: outPath, bytes, dataUrl: `data:image/jpeg;base64,${fs.readFileSync(outPath).toString('base64')}` });
    } catch { /* this frame is skipped; the others still describe the clip */ }
  }
  if (!files.length) return { ok: false, files: [], reason: 'no-frames', note: '' };
  return { ok: true, files, reason: '', note: '' };
}

module.exports = { FRAME_FRACTIONS, SHORT_CLIP_S, MIN_GAP_S, locateBinaries, frameTimestamps, extractFrames, runProbeDefault, runFfmpegDefault };
