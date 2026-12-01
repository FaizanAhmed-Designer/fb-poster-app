// Which storage this run talks to. One switch, read from the same mode the rest of the
// hosted behaviour comes from, so a deployment cannot end up streaming from Cloudinary
// while still writing rows that point at a folder.
//
// Both answers implement { upload, getUrl, delete }. Nothing else in the app is allowed to
// know which one it got.

const fs = require('fs');
const path = require('path');
const { isHosted } = require('../config/mode.cjs');
const { localStorage } = require('./local.cjs');
const { cloudinary } = require('./cloudinary.cjs');

const CHOICES = new Set(['auto', 'cloudinary', 'disk']);

// A hosted run is configured by either one CLOUDINARY_URL or the three loose variables it
// expands to. The URL wins when both are present, so a deployment cannot hold two accounts
// and land on either one at random. Returns null when neither is complete.
function cloudinaryFromEnv(env) {
  const url = String(env.CLOUDINARY_URL || '').trim();
  if (url) return cloudinary({ url });
  const cloudName = String(env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = String(env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = String(env.CLOUDINARY_API_SECRET || '').trim();
  if (cloudName && apiKey && apiSecret) return cloudinary({ cloudName, apiKey, apiSecret });
  return null;
}

function choiceOf(env) {
  const raw = String(env.FBPOSTER_STORAGE || 'auto').trim().toLowerCase();
  if (!CHOICES.has(raw)) {
    const err = new Error(`FBPOSTER_STORAGE must be auto, cloudinary or disk - got "${raw}"`);
    err.code = 'STORAGE_CHOICE_INVALID';
    throw err;
  }
  return raw;
}

// A VM with a persistent volume can keep the videos itself. The two rules that make that
// safe are checked here, at boot: the path is absolute (a relative one would land inside
// the container and vanish on redeploy) and it is writable (the first upload is the worst
// moment to discover a volume was never mounted).
function diskStore(env, uploadRoot) {
  const root = String(uploadRoot || env.UPLOAD_DIR || '').trim();
  if (!root || !path.isAbsolute(root)) {
    const err = new Error('FBPOSTER_STORAGE=disk needs an absolute UPLOAD_DIR (for example /data/uploads) so videos land on a persistent volume.');
    err.code = 'DISK_STORAGE_UNCONFIGURED';
    throw err;
  }
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.fbposter-write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    const err = new Error(`Disk storage at ${root} is not writable (${e.code || e.message}). Mount a persistent volume there or fix its permissions.`);
    err.code = 'DISK_STORAGE_UNWRITABLE';
    throw err;
  }
  return localStorage({ uploadRoot: root });
}

function cloudinaryRequired() {
  const err = new Error('Hosted mode needs a video store: Cloudinary via CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET), or FBPOSTER_STORAGE=disk with an absolute UPLOAD_DIR on a persistent volume.');
  err.code = 'CLOUD_STORAGE_REQUIRED';
  return err;
}

function storageFor(env = process.env, { uploadRoot } = {}) {
  const choice = choiceOf(env);
  if (choice === 'disk') return diskStore(env, uploadRoot);
  if (isHosted(env)) {
    const store = cloudinaryFromEnv(env);
    if (store) return store;
    // The hosted container's own disk is ephemeral. Falling back to it meant uploads
    // worked until the next redeploy and then vanished, while every queue row still
    // pointed at a missing file. Fail at boot instead: the choice is deliberate.
    throw cloudinaryRequired();
  }
  return localStorage({ uploadRoot });
}

module.exports = { storageFor };
