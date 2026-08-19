const { publishVideo, isRateLimit } = require('./fb.cjs');

async function postWithRetry(opts) {
  return publishVideo(opts);
}

module.exports = { postWithRetry, isRateLimit };