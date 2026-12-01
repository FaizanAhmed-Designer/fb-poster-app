// Which storage this run talks to. One switch, read from the same mode the rest of the
// hosted behaviour comes from, so a deployment cannot end up streaming from Cloudinary
// while still writing rows that point at a folder.
//
// Both answers implement { upload, getUrl, delete }. Nothing else in the app is allowed to
// know which one it got.

const { isHosted } = require('../config/mode.cjs');
const { localStorage } = require('./local.cjs');
const { cloudinary } = require('./cloudinary.cjs');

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

function storageFor(env = process.env, { uploadRoot, f } = {}) {
  if (isHosted(env)) {
    const store = cloudinaryFromEnv(env);
    if (store) return store;
    // The cloud VM's local disk is ephemeral. Falling back to it meant uploads worked
    // until the next redeploy and then vanished, while every queue row still pointed at
    // a missing file. Fail at boot instead: the credentials are a one-time setup step.
    const err = new Error('Hosted mode needs Cloudinary storage. Set CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET) before starting; local disk is only for desktop mode.');
    err.code = 'CLOUD_STORAGE_REQUIRED';
    throw err;
  }
  return localStorage({ uploadRoot, f });
}

module.exports = { storageFor };
