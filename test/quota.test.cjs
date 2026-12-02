// The hosted ceiling: how many bytes a bucket is allowed to hold, what the refusal says,
// and the one place the number is read from - the bucket's own listing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { quotaBytes, fitsQuota, quotaRefusal, DEFAULT_S3_GB } = require('../storage/quota.cjs');
const { s3Store } = require('../storage/s3.cjs');

const ROOT = path.join(__dirname, '..');
const GB = 1024 ** 3;

const CREDS = {
  endpoint: 'https://account.r2.cloudflarestorage.com',
  bucket: 'fb-poster-videos',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secretEXAMPLEKEY',
  region: 'auto',
  publicBase: 'https://pub-abc123.r2.dev',
};

test('the cap is the bucket\'s free allowance by default, and only where a bill exists', () => {
  assert.equal(quotaBytes({}, 's3'), DEFAULT_S3_GB * GB, 'an s3 bucket defaults to its 10 GB free tier');
  assert.equal(DEFAULT_S3_GB, 10);
  assert.equal(quotaBytes({}, 'cloudinary'), 0, 'Cloudinary is bounded by credits, not by this cap');
  assert.equal(quotaBytes({}, 'local'), 0, 'a local disk has its own reserve guard');
  assert.equal(quotaBytes({ STORAGE_QUOTA_GB: '25' }, 's3'), 25 * GB);
  assert.equal(quotaBytes({ STORAGE_QUOTA_GB: '0.5' }, 's3'), Math.round(0.5 * GB));
  assert.equal(quotaBytes({ STORAGE_QUOTA_GB: '0' }, 's3'), 0, 'zero is how the cap is turned off');
  assert.equal(quotaBytes({ STORAGE_QUOTA_GB: 'off' }, 's3'), 0);
  assert.throws(() => quotaBytes({ STORAGE_QUOTA_GB: 'ten' }, 's3'), /STORAGE_QUOTA_GB/,
    'a typo must not silently mean unlimited');
  assert.throws(() => quotaBytes({ STORAGE_QUOTA_GB: '-1' }, 's3'), /STORAGE_QUOTA_GB/);
});

test('a batch that exactly fills the bucket fits; one byte more does not', () => {
  const quota = 10 * GB;
  assert.equal(fitsQuota({ used: quota - 100, quota, incoming: 100 }), true);
  assert.equal(fitsQuota({ used: quota - 100, quota, incoming: 101 }), false);
  assert.equal(fitsQuota({ used: quota + 5, quota, incoming: 0 }), false, 'an over-full bucket refuses everything');
  assert.equal(fitsQuota({ used: 1, quota: 0, incoming: 9 * GB }), true, 'no cap means no refusal');
  assert.equal(fitsQuota({}), true, 'no numbers is not a refusal');
});

test('the refusal names the numbers instead of a provider invoice', () => {
  const err = quotaRefusal({ used: 9.5 * GB, quota: 10 * GB, incoming: 0.9 * GB });
  assert.equal(err.statusCode, 507);
  assert.equal(err.code, 'STORAGE_QUOTA_EXCEEDED');
  assert.match(err.message, /9728 MB of 10240 MB used/);
  assert.match(err.message, /needs 922 MB/);
  assert.match(err.message, /Delete posted videos/);
  assert.match(err.message, /STORAGE_QUOTA_GB/, 'the way out has to be named too');
});

// A bucket that answers ListObjectsV2, recording the query it was asked.
function listing(pages) {
  const seen = [];
  let i = 0;
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end(pages[Math.min(i, pages.length - 1)]);
    i += 1;
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, seen, base: `http://127.0.0.1:${server.address().port}` });
  }));
}

test('usage sums what the bucket holds, and follows the listing past the first page', async () => {
  const page1 = '<?xml version="1.0"?><ListBucketResult><Name>fb-poster-videos</Name>'
    + '<IsTruncated>true</IsTruncated><KeyCount>2</KeyCount>'
    + '<Contents><Key>a/1.mp4</Key><Size>100</Size></Contents>'
    + '<Contents><Key>a/2.mp4</Key><Size>250</Size></Contents>'
    + '<NextContinuationToken>tok+en/1</NextContinuationToken></ListBucketResult>';
  const page2 = '<?xml version="1.0"?><ListBucketResult>'
    + '<IsTruncated>false</IsTruncated><KeyCount>1</KeyCount>'
    + '<Contents><Key>b/3.mp4</Key><Size>400</Size></Contents></ListBucketResult>';
  const stubbed = await listing([page1, page2]);
  try {
    const store = s3Store({ ...CREDS, endpoint: stubbed.base });
    const out = await store.usage();
    assert.deepEqual(out, { bytes: 750, objects: 3 });
    assert.match(stubbed.seen[0].url, /^\/fb-poster-videos\?.*list-type=2/);
    assert.match(stubbed.seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    assert.match(stubbed.seen[1].url, /continuation-token=tok%2Ben%2F1/,
      'the token comes back escaped and is re-encoded exactly once');
  } finally { stubbed.server.close(); }
});

test('an empty bucket is zero, and a listing that is not allowed is an error to fall back from', async () => {
  const empty = await listing(['<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>']);
  try {
    assert.deepEqual(await s3Store({ ...CREDS, endpoint: empty.base }).usage(), { bytes: 0, objects: 0 });
  } finally { empty.server.close(); }

  const denied = http.createServer((req, res) => { res.writeHead(403); res.end('<Error><Code>AccessDenied</Code></Error>'); });
  await new Promise((r) => denied.listen(0, '127.0.0.1', r));
  try {
    const store = s3Store({ ...CREDS, endpoint: `http://127.0.0.1:${denied.address().port}` });
    await assert.rejects(() => store.usage(), /HTTP 403/);
  } finally { denied.close(); }
});

test('the server refuses the upload before it writes a row, and reports the cap', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
  const guard = src.indexOf('if (!fitsQuota(');
  // The next insert after the guard is the one this route would have written.
  const insert = src.indexOf('insert into queue (user_id, file_path', guard);
  assert.ok(guard > 0, 'the upload route checks the quota');
  assert.ok(insert > guard, 'and does it before the row exists, not after the bytes were billed');
  assert.match(src.slice(guard - 900, guard), /STORAGE_QUOTA_BYTES > 0/);
  assert.match(src, /code: refusal\.code/, 'the refusal carries the code the UI acts on');
  assert.match(src, /remote: \{ \.\.\.remote, quotaBytes: STORAGE_QUOTA_BYTES \}/, '/api/storage reports what is used and what is allowed');
  assert.match(src, /remoteUsageCache = \{ at: 0, value: null \};[\s\S]{0,80}getSettings/, 'a finished upload invalidates the cached total');
});
