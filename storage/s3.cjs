// S3-compatible object storage - Cloudflare R2, Backblaze B2, MinIO, or S3 itself.
//
// Why no SDK: this app ships four dependencies and stages node_modules into a desktop
// installer. SigV4 is a handful of HMACs over a canonical string; an SDK would be a
// megabyte of retry and multipart machinery for one PUT and one DELETE.
//
// Why a public base URL instead of presigned links: the queue stores the video's URL in
// its row at upload time (server.cjs), and a post can run days later. A presigned URL
// lives 7 days at most, so a row written today would be a 403 by the weekend. The bucket
// is therefore served publicly (r2.dev, or a custom domain) and the key - not a signature
// - is what the row remembers.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// AWS4-HMAC-SHA256's own key ladder: date, region, service, terminal.
function signingKey(secret, dateStamp, region, service = 's3') {
  return hmac(hmac(hmac(hmac('AWS4' + secret, dateStamp), region), service), 'aws4_request');
}

// RFC 3986, with the one exception S3 makes: a '/' inside an object key stays a '/',
// because it separates path segments rather than naming a character.
function uriEncode(value, keepSlash = false) {
  let out = '';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlash && ch === '/')) out += ch;
    else out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

// A key is encoded segment by segment, so a slash keeps its meaning and a space does not.
const encodeKey = (key) => String(key).split('/').map((p) => uriEncode(p)).join('/');

// Sorted and encoded once: the same string signs the request and appears in its url.
function queryString(query) {
  return Object.keys(query || {})
    .map((k) => [uriEncode(k), uriEncode(query[k])])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => k + '=' + v)
    .join('&');
}

// 2023-12-02T11:15:00.000Z -> 20231202T111500Z, the only timestamp SigV4 accepts.
function amzStamp(when) {
  return new Date(when).toISOString().replace(/[:-]|\.\d{3}/g, '');
}

// The canonical request is the part of SigV4 that gets misremembered: lowercased header
// names in sorted order, values with runs of whitespace collapsed, one blank line between
// the header block and the signed-header list. Everything after it is arithmetic, so it
// is spelled out here where it can be read back against the spec.
function canonicalRequest({ method, pathname, query, headers, payloadHash }) {
  const lookup = {};
  for (const [k, v] of Object.entries(headers)) lookup[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const names = Object.keys(lookup).sort();
  const canonicalHeaders = names.map((n) => n + ':' + lookup[n] + '\n').join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = queryString(query);
  const canonical = [method, pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  return { canonical, signedHeaders };
}

function signRequest({ method, pathname, query = {}, headers, payloadHash, accessKeyId, secretAccessKey, region, when, service = 's3' }) {
  const amzDate = amzStamp(when);
  const dateStamp = amzDate.slice(0, 8);
  const all = { ...headers, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const { canonical, signedHeaders } = canonicalRequest({ method, pathname, query, headers: all, payloadHash });
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const signature = crypto.createHmac('sha256', signingKey(secretAccessKey, dateStamp, region, service)).update(stringToSign).digest('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// One request, no redirects: a PUT that lands on another host was signed for the wrong
// host and would be rejected there anyway.
function send(url, { method, headers, body, timeoutMs = 300_000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'http:' ? http : https;
    const req = lib.request({
      method,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: target.pathname + target.search,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('S3 request timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body && typeof body.pipe === 'function') {
      body.on('error', (e) => req.destroy(e));
      body.pipe(req);
    } else {
      req.end(body || undefined);
    }
  });
}

// A list response is XML, so a token can arrive escaped; it is re-encoded when sent back.
const unescapeXml = (s) => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, '&');

const VIDEO_EXT = /^\.(mp4|mov|m4v|webm|mkv|avi)$/i;

// Keys are generated here, never taken from a filename: two videos called reel.mp4 on one
// page would otherwise be one object, and the second upload would overwrite the first
// while its queue row still promised the old bytes.
function objectKey(folder, filename, ext) {
  const suffix = Math.random().toString(16).slice(2, 10);
  const base = String(filename || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(0, 60) || 'video';
  const clean = VIDEO_EXT.test(ext || '') ? String(ext).toLowerCase() : '.mp4';
  const leaf = base.toLowerCase().endsWith(clean) ? base : base + clean;
  const prefix = String(folder || '').replace(/^\/+|\/+$/g, '');
  const name = suffix + '-' + leaf;
  return prefix ? prefix + '/' + name : name;
}

function s3Store({
  endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  publicBase,
  now = () => new Date(),
  timeoutMs = 300_000,
}) {
  const base = new URL(String(endpoint));
  const basePath = base.pathname.replace(/\/+$/, '');
  const objectPath = (key) => basePath + '/' + uriEncode(bucket) + '/' + encodeKey(key);
  const objectUrl = (key) => String(publicBase || '').replace(/\/+$/, '') + '/' + encodeKey(key);

  async function request(method, pathname, { query, headers = {}, body, payloadHash = sha256Hex('') } = {}) {
    const signed = signRequest({
      method,
      pathname,
      query,
      // Only the API host is signed: the public base is a different hostname entirely.
      headers: { host: base.host, ...headers },
      payloadHash,
      accessKeyId,
      secretAccessKey,
      region,
      when: now(),
    });
    const qs = queryString(query);
    return send(base.protocol + '//' + base.host + pathname + (qs ? '?' + qs : ''), { method, headers: signed, body, timeoutMs });
  }

  const call = (method, key, opts = {}) => request(method, objectPath(key), opts);

  return {
    kind: 's3',
    bucket,

    // A local file becomes an object: { ref, url, bytes }. The ref is the key, because
    // that is the only thing a later delete needs; the url is what the queue streams from.
    async upload(filePath, { folder } = {}) {
      const size = fs.statSync(filePath).size;
      const key = objectKey(folder, path.basename(filePath), path.extname(filePath));
      const res = await call('PUT', key, {
        headers: { 'content-length': String(size), 'content-type': 'video/mp4' },
        body: fs.createReadStream(filePath),
        // A streamed body cannot be hashed before it is sent; S3 accepts the literal
        // UNSIGNED-PAYLOAD over TLS, and the signed length above is what proves the file.
        payloadHash: 'UNSIGNED-PAYLOAD',
      });
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`S3 upload failed: HTTP ${res.status} ${String(res.text || '').slice(0, 180)}`), { status: res.status });
      }
      return { ref: key, url: objectUrl(key), bytes: size };
    },

    // Rows written by other storages can hold a full url; both shapes answer here.
    getUrl(refOrUrl) {
      const s = String(refOrUrl || '');
      if (/^https?:\/\//i.test(s)) return s;
      return s ? objectUrl(s) : '';
    },

    // What the bucket actually holds, by listing it. The queue cannot answer this: a row
    // deleted while its object lingered, or a delete that failed, is invisible there, and
    // the whole point of the number is to stop before a free allowance becomes a bill.
    // One page of 1,000 objects is around 10 GB of clips, so this is one or two calls.
    async usage({ prefix = '' } = {}) {
      const root = basePath + '/' + uriEncode(bucket);
      let token = '';
      let bytes = 0;
      let objects = 0;
      for (let page = 0; page < 50; page += 1) {
        const query = { 'list-type': '2', 'max-keys': '1000' };
        if (prefix) query.prefix = prefix;
        if (token) query['continuation-token'] = token;
        const res = await request('GET', root, { query });
        if (res.status < 200 || res.status >= 300) {
          throw Object.assign(new Error(`S3 list failed: HTTP ${res.status} ${String(res.text || '').slice(0, 180)}`), { status: res.status });
        }
        for (const m of String(res.text || '').matchAll(/<Size>(\d+)<\/Size>/g)) bytes += Number(m[1]);
        const keyCount = /<KeyCount>(\d+)<\/KeyCount>/.exec(String(res.text || ''));
        objects += keyCount ? Number(keyCount[1]) : (String(res.text || '').match(/<Key>/g) || []).length;
        // The listing is XML, and a continuation token comes back escaped - it is passed
        // straight back into the next query, where it is re-encoded once.
        const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(String(res.text || ''));
        const truncated = /<IsTruncated>true<\/IsTruncated>/i.test(String(res.text || ''));
        token = truncated && next ? unescapeXml(next[1]) : '';
        if (!token) break;
      }
      return { bytes, objects };
    },

    async delete(ref) {
      const key = String(ref || '').trim();
      if (!key) throw new Error('S3 delete needs an object key');
      const res = await call('DELETE', key);
      // 404 is the honest answer when the object was already gone, and the caller still
      // has a database row to settle.
      if (res.status === 404) return { deleted: false, result: 'not found' };
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`S3 delete failed: HTTP ${res.status} ${String(res.text || '').slice(0, 180)}`), { status: res.status });
      }
      return { deleted: true, result: 'ok' };
    },
  };
}

module.exports = { s3Store, signRequest, canonicalRequest, signingKey, uriEncode, objectKey, amzStamp };
