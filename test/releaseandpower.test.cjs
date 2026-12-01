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

// ---------------------------------------------------------------- the machine is never held back
//
// These four tests used to pin the opposite contract: that the app held the machine awake,
// started a power watcher, reported it on /api/power and told the owner not to sleep. The
// owner asked for all of it gone - "it doesn't stop pc from shutdown, sleep, hibernate" and
// "don't give multiple reminder". The reason removal is safe rather than careless is the last
// test below: a lost upload was never actually at risk, because the resumable session is
// persisted, so the real cost of powering off is a late post.

test('nothing in the app asks Windows to stay awake', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'powerKeepAwake.cjs')), false,
    'the module is gone, not merely unused - a file that can hold a laptop awake should not exist in an app that promised not to');
  assert.equal(fs.existsSync(path.join(ROOT, 'installer', 'launcher', 'Watch-PowerState.ps1')), false,
    'and the helper that objected to a shutdown is gone with it');
  assert.doesNotMatch(sched, /SetThreadExecutionState|keepAwake|KeepAwake/, 'the scheduler cannot hold anything');
  assert.doesNotMatch(sched, /powerKeepAwake/, 'not even by requiring it');
  assert.doesNotMatch(server, /SetThreadExecutionState|powerWatcher|PowerWatcher/);
});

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

test('/api/power cannot report that the machine is being held awake', () => {
  // Deleting a field is the honest version of deleting a behaviour. A client that kept
  // reading `keepAwake` would render advice the app can no longer honour.
  //
  // Scoped to the route body on purpose. The comment above the response explains why the
  // fields are gone using their own names, and a whole-file `doesNotMatch` would then fail
  // on the documentation of the removal rather than on the removal.
  const at = server.indexOf("app.get('/api/power'");
  assert.ok(at > -1, '/api/power exists');
  const body = server.slice(at, server.indexOf('\n});', at));
  assert.doesNotMatch(body, /keepAwake\s*:/, 'no keepAwake in the response at all');
  assert.doesNotMatch(body, /shutdownWarning\s*:/, 'and no shutdown-warning either');
  assert.match(body, /No \`keepAwake\` and no \`shutdownWarning\`/, 'the reason stays in the file where someone will look for it');
  assert.doesNotMatch(appjs, /p\.keepAwake|\.shutdownWarning/, 'no client reads the removed fields');
});

test('a gap in service is reported to the user, not discovered later', () => {
  assert.match(server, /async function reportMissedWhileOffline/);
  assert.match(server, /status = 'queued' and scheduled_for <= now\(\)/);
  assert.match(server, /reportMissedWhileOffline\(\);/, 'called at startup, after the scheduler begins');
  assert.match(server, /oldest first/i, 'the message must say how it will be handled');
});

test('the queue states a fact about scheduling and never instructs the owner', () => {
  assert.match(html, /id="powerStrip"/);
  // Scoped to the function that writes the sentence, for the same reason as above: the
  // comment explaining the removal quotes the sentence it removed.
  const at = appjs.indexOf('async function refreshPowerStrip');
  assert.ok(at > -1, 'the scheduler line still exists');
  const fn = appjs.slice(at, appjs.indexOf('\n}', at));
  assert.match(fn, /Uploading now/, 'the uploading state is still shown - it is information, not a nag');
  assert.match(fn, /Next: <b>\$\{esc\(p\.nextDue\.fileName\)\}<\/b> at/);
  // No sentence the owner can read may command them about their own machine.
  assert.doesNotMatch(fn, /do not let it sleep|keep the pc awake|stay awake|do not put the pc|shut it down/i,
    'no rendered sentence may tell the owner what to do with their power settings');
  assert.doesNotMatch(fn, /Normal sleep is fine/, 'the app has no opinion about sleeping the PC, so it should not offer one');
  assert.match(fn, /posts while FB Poster is running/, 'the one condition it does control is named honestly');
  assert.match(fn, /resumes from where it stopped/, 'and the cost of powering off is stated, so silence is not read as safety');
  assert.match(appjs, /setInterval\(refreshPowerStrip, 30000\)/);
});

test('/api/power answers the questions the UI actually asks', () => {
  assert.match(server, /app\.get\('\/api\/power'/);
  for (const field of ['posting:', 'minutesAway:', 'overdue:']) {
    assert.ok(server.includes(field), `/api/power must expose ${field}`);
  }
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
