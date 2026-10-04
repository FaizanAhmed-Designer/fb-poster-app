// The storage interface, tested against a stand-in for Cloudinary on localhost.
//
// There is no Cloudinary account in this build and no reason there should be one to test
// against: what is being verified is the signature rule, the multipart framing, the shape
// of the answer the queue stores, and the two ways an upload lies about itself (a non-200,
// and a byte count that does not match the file).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { parseCldUrl, signParams, cloudinary } = require('../storage/cloudinary.cjs');
const { localStorage, inside } = require('../storage/local.cjs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fbstore-'));
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });

test('CLOUDINARY_URL parses, and says what is wrong when it does not', () => {
  assert.deepEqual(parseCldUrl('cloudinary://771234567890123:s3cr3t@my-cloud'),
    { apiKey: '771234567890123', apiSecret: 's3cr3t', cloudName: 'my-cloud' });
  assert.deepEqual(parseCldUrl('cloudinary://key:p%40ss@cloud'), { apiKey: 'key', apiSecret: 'p@ss', cloudName: 'cloud' },
    'a secret with @ has to be percent-encoded in the URL and decoded back');
  for (const bad of ['', 'cloudinary://cloud', 'cloudinary://key@cloud', 'https://example/x', 'cloudinary://:secret@cloud']) {
    assert.throws(() => parseCldUrl(bad), /CLOUDINARY_URL/, `${JSON.stringify(bad)} must be refused`);
  }
});

test('the signature is the sha1 of sorted k=v pairs with the secret glued on the end', () => {
  const preimage = 'folder=fba/1234&timestamp=1700000000THESECRET';
  assert.equal(signParams({ timestamp: 1700000000, folder: 'fba/1234' }, 'THESECRET'),
    crypto.createHash('sha1').update(preimage, 'utf8').digest('hex'),
    'the test states the exact string Cloudinary hashes; if this differs, uploads are rejected for a reason the API never names');
  assert.equal(signParams({ b: 2, a: 1, api_key: 'nope', resource_type: 'video', signature: 'x', unsigned: true, file: 'bytes', c: '' }, 'K'),
    signParams({ c: undefined, a: 1, b: 2 }, 'K'), 'api_key, resource_type, signature, unsigned, file and empty values do not participate');
  assert.notEqual(signParams({ folder: 'a' }, 'K1'), signParams({ folder: 'a' }, 'K2'), 'the secret is in the digest');
});

// A Cloudinary stand-in: records the request, answers with a fixed body.
function stub(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      handler(req, res, seen[seen.length - 1]);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port, base: `http://127.0.0.1:${server.address().port}` })));
}

test('upload streams the file last, signs what it sent, and reports what Cloudinary kept', async () => {
  const file = path.join(TMP, 'reel.mp4');
  const bytes = Buffer.alloc(300 * 1024, 7);
  fs.writeFileSync(file, bytes);
  const FILE_BYTES = 300 * 1024;
  const stubbed = await stub((req, res, s) => {
    // Report the length of the file part only, the way Cloudinary does - not the length of
    // the whole request, which is framing plus fields plus file.
    const boundary = /boundary=(.+)$/.exec(s.headers['content-type'])[1];
    const payload = s.body.slice(
      s.body.indexOf(Buffer.from('Content-Type: video/mp4\r\n\r\n')) + 'Content-Type: video/mp4\r\n\r\n'.length,
      s.body.length - Buffer.from(`\r\n--${boundary}--\r\n`).length,
    );
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ public_id: 'fba/1234/reel', secure_url: 'https://res.cloudinary.com/x/v1/fba/1234/reel.mp4', bytes: payload.length }));
  });
  try {
    const store = cloudinary({ url: 'cloudinary://key:secret@cloud', base: stubbed.base, now: () => 1700000000 });
    const r = await store.upload(file, { folder: 'fba/1234' });
    assert.equal(r.ref, 'fba/1234/reel', 'the public_id is what delete needs later, so it is what the queue stores');
    assert.match(r.url, /^https:\/\/res\.cloudinary\.com/);
    assert.equal(r.bytes, bytes.length);
    const s = stubbed.seen[0];
    assert.equal(s.url, '/v1_1/cloud/video/upload', 'videos go under the video resource type, not the default one');
    const body = s.body.toString('latin1');
    assert.match(body, /name="folder"\r\n\r\nfba\/1234\r\n/, 'the folder is a field, so assets do not all land in one pile');
    assert.match(body, /name="signature"\r\n\r\n[0-9a-f]{40}\r\n/);
    assert.match(body, /name="api_key"\r\n\r\nkey\r\n/);
    assert.doesNotMatch(body, /name="__filename"|name="__boundary"/, 'framing hints are not form fields');
    assert.ok(body.indexOf('name="file"') > body.indexOf('name="signature"'),
      'the file part must come last - that is what lets the request start before the file is read');
    assert.match(s.headers['content-type'], /^multipart\/form-data; boundary=/);
    const boundary = /boundary=(.+)$/.exec(s.headers['content-type'])[1];
    assert.ok(body.endsWith(`\r\n--${boundary}--\r\n`), 'the closing boundary must terminate the body');
    // The file part has to be the file: header framing either side or a chunk lost in
    // transit is a corrupt reel that neither side reports as an error.
    const marker = 'Content-Type: video/mp4\r\n\r\n';
    const payload = s.body.slice(s.body.indexOf(marker) + marker.length, s.body.length - `\r\n--${boundary}--\r\n`.length);
    assert.equal(payload.length, bytes.length);
    assert.ok(payload.equals(bytes), 'the bytes that arrived are the bytes that were read');
  } finally { stubbed.server.close(); }
});

test('an upload that Cloudinary truncated is an error, not a shorter video', async () => {
  const file = path.join(TMP, 'long.mp4');
  fs.writeFileSync(file, Buffer.alloc(1000, 1));
  const stubbed = await stub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ public_id: 'p', secure_url: 'https://res.c/x', bytes: 640 }));
  });
  try {
    const store = cloudinary({ url: 'cloudinary://key:secret@cloud', base: stubbed.base });
    await assert.rejects(() => store.upload(file, { folder: 'f' }), /640.*1000|stored/i);
  } finally { stubbed.server.close(); }
});

test('an answer without a usable url or id is refused before it reaches the queue', async () => {
  const file = path.join(TMP, 'ok.mp4');
  fs.writeFileSync(file, Buffer.alloc(16, 1));
  const answers = [
    { public_id: 'p', secure_url: 'res.cloudinary.com/no-scheme' },
    { secure_url: 'https://res.c/x' },
    { public_id: 'p' },
  ];
  for (const answer of answers) {
    const stubbed = await stub((req, res) => { res.writeHead(200); res.end(JSON.stringify(answer)); });
    try {
      const store = cloudinary({ url: 'cloudinary://key:secret@cloud', base: stubbed.base });
      await assert.rejects(() => store.upload(file, { folder: 'f' }), /public_id|secure_url|not a url/);
    } finally { stubbed.server.close(); }
  }
});

test('a rejected upload reports Cloudinary\'s reason', async () => {
  const file = path.join(TMP, 'bad.mp4');
  fs.writeFileSync(file, Buffer.alloc(8, 1));
  const stubbed = await stub((req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid signature', http_code: 400 } }));
  });
  try {
    const store = cloudinary({ url: 'cloudinary://key:secret@cloud', base: stubbed.base });
    await assert.rejects(() => store.upload(file, { folder: 'f' }), /Invalid signature/);
  } finally { stubbed.server.close(); }
});

test('delete is signed the same way and reports what came back', async () => {
  const stubbed = await stub((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: 'ok' }));
  });
  try {
    const store = cloudinary({ url: 'cloudinary://key:secret@cloud', base: stubbed.base, now: () => 1700000000 });
    assert.deepEqual(await store.delete('fba/1234/reel'), { deleted: true, result: 'ok' });
    const s = stubbed.seen[0];
    assert.equal(s.url, '/v1_1/cloud/video/destroy');
    const form = new URLSearchParams(s.body.toString('utf8'));
    assert.equal(form.get('public_id'), 'fba/1234/reel');
    assert.equal(form.get('signature'), signParams({ public_id: 'fba/1234/reel', timestamp: 1700000000 }, 'secret'));
    await assert.rejects(() => store.delete(''), /public_id/);
  } finally { stubbed.server.close(); }
});

test('local storage leaves anything outside the upload folder alone', async () => {
  const root = path.join(TMP, 'uploads');
  fs.mkdirSync(root, { recursive: true });
  const mine = path.join(root, 'a.mp4');
  fs.writeFileSync(mine, 'x');
  const theirs = path.join(TMP, 'the-user-folder.mp4');
  fs.writeFileSync(theirs, 'x');
  const store = localStorage({ uploadRoot: root });

  assert.equal(inside(root, mine), true);
  assert.equal(inside(root, theirs), false);
  assert.equal(inside(root, path.join(root, '..', 'escape.mp4')), false, 'a .. in the path is not inside anything');
  assert.equal(inside(root, root), false, 'the folder itself is not a file in it');

  const up = await store.upload(mine);
  assert.equal(up.ref, mine);
  assert.equal(up.url, '', 'a local asset has no URL; the app serves it at /uploads/<id>');
  assert.equal((await store.delete(theirs)).removed, false, 'a file the user owns is not this module\'s to delete');
  assert.equal(fs.existsSync(theirs), true);
  assert.equal((await store.delete(mine)).removed, true);
  assert.equal(fs.existsSync(mine), false);
  assert.equal((await store.delete(mine)).removed, false, 'deleting twice is not an error, it is already gone');
});
