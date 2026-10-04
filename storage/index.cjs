// Which storage this run talks to. One switch, read from the same mode the rest of the
// hosted behaviour comes from, so a deployment cannot end up streaming from Cloudinary
// while still writing rows that point at a folder.
//
// Both answers implement { upload, getUrl, delete }. Nothing else in the app is allowed to
// know which one it got.

const { isHosted } = require('../config/mode.cjs');
const { localStorage } = require('./local.cjs');
const { cloudinary } = require('./cloudinary.cjs');

function storageFor(env = process.env, { uploadRoot, f } = {}) {
  if (isHosted(env)) {
    const url = String(env.CLOUDINARY_URL || '').trim();
    if (!url) {
      // Refusing here is kinder than the alternative: without this the first upload attempt
      // fails inside a route, after the video has already been written to disk.
      throw new Error('APP_MODE=hosted needs CLOUDINARY_URL, or run it with APP_MODE=local');
    }
    return cloudinary({ url });
  }
  return localStorage({ uploadRoot, f });
}

module.exports = { storageFor };
