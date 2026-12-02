// S3-compatible storage, tested against a stand-in for the bucket's API on localhost.
//
// There is no R2 account in this build and no reason there should be one to test against:
// what is verified here is the canonical request SigV4 actually hashes, the shape of the
// answer the queue stores, and the three ways an upload lies about itself (a non-2xx, a
// delete of something already gone, and a key that two uploads would share).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { s3Store, signRequest, canonicalRequest, uriEncode, objectKey, amzStamp } = require('../storage/s3.cjs');
const { storageFor } = require('../storage/index.cjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fbs3-'));
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });

const CREDS = {
  endpoint: 'https://account.r2.cloudflarestorage.com',
  bucket: 'fb-poster-videos',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secretEXAMPLEKEY',
  region: 'auto',
  publicBase: 'https://pub-abc123.r2.dev',
};

// A bucket stand-in: records the request, answers with whatever the handler says.
function stub(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      handler(req, res, entry);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({ server, seen, base: `http://127.0.0.1:${port}` });
  }));
}

test('the canonical request is the exact string SigV4 hashes', () => {
  const { canonical, signedHeaders } = canonicalRequest({
    method: 'PUT',
    pathname: '/fb-poster-videos/fba/1234/abc-reel.mp4',
    query: {},
    headers: {
      Host: 'account.r2.cloudflarestorage.com',
      'Content-Type': 'video/mp4',
      'x-amz-date': '20231202T111500Z',
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    },
    payloadHash: 'UNSIGNED-PAYLOAD',
  });
  // Header names lowercase, sorted, one blank line before the signed-header list - a
  // single missing newline here produces a signature that is well formed and rejected.
  assert.equal(canonical, [
    'PUT',
    '/fb-poster-videos/fba/1234/abc-reel.mp4',
    '',
    'content-type:video/mp4',
    'host:account.r2.cloudflarestorage.com',
    'x-amz-content-sha256:UNSIGNED-PAYLOAD',
    'x-amz-date:20231202T111500Z',
    '',
    'content-type;host;x-amz-content-sha256;x-amz-date',
    'UNSIGNED-PAYLOAD',
  ].join('\n'));
  assert.equal(signedHeaders, 'content-type;host;x-amz-content-sha256;x-amz-date');
});

test('the authorization header carries the scope, the signed headers and a real signature', () => {
  const headers = signRequest({
    method: 'DELETE',
    pathname: '/fb-poster-videos/a/b.mp4',
    headers: { host: 'account.r2.cloudflarestorage.com' },
    payloadHash: crypto.createHash('sha256').update('').digest('hex'),
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secretEXAMPLEKEY',
    region: 'auto',
    when: new Date('2023-12-02T11:15:00Z'),
  });
  assert.equal(headers['x-amz-date'], '20231202T111500Z', 'the only timestamp format SigV4 accepts');
  assert.match(headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20231202\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  const other = signRequest({
    method: 'DELETE',
    pathname: '/fb-poster-videos/a/b.mp4',
    headers: { host: 'account.r2.cloudflarestorage.com' },
    payloadHash: crypto.createHash('sha256').update('').digest('hex'),
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'a-different-secret',
    region: 'auto',
    when: new Date('2023-12-02T11:15:00Z'),
  });
  assert.notEqual(headers.authorization, other.authorization, 'the secret is in the signature');
});

test('keys are prefixed, encoded, and never shared between two uploads', () => {
  assert.equal(uriEncode('a b/c.mp4'), 'a%20b%2Fc.mp4');
  assert.equal(uriEncode('a b/c.mp4', true), 'a%20b/c.mp4');
  assert.equal(uriEncode('reel(1).mp4'), 'reel%281%29.mp4');
  const a = objectKey('fb-poster/admin/1234', 'my reel.mp4', '.mp4');
  const b = objectKey('fb-poster/admin/1234', 'my reel.mp4', '.mp4');
  assert.match(a, /^fb-poster\/admin\/1234\/[0-9a-f]+-my-reel\.mp4$/);
  assert.notEqual(a, b, 'two clips with one filename must not become one object');
  assert.equal(objectKey('/fb-poster/x/', 'clip.mov', '.mov').startsWith('fb-poster/x/'), true);
  assert.equal(objectKey('', 'clip.exe', '.exe').endsWith('.mp4'), true, 'an extension outside the video set falls back to .mp4');
  assert.equal(amzStamp(new Date('2023-12-02T11:15:00Z')), '20231202T111500Z');
});

test('upload streams the file to the bucket and reports the key and the public url', async () => {
  const file = path.join(TMP, 'reel.mp4');
  const bytes = Buffer.alloc(120 * 1024, 9);
  fs.writeFileSync(file, bytes);
  const stubbed = await stub((req, res) => { res.writeHead(200, { etag: '"abc"' }); res.end(); });
  try {
    const store = s3Store({ ...CREDS, endpoint: stubbed.base, now: () => new Date('2023-12-02T11:15:00Z') });
    const out = await store.upload(file, { folder: 'fb-poster/admin/1234' });
    const seen = stubbed.seen[0];
    assert.equal(seen.method, 'PUT');
    assert.match(seen.url, /^\/fb-poster-videos\/fb-poster\/admin\/1234\/[0-9a-f]+-reel\.mp4$/,
      'the folder is part of the key, so assets do not all land in one pile');
    assert.equal(seen.headers['content-length'], String(bytes.length), 'the length proves the whole file was sent');
    assert.equal(seen.headers['content-type'], 'video/mp4');
    assert.equal(seen.headers['x-amz-content-sha256'], 'UNSIGNED-PAYLOAD');
    assert.match(seen.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    assert.ok(seen.body.equals(bytes), 'the bucket must receive the file, not a truncated prefix');
    assert.equal(out.ref, seen.url.replace('/fb-poster-videos/', ''), 'the ref is what a later delete needs');
    assert.equal(out.url, `${CREDS.publicBase}/${out.ref}`, 'the row stores a url the queue can range-request');
    assert.equal(out.bytes, bytes.length);
  } finally { stubbed.server.close(); }
});

test('a failed upload is an error, not a row pointing at nothing', async () => {
  const file = path.join(TMP, 'bad.mp4');
  fs.writeFileSync(file, Buffer.alloc(10, 1));
  const stubbed = await stub((req, res) => { res.writeHead(403); res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); });
  try {
    const store = s3Store({ ...CREDS, endpoint: stubbed.base });
    await assert.rejects(() => store.upload(file, { folder: 'x' }), /HTTP 403/);
  } finally { stubbed.server.close(); }
});

test('delete settles an already-gone object and reports a real failure', async () => {
  const stubbed = await stub((req, res) => {
    if (req.url.includes('gone')) { res.writeHead(404); res.end(); }
    else if (req.url.includes('boom')) { res.writeHead(500); res.end('nope'); }
    else { res.writeHead(204); res.end(); }
  });
  try {
    const store = s3Store({ ...CREDS, endpoint: stubbed.base });
    assert.deepEqual(await store.delete('a/ok.mp4'), { deleted: true, result: 'ok' });
    assert.equal(stubbed.seen[0].method, 'DELETE');
    assert.deepEqual(await store.delete('a/gone.mp4'), { deleted: false, result: 'not found' },
      'an asset that is already gone still has a database row to settle');
    await assert.rejects(() => store.delete('a/boom.mp4'), /HTTP 500/);
    await assert.rejects(() => store.delete(''), /object key/);
  } finally { stubbed.server.close(); }
});

test('getUrl answers for a key and passes an already-public url through', () => {
  const store = s3Store(CREDS);
  assert.equal(store.getUrl('fb-poster/a/b.mp4'), `${CREDS.publicBase}/fb-poster/a/b.mp4`);
  assert.equal(store.getUrl('fb-poster/a/my clip.mp4'), `${CREDS.publicBase}/fb-poster/a/my%20clip.mp4`);
  assert.equal(store.getUrl('https://example.com/x.mp4'), 'https://example.com/x.mp4');
  assert.equal(store.getUrl(''), '');
  assert.equal(store.kind, 's3');
});

test('an s3 deployment is refused at boot until every variable it needs is present', () => {
  const full = {
    FBPOSTER_STORAGE: 's3',
    S3_ENDPOINT: CREDS.endpoint,
    S3_BUCKET: CREDS.bucket,
    S3_KEY: CREDS.accessKeyId,
    S3_SECRET: CREDS.secretAccessKey,
    S3_PUBLIC_BASE: CREDS.publicBase,
  };
  assert.equal(storageFor(full).kind, 's3');
  assert.equal(storageFor({ ...full, FBPOSTER_STORAGE: 'auto', APP_MODE: 'hosted' }).kind, 's3',
    'a bucket named in full is an s3 deployment even without the explicit switch');
  for (const key of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_KEY', 'S3_SECRET', 'S3_PUBLIC_BASE']) {
    const partial = { ...full };
    delete partial[key];
    assert.throws(() => storageFor(partial), new RegExp(key), `${key} missing must name the variable`);
  }
  assert.throws(() => storageFor({ ...full, S3_PUBLIC_BASE: 'pub-abc.r2.dev' }), /https/, 'a bare host is not a url');
  assert.throws(() => storageFor({ APP_MODE: 'hosted', FBPOSTER_STORAGE: 'tapes' }), /auto, cloudinary, disk or s3/,
    'a typo is a config error, not a silent fallback');
});
