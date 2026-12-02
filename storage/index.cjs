// Which storage this run talks to. One switch, read from the same mode the rest of the
// hosted behaviour comes from, so a deployment cannot end up streaming from Cloudinary
// while still writing rows that point at a folder.
//
// Every answer implements { upload, getUrl, delete }. Nothing else in the app is allowed to
// know which one it got.

const fs = require('fs');
const path = require('path');
const { isHosted } = require('../config/mode.cjs');
const { localStorage } = require('./local.cjs');
const { cloudinary } = require('./cloudinary.cjs');
const { s3Store } = require('./s3.cjs');

const CHOICES = new Set(['auto', 'cloudinary', 'disk', 's3']);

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

// Any S3-compatible store - Cloudflare R2, Backblaze B2, MinIO - is configured by the same
// variables, and every one of them is needed for a different reason: without a public base
// the queue would store a URL nothing can stream from, and without a readable endpoint the
// signature is rejected with a message that names none of this. Missing config is a boot
// error, never a silent fallback.
function s3FromEnv(env) {
  const get = (k) => String(env[k] || '').trim();
  const cfg = {
    endpoint: get('S3_ENDPOINT'),
    bucket: get('S3_BUCKET'),
    accessKeyId: get('S3_KEY') || get('S3_ACCESS_KEY_ID'),
    secretAccessKey: get('S3_SECRET') || get('S3_SECRET_ACCESS_KEY'),
    region: get('S3_REGION') || 'auto',
    publicBase: get('S3_PUBLIC_BASE'),
  };
  const missing = [
    !cfg.endpoint && 'S3_ENDPOINT',
    !cfg.bucket && 'S3_BUCKET',
    !cfg.accessKeyId && 'S3_KEY',
    !cfg.secretAccessKey && 'S3_SECRET',
    !cfg.publicBase && 'S3_PUBLIC_BASE',
  ].filter(Boolean);
  if (missing.length) {
    const err = new Error(`FBPOSTER_STORAGE=s3 is missing ${missing.join(', ')} - S3_PUBLIC_BASE is the bucket's r2.dev or custom-domain url.`);
    err.code = 'S3_STORAGE_UNCONFIGURED';
    throw err;
  }
  if (!/^https?:\/\//i.test(cfg.endpoint) || !/^https?:\/\//i.test(cfg.publicBase)) {
    const err = new Error('S3_ENDPOINT and S3_PUBLIC_BASE must be full https:// urls');
    err.code = 'S3_STORAGE_UNCONFIGURED';
    throw err;
  }
  return s3Store(cfg);
}

function choiceOf(env) {
  const raw = String(env.FBPOSTER_STORAGE || 'auto').trim().toLowerCase();
  if (!CHOICES.has(raw)) {
    const err = new Error(`FBPOSTER_STORAGE must be auto, cloudinary, disk or s3 - got "${raw}"`);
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

function cloudStorageRequired() {
  const err = new Error('Hosted mode needs a video store: Cloudinary via CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET), an S3-compatible bucket via S3_ENDPOINT/S3_BUCKET/S3_KEY/S3_SECRET/S3_PUBLIC_BASE, or FBPOSTER_STORAGE=disk with an absolute UPLOAD_DIR on a persistent volume.');
  err.code = 'CLOUD_STORAGE_REQUIRED';
  return err;
}

function storageFor(env = process.env, { uploadRoot } = {}) {
  const choice = choiceOf(env);
  if (choice === 'disk') return diskStore(env, uploadRoot);
  // s3 is not gated on the mode: a desktop install pointing its videos at a bucket is a
  // legitimate arrangement, and the same variables configure it.
  if (choice === 's3') return s3FromEnv(env);
  if (isHosted(env)) {
    const store = cloudinaryFromEnv(env);
    if (store) return store;
    // A bucket named in full but without FBPOSTER_STORAGE is still an S3 deployment.
    if (String(env.S3_ENDPOINT || '').trim() && String(env.S3_BUCKET || '').trim()) return s3FromEnv(env);
    // The hosted container's own disk is ephemeral. Falling back to it meant uploads
    // worked until the next redeploy and then vanished, while every queue row still
    // pointed at a missing file. Fail at boot instead: the choice is deliberate.
    throw cloudStorageRequired();
  }
  return localStorage({ uploadRoot });
}

module.exports = { storageFor };
