const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const MIN_DURATION_S = 3;
const MAX_DURATION_S = 90;

let ffprobeChecked = false;
let ffprobeOk = false;

function ffprobeAvailable() {
  if (ffprobeChecked) return ffprobeOk;
  ffprobeChecked = true;
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true });
    ffprobeOk = true;
  } catch { ffprobeOk = false; }
  return ffprobeOk;
}

async function probeVideo(filePath) {
  const { stdout } = await execFileP('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    filePath,
  ], { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 });
  const j = JSON.parse(stdout);
  const duration = Number(j?.format?.duration);
  const vs = (j?.streams || []).find(s => s.width && s.height);
  return { duration, width: vs?.width, height: vs?.height };
}

async function validateVideo(filePath) {
  if (!ffprobeAvailable()) return { available: false };
  let info;
  try { info = await probeVideo(filePath); }
  catch { throw Object.assign(new Error('Video file could not be read — check it is a valid MP4'), { code: 'INVALID' }); }
  if (!Number.isFinite(info.duration) || info.duration <= 0) {
    throw Object.assign(new Error('Video file could not be read — check it is a valid MP4'), { code: 'INVALID' });
  }
  if (info.duration < MIN_DURATION_S || info.duration > MAX_DURATION_S) {
    throw Object.assign(new Error(`Reels must be ${MIN_DURATION_S}-${MAX_DURATION_S} seconds long (this one is ${Math.round(info.duration)}s)`), { code: 'DURATION' });
  }
  return { available: true, duration: info.duration, landscape: Number(info.width) > Number(info.height) };
}

module.exports = { validateVideo, ffprobeAvailable, MIN_DURATION_S, MAX_DURATION_S };