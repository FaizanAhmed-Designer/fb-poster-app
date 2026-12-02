// The free allowance on hosted storage is a hard number (Cloudflare R2's is 10 GB), and
// crossing it starts a bill quietly rather than failing. On Cloudinary the same crossing
// eats a credit. Either way the ceiling belongs in the app: an upload is refused with the
// number in the message, before the bytes are billed, instead of a surprise at month end.
//
// A local disk has its own guard (MIN_FREE_DISK_MB), so the quota is zero there.

const GB = 1024 ** 3;
const DEFAULT_S3_GB = 10;

// STORAGE_QUOTA_GB=0 disables the cap; a bare value is gigabytes. The default is the
// bucket's free allowance, since that is the deployment this exists for.
function quotaBytes(env = process.env, kind = 'local') {
  const raw = String(env.STORAGE_QUOTA_GB == null ? '' : env.STORAGE_QUOTA_GB).trim();
  if (raw === '') return kind === 's3' ? DEFAULT_S3_GB * GB : 0;
  if (raw === '0' || /^(off|no|false)$/i.test(raw)) return 0;
  const gb = Number(raw);
  if (!Number.isFinite(gb) || gb < 0) {
    const err = new Error(`STORAGE_QUOTA_GB must be a number of gigabytes, or 0 to disable - got "${raw}"`);
    err.code = 'STORAGE_QUOTA_INVALID';
    throw err;
  }
  return Math.round(gb * GB);
}

// "It does not fit" is a different answer from "it is too big": one is about this batch,
// the other about the whole store. Both are refusals before a byte is stored.
function fitsQuota({ used = 0, quota = 0, incoming = 0 } = {}) {
  const need = Number(incoming) || 0;
  const cap = Number(quota) || 0;
  if (cap <= 0) return true;
  return (Number(used) || 0) + need <= cap;
}

function quotaRefusal({ used = 0, quota = 0, incoming = 0 } = {}) {
  const mb = (n) => Math.round(Number(n) / 1048576);
  const err = new Error(
    `Hosted storage is nearly full: ${mb(used)} MB of ${mb(quota)} MB used, and this upload needs ${mb(incoming)} MB. `
    + 'Delete posted videos, or raise STORAGE_QUOTA_GB.',
  );
  err.statusCode = 507;
  err.code = 'STORAGE_QUOTA_EXCEEDED';
  return err;
}

module.exports = { quotaBytes, fitsQuota, quotaRefusal, DEFAULT_S3_GB, GB };
