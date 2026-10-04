const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
const sched = fs.readFileSync(path.join(ROOT, 'scheduler.cjs'), 'utf8');
const localdb = fs.readFileSync(path.join(ROOT, 'localdb.cjs'), 'utf8');
const accounts = fs.readFileSync(path.join(ROOT, 'accounts.cjs'), 'utf8');
const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

// The pure decisions live in importWindow.cjs / postFailure.cjs / postOutcome.cjs
// and are tested directly. These tests guard the WIRING, which is where a rolling
// window silently regresses back to "import the whole folder".

test('folder import admits through the rolling window, not the whole folder', () => {
  assert.match(server, /planAdmission\(\{ batch: s\.import_batch_size, active: /,
    'importFolder must decide admissions with the page window');
  assert.match(server, /from queue where user_id = \$1 and page_id = \$2 and status in \('queued','processing'\)/,
    'only live rows may occupy the window — a parked failure must not shrink it forever');
  assert.match(server, /waiting, batch: s\.import_batch_size/, 'the result must report what stayed in the folder');
});

test('the preview tells the truth about the window', () => {
  assert.match(server, /const applyWindow = async \(videos\)/, 'folder verify must apply the same window');
  assert.match(server, /window: \{ batch: s\.import_batch_size, active: rows\[0\]\.n/, 'verify must report the window');
  assert.match(appjs, /win\.importing\} will queue now/, 'the review step must show how many actually queue');
});

test('folder passes are serialised because each one renames files in place', () => {
  assert.match(server, /let importChain = Promise\.resolve\(\);/);
  assert.match(server, /const next = importChain\.then\(run, run\)/,
    'a manual load during a background sync must wait its turn instead of racing the rename');
  assert.match(server, /async function runImportFolder\(folder, pageId, page\)/);
});

test('lost and unreadable videos are parked permanently, never retried', () => {
  assert.match(sched, /err\.missingFile = true/);
  assert.match(sched, /e\.invalidVideo = true/);
  assert.match(sched, /err\.pageDisconnected = true/);
  assert.doesNotMatch(sched, /status = 'failed', error = 'Video file not found/,
    'the old bare-failed write swallowed the reason the user needs');
});

test('transient failures are rescheduled by one shared outcome writer', () => {
  assert.match(sched, /recordFailure\(\{/, 'all failure paths must go through recordFailure');
  // Every status write to 'failed' must come from postOutcome, not an ad-hoc query.
  const adhoc = (sched.match(/status = 'failed'/g) || []).length;
  assert.equal(adhoc, 0, `found ${adhoc} direct 'failed' writes in the scheduler`);
});

test('a retry lands behind the page schedule instead of jumping the queue', () => {
  assert.match(sched, /async function tailSlot\(userId, pageId/);
  assert.match(sched, /nextFreeStart\(s, rows\.map\(r => r\.scheduled_for\), now\)/);
  assert.match(sched, /return nextDaySlot\(userId, pageId, now\)/, 'tailSlot must never throw a row out of processing');
});

test('missed post times are caught up, not skipped, after the machine wakes', () => {
  assert.match(sched, /and scheduled_for <= now\(\)/, 'runDue must claim overdue rows after downtime');
  assert.match(sched, /order by scheduled_for limit 1/, 'catch-up runs oldest-first');
});

test('a user-initiated retry restores the automatic budget', () => {
  assert.match(server, /async function grantFreshAttempts\(ids\)/);
  assert.match(server, /set attempts = 0, error = null where id = ANY\(\$1::uuid\[\]\)/);
  assert.match(server, /await grantFreshAttempts\(\[req\.params\.id\]\);/, 'Post Now / Retry must reset attempts');
});

test('schema + settings carry the new fields', () => {
  assert.match(localdb, /page_settings add column if not exists import_batch_size int not null default 25/);
  assert.match(localdb, /queue add column if not exists attempts int not null default 0/);
  assert.match(accounts, /import_batch_size: require\('\.\/importWindow\.cjs'\)\.normalizeBatchSize\(body\.import_batch_size\)/);
  assert.match(accounts, /import_batch_size = excluded\.import_batch_size/);
});

test('folder hashing is cached, and the cache cannot answer a changed file', () => {
  assert.match(server, /const { createHashCache } = require\('\.\/hashCache\.cjs'\)/);
  assert.match(server, /hashFull: hashFile/, 'cached digests must be the same sha256 the queue already stores');
  assert.match(server, /async function contentHash\(fp, stat\)/);
  // Both repeated-scan sites must go through the cache; the single upload must not.
  assert.equal((server.match(/await contentHash\(fp, /g) || []).length, 2,
    'the preview and the import pass must both use the cache');
  assert.match(server, /const hash = await hashFile\(f\.path\)/, 'a one-off upload keeps hashing directly');
  assert.match(server, /FBPOSTER_HASH_CACHE/, 'a user must be able to turn it off');
  assert.match(server, /hashCache\.flush\(\)/, 'cache must be persisted after a pass and at shutdown');
  assert.match(server, /const withFlush = next\.then\(\(r\) => \{ hashCache\.flush\(\); return r; \}, \(e\) => \{ hashCache\.flush\(\); throw e; \}\)/,
    'a pass that throws must still keep what it learned');
});
