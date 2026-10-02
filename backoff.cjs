const { logWarn, logError } = require('./logger.cjs');

function withExponentialBackoff(fn, opts = {}) {
  const maxRetries = Number(opts.maxRetries ?? 4);
  const baseDelayMs = Number(opts.baseDelayMs ?? 1000);
  const maxDelayMs = Number(opts.maxDelayMs ?? 30_000);
  const retryOn = opts.retryOn || ((e) => /5\d\d|ETIMEDOUT|ECONNRESET|ENOTFOUND|ECONNREFUSED/.test(String(e.code || '')) || String(e.message || '').includes('timeout'));
  const shouldRetry = typeof retryOn === 'function' ? retryOn : () => false;

  return async function (...args) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn(...args);
      } catch (e) {
        lastErr = e;
        if (attempt >= maxRetries || !shouldRetry(e)) {
          break;
        }
        const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
        logWarn('Retrying after backoff', { attempt: attempt + 1, delayMs: delay, error: e.message, code: e.code });
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    logError('Backoff exhausted', { error: lastErr?.message, code: lastErr?.code, attempts: maxRetries + 1 });
    throw lastErr;
  };
}

module.exports = { withExponentialBackoff };
