const { publishVideo, isRateLimit } = require('./fb.cjs');
const { withExponentialBackoff } = require('./backoff.cjs');

const postWithRetry = withExponentialBackoff(
  async (opts) => publishVideo(opts),
  {
    maxRetries: 4,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    retryOn: (e) => {
      if (isRateLimit(e)) return false;
      return /5\d\d|ETIMEDOUT|ECONNRESET|ENOTFOUND|ECONNREFUSED/.test(String(e.code || '')) || String(e.message || '').includes('timeout');
    },
  }
);

module.exports = { postWithRetry, isRateLimit };
