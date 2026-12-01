// Signed Cloudinary upload, over the wire, with nothing but node builtins.
//
// Why not the cloudinary npm package: this app ships four dependencies, and the desktop
// build stages node_modules into an installer. A signature is one sha1 over sorted
// key=value pairs - pulling in an SDK to avoid that would be worse, not better.
//
// Why streaming: the queue's own ceiling is 2 GB per clip and a hosted container is often
// given 512 MB of RAM. Buffering the file to build a request body would swap the container
// before a byte reached Cloudinary, so the body is an async iterable and the file part goes
// last - which is also what lets the request start before the file has been read.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// cloudinary://api_key:api_secret@cloud_name
function parseCldUrl(value) {
  const s = String(value || '').trim();
  const m = /^cloudinary:\/\/([^:@/]+):([^@/]+)@([\w.~-]+)\/?$/i.exec(s);
  if (!m) throw new Error('CLOUDINARY_URL must look like cloudinary://api_key:api_secret@cloud_name');
  return { apiKey: decodeURIComponent(m[1]), apiSecret: decodeURIComponent(m[2]), cloudName: m[3] };
}

// The same three values a URL carries, accepted loose so a deployment can set them as three
// variables instead of one. Nothing here is ever logged: a thrown message names the missing
// field, never the one that was given.
function requireCreds({ cloudName, apiKey, apiSecret }) {
  const missing = [
    !String(cloudName || '').trim() && 'CLOUDINARY_CLOUD_NAME',
    !String(apiKey || '').trim() && 'CLOUDINARY_API_KEY',
    !String(apiSecret || '').trim() && 'CLOUDINARY_API_SECRET',
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`Cloudinary is missing ${missing.join(', ')} - set CLOUDINARY_URL or all three`);
  }
  return {
    cloudName: String(cloudName).trim(),
    apiKey: String(apiKey).trim(),
    apiSecret: String(apiSecret).trim(),
  };
}

// Cloudinary's signing rule: take the parameters being sent - excluding file, api_key,
// resource_type, cloud_name, signature and unsigned - sort them by key, join as k=v with
// &, append the api_secret, and sha1. Getting the exclusion list wrong yields a signature
// that looks perfectly formed and is rejected with a message that names none of this.
const UNSIGNED = new Set(['api_key', 'resource_type', 'cloud_name', 'signature', 'unsigned', 'file']);

function signParams(params, secret) {
  const keys = Object.keys(params)
    .filter((k) => !UNSIGNED.has(k) && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort();
  const raw = keys.map((k) => `${k}=${params[k]}`).join('&') + String(secret);
  return crypto.createHash('sha1').update(raw, 'utf8').digest('hex');
}

// A field name starting with __ configures the frame and is never sent as a field.
function frameHeader(fields, boundary) {
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (name.startsWith('__')) continue;
    if (value === undefined || value === null || value === '') continue;
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  }
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fields.__filename || 'video.mp4'}"\r\nContent-Type: video/mp4\r\n\r\n`);
  return Buffer.from(parts.join(''), 'utf8');
}

function frameTrailer(boundary) {
  return Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
}

async function* iterateFile(filePath, chunkBytes = 1 << 20) {
  const handle = fs.createReadStream(filePath, { highWaterMark: chunkBytes });
  try {
    for await (const chunk of handle) yield chunk;
  } finally {
    handle.destroy();
  }
}

function bodyIterator(header, source, trailer) {
  return (async function* body() {
    yield header;
    for await (const c of source) yield c;
    yield trailer;
  })();
}

function cloudinary({ url, cloudName, apiKey, apiSecret, fetchFn = fetch, base = 'https://api.cloudinary.com', now = () => Math.floor(Date.now() / 1000) }) {
  // A URL is parsed, three loose variables are taken as-is; a URL wins when both are set,
  // so a deployment cannot configure two accounts and get a coin flip.
  const cfg = url ? parseCldUrl(url) : requireCreds({ cloudName, apiKey, apiSecret });
  // Videos live under the video resource type: /v1_1/<cloud>/video/upload. Leaving that
  // segment out is a 404 with no hint of what was missing.
  const api = (kind) => `${base}/v1_1/${cfg.cloudName}/video/${kind}`;

  async function ask(kind, headers, body) {
    // duplex is only meaningful for a streaming body, and only legal with one.
    const streaming = body && typeof body === 'object' && Symbol.asyncIterator in body;
    const res = await fetchFn(api(kind), { method: 'POST', headers, body, ...(streaming ? { duplex: 'half' } : {}) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = { _raw: String(text).slice(0, 200) }; }
    if (!res.ok || json.error) {
      throw Object.assign(new Error(`Cloudinary ${kind} failed: ${json?.error?.message || json?._raw || res.status}`),
        { status: res.status, code: json?.error?.http_code });
    }
    return json;
  }

  return {
    kind: 'cloudinary',
    cloudName: cfg.cloudName,

    // A local file becomes a hosted asset: { ref, url, bytes }. Both halves get stored,
    // because a row that knows only its URL can never be deleted, and a row that knows only
    // its public_id cannot be streamed from.
    async upload(filePath, { folder, publicId } = {}) {
      if (!folder) throw new Error('Cloudinary upload needs a folder');
      const size = fs.statSync(filePath).size;
      const params = { folder, timestamp: now() };
      if (publicId) params.public_id = publicId;
      const boundary = 'fbposter' + crypto.randomBytes(12).toString('hex');
      const header = frameHeader({
        ...params, signature: signParams(params, cfg.apiSecret), api_key: cfg.apiKey, resource_type: 'video',
        __filename: path.basename(filePath),
      }, boundary);
      const json = await ask('upload', { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        bodyIterator(header, iterateFile(filePath), frameTrailer(boundary)));
      if (!json.public_id || !json.secure_url) throw new Error('Cloudinary answered without a public_id or a secure_url');
      if (!/^https?:\/\//i.test(String(json.secure_url))) {
        throw new Error(`Cloudinary returned something that is not a url: ${String(json.secure_url).slice(0, 60)}`);
      }
      // Cloudinary's own count of the bytes it kept. Without this comparison a connection
      // cut halfway would be filed as a shorter video and posted as one.
      if (Number.isFinite(Number(json.bytes)) && Number(json.bytes) !== size) {
        throw Object.assign(new Error(`Cloudinary stored ${json.bytes} bytes of a ${size} byte file`), { code: 'TRUNCATED' });
      }
      return { ref: json.public_id, url: json.secure_url, bytes: Number(json.bytes || size), version: json.version };
    },

    // The secure_url is already something a browser can range-request, so there is nothing
    // to look up. This exists so both storages answer the same three questions.
    getUrl(refOrUrl) { return String(refOrUrl || ''); },

    async delete(ref) {
      if (!ref) throw new Error('Cloudinary delete needs a public_id');
      const params = { public_id: String(ref), timestamp: now() };
      const body = new URLSearchParams({ ...params, api_key: cfg.apiKey, signature: signParams(params, cfg.apiSecret) }).toString();
      const json = await ask('destroy', { 'Content-Type': 'application/x-www-form-urlencoded' }, body);
      // 'not found' is the honest answer when the asset was already gone, and the caller
      // still has a database row to settle.
      return { deleted: json.result === 'ok', result: json.result };
    },
  };
}

module.exports = { cloudinary, parseCldUrl, requireCreds, signParams, frameHeader, frameTrailer, bodyIterator, iterateFile, UNSIGNED };
