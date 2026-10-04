const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
const sched = fs.readFileSync(path.join(ROOT, 'scheduler.cjs'), 'utf8');
const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const watcher = fs.readFileSync(path.join(ROOT, 'installer', 'launcher', 'Watch-PowerState.ps1'), 'utf8');

test('the version endpoint prefers a live feed and never fails silently', () => {
  assert.match(server, /const feedUrl = process\.env\.UPDATE_FEED_URL \|\| '';/);
  assert.match(server, /via: feedUrl \? 'feed' : 'github'/);
  assert.match(server, /const bundled = live \? null : readLatestRelease\(\);/, 'a failed live check falls back to the shipped snapshot');
  assert.match(server, /source: live \? \(releaseCache\.via === 'feed' \? 'feed' : 'github'\)/, 'the answer must say where it came from');
  assert.match(server, /error: releaseCache\.error/, 'and must say so when the check failed');
  assert.match(server, /if \(req\.query\.refresh === '1' \|\| stale\) refreshReleaseCache\(\);/, 'endpoint stays instant; the check runs in the background');
});

test('nothing downloads or runs an update by itself', () => {
  // Reliability of the user's data beats convenience: the app points at the new
  // installer, and the person chooses to run it.
  assert.doesNotMatch(server, /spawn\([^)]*Setup/i, 'the app must never launch an installer');
  assert.doesNotMatch(server, /fb-poster-setup[^"']*\.exe/i, 'nor fetch the installer binary');
  assert.match(server, /function startPowerWatcher/, 'the only thing it spawns is the power helper');
  assert.match(appjs, /link\.href = v\.url/, 'the UI hands over a link, not an executor');
});

test('the machine is held awake only for the duration of a post', () => {
  assert.match(sched, /keepAwake\.acquire\(`posting \$\{row\.file_name\}`\)/);
  assert.match(sched, /finally \{\s*keepAwake\.release\(\);\s*\}/, 'every exit path — success, failure, throw — must release it');
  assert.match(sched, /process\.on\('exit', fn\)/, 'and the assertion must die with the app');
});

test('the shutdown watcher is started, stopped, and reported', () => {
  assert.match(server, /startPowerWatcher\(\);/);
  assert.match(server, /stopPowerWatcher\(\);/);
  assert.match(server, /shutdownWarning: !!powerWatcher/);
  assert.match(server, /FBPOSTER_POWER_WATCHER/, 'a user must be able to turn it off');
  assert.match(server, /if \(!fs\.existsSync\(script\)\) return;/, 'a missing helper must not break startup');
});

test('the watcher warns about an interrupted upload and can be declined', () => {
  assert.match(watcher, /Set-Thread|Get-PosterStatus|\/api\/power/, 'it must consult the app before saying anything');
  assert.match(watcher, /WindowsShutDown/, 'it reacts to the session closing, not ordinary window closes');
  assert.match(watcher, /is uploading a video RIGHT NOW|upload in progress/i);
  assert.match(watcher, /DialogResult\]::Retry/, 'Retry = the user chose to stay open');
  assert.match(watcher, /\$sender\.Cancel = \$true/);
  assert.match(watcher, /Honest limits/i, 'the file states what it cannot do');
  assert.match(watcher, /cannot[\s\S]{0,120}block a shutdown/, 'the sentence may wrap across comment lines');
});

test('a gap in service is reported to the user, not discovered later', () => {
  assert.match(server, /async function reportMissedWhileOffline/);
  assert.match(server, /status = 'queued' and scheduled_for <= now\(\)/);
  assert.match(server, /reportMissedWhileOffline\(\);/, 'called at startup, after the scheduler begins');
  assert.match(server, /oldest first/i, 'the message must say how it will be handled');
});

test('the queue tells the user when the PC has to be awake', () => {
  assert.match(html, /id="powerStrip"/);
  assert.match(appjs, /Uploading right now/);
  assert.match(appjs, /Next video <b>\$\{esc\(p\.nextDue\.fileName\)\}<\/b> posts at/);
  assert.match(appjs, /do not let it sleep|Keep the PC awake/i);
  assert.match(appjs, /setInterval\(refreshPowerStrip, 30000\)/);
});

test('/api/power answers the questions the UI actually asks', () => {
  assert.match(server, /app\.get\('\/api\/power'/);
  for (const field of ['posting:', 'keepAwake:', 'minutesAway:', 'overdue:']) {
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
