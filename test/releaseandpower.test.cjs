const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
const sched = fs.readFileSync(path.join(ROOT, 'scheduler.cjs'), 'utf8');
const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

test('the version endpoint prefers a live feed and never fails silently', () => {
  assert.match(server, /const feedUrl = process\.env\.UPDATE_FEED_URL \|\| '';/);
  assert.match(server, /via: feedUrl \? 'feed' : 'github'/);
  assert.match(server, /const bundled = live \? null : readLatestRelease\(\);/, 'a failed live check falls back to the shipped snapshot');
  assert.match(server, /source: best === local \? 'local' : \(live \? \(releaseCache\.via === 'feed' \? 'feed' : 'github'\)/, 'the answer must say where it came from');
  assert.match(server, /error: releaseCache\.error/, 'and must say so when the check failed');
  assert.match(server, /if \(req\.query\.refresh === '1' \|\| stale\) refreshReleaseCache\(\);/, 'endpoint stays instant; the check runs in the background');
});

test('nothing downloads or runs an update by itself', () => {
  // Reliability of the user's data beats convenience: the app points at the new
  // installer, and the person chooses to run it.
  assert.doesNotMatch(server, /spawn\([^)]*Setup/i, 'the app must never launch an installer');
  assert.doesNotMatch(server, /fb-poster-setup[^"']*\.exe/i, 'nor fetch the installer binary');
  assert.match(appjs, /link\.href = v\.url/, 'the UI hands over a link, not an executor');
});

// The upload path never claims the machine, so an interruption cannot leave a held-awake
// state behind. The resumable session means the cost of a shutdown is a late post, not a lost one.
test('the upload path releases the machine by simply never claiming it', () => {
  // The old finally-block released the assertion. There is no assertion to release, and this
  // asserts the replacement guarantee instead: the row always goes back to 'queued' on a
  // throw, so whatever interrupted the upload - sleep, shutdown, a crash - leaves a row the
  // next tick can pick up rather than one stuck in 'processing'.
  assert.match(sched, /update queue set status = 'queued', started_at = null where id = \$1 and status = 'processing'/);
  assert.match(sched, /finally \{\s*await releasePostLock\(\);\s*\}/, 'the cross-process lock is still released on every path');
});

test('an interrupted upload resumes from its byte offset, so powering off costs a delay not a post', () => {
  const outcome = fs.readFileSync(path.join(ROOT, 'postOutcome.cjs'), 'utf8');
  assert.match(outcome, /upload_video_id = \$5, upload_offset = \$6, upload_session_at = \$7/);
  assert.match(outcome, /keeps an in-progress resumable upload alive/i, 'the file says why the session columns exist');
  assert.match(sched, /upload_offset/, 'and the scheduler writes the offset as the upload progresses');
});

test('a gap in service is reported to the user, not discovered later', () => {
  assert.match(server, /async function reportMissedWhileOffline/);
  assert.match(server, /status = 'queued' and scheduled_for <= now\(\)/);
  assert.match(server, /reportMissedWhileOffline\(\);/, 'called at startup, after the scheduler begins');
  assert.match(server, /oldest first/i, 'the message must say how it will be handled');
});

test('the installer integrity from the feed reaches the update dialog', () => {
  // The point of stamping a checksum is that a user can tell a half-downloaded
  // setup file from the real one. That only works if it survives three hops.
  assert.ok(server.includes('installerSize: updateAvailable'), 'endpoint must forward the size');
  assert.ok(server.includes('installerSha256: updateAvailable'), 'endpoint must forward the hash');
  assert.ok(server.includes('installerName: updateAvailable'), 'endpoint must forward the file name');
  assert.match(server, /parseIntegrity\(j\)/, 'the snapshot shipped inside the app keeps its fields');
  assert.match(appjs, /getElementById|updateIntegrity/);
  assert.ok(appjs.includes("$('updateIntegrity')"), 'the dialog has an element for it');
  assert.match(appjs, /formatBytes\(v\.installerSize\)/, 'size is shown the way the rest of the app shows sizes');
  assert.match(appjs, /did not finish/, 'and it says what to do when the download is short');
  assert.match(html, /id="updateIntegrity"[^>]*hidden/, 'nothing shows when the feed carries no integrity');
});
