// The pieces the update check needs that are not HTTP and not file-swapping:
// comparing versions, reading the release notes the owner dropped next to the
// package, and the two small state files the launcher and the browser share.
//
// It deliberately knows nothing about Express and nothing about how an update is
// applied, so server.cjs, tools/update.cjs and tools/pack-update.cjs can all use
// the same rules instead of agreeing three times over.

const fs = require('fs');
const path = require('path');

// The folder a human drops update.zip + latest.json into. tools/update.cjs already
// reads its newest zip from here, so the check and the apply must look at the same
// place — an update offered from one directory and installed from another is a
// package the owner never put there.
const UPDATES_DIR = process.env.FBPOSTER_UPDATES_DIR || 'D:\\FB-Poster-Updates';
const REQUEST_FILE = '.update-request.json';
const RUNNING_FILE = '.update-request.json.running';
const STATUS_FILE = '.update-status.json';

function parseSemver(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// True when b is a higher release than a. Unparseable on either side is "not newer":
// the honest answer to a garbage version is to offer nothing, not to offer a swap.
function isNewerVersion(a, b) {
  const va = parseSemver(a), vb = parseSemver(b);
  if (!va || !vb) return false;
  for (let i = 0; i < 3; i++) { if (vb[i] !== va[i]) return vb[i] > va[i]; }
  return false;
}

// The release the owner staged locally. `zip` defaults to update.zip (what
// tools/update.cjs picks up when no --zip is given), and the file must actually be
// on disk: a latest.json describing a package that is not there is a banner that
// leads nowhere.
function readLocalRelease(dir = UPDATES_DIR) {
  const metaPath = path.join(dir, 'latest.json');
  try {
    const j = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const version = String(j.version || '').trim();
    if (!version) return null;
    const zipName = String(j.zip || 'update.zip').trim();
    const zipPath = path.join(dir, zipName);
    let zip = null;
    try {
      const st = fs.statSync(zipPath);
      if (st.isFile() && st.size > 0) zip = { name: zipName, path: zipPath, size: st.size, mtimeMs: st.mtimeMs };
    } catch { /* no package beside the notes */ }
    return { version, notes: String(j.notes || ''), url: String(j.url || ''), zip, source: 'local' };
  } catch { return null; }
}

// Highest version wins; on a tie the locally staged package is preferred, because
// that is the one this machine can actually install without a download.
function chooseRelease({ current, live, bundled, local } = {}) {
  const seen = [];
  if (local && local.version) seen.push(local);
  if (live && live.version) seen.push(live);
  if (bundled && bundled.version) seen.push(bundled);
  let best = null;
  for (const cand of seen) {
    if (!best || isNewerVersion(best.version, cand.version)) best = cand;
  }
  const updateAvailable = !!(best && best.version && isNewerVersion(current, best.version));
  return {
    best,
    updateAvailable,
    applyAvailable: !!(updateAvailable && best === local && local.zip),
  };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Where the two state files live. Default is the app root, which is what the launcher
// watches; it must be overridable because an installed copy under Program Files is not
// writable, and a test must never leave a real request file for a live launcher to act on.
function stateDir(fallbackRoot) {
  return String(process.env.FBPOSTER_UPDATE_STATE_DIR || '').trim() || fallbackRoot;
}

// Written by the browser through POST /api/update/apply, consumed by the launcher.
function requestPath(root) { return path.join(root, REQUEST_FILE); }
function runningPath(root) { return path.join(root, RUNNING_FILE); }
function statusPath(root) { return path.join(root, STATUS_FILE); }

// null when nothing is asked for. `abandoned` is a request the launcher claimed
// (.running) but never finished — it must not be retried on its own, or a crash in
// the middle of a swap becomes a restart loop on every boot after it.
function readRequest(root) {
  const running = readJson(runningPath(root));
  if (running) return { state: 'abandoned', ...running };
  const pending = readJson(requestPath(root));
  if (pending) return { state: 'pending', ...pending };
  return null;
}

function writeRequest(root, body) {
  const file = requestPath(root);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
  fs.renameSync(tmp, file);
  return body;
}

function readStatus(root) {
  return readJson(statusPath(root));
}

module.exports = {
  UPDATES_DIR, REQUEST_FILE, RUNNING_FILE, STATUS_FILE,
  parseSemver, isNewerVersion, readLocalRelease, chooseRelease,
  stateDir, requestPath, runningPath, statusPath, readRequest, writeRequest, readStatus,
};
