// The update check, the local package feed, and the two files the launcher and the
// browser share. No database, no network, no writes outside a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const feed = require('../updateFeed.cjs');
const pack = require('../tools/pack-update.cjs');
const { NEVER_COPY } = require('../tools/update.cjs');

const vbs = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'utf8');
const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');

const { after } = require('node:test');

const TMP = [];
function tmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fbfeed-${name}-`));
  TMP.push(dir);
  return dir;
}

after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }); });

function writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj)); return file; }

test('a version is newer only when it is actually higher', () => {
  assert.equal(feed.isNewerVersion('1.0.0', '1.1.0'), true);
  assert.equal(feed.isNewerVersion('1.1.0', '1.1.0'), false, 'the same version is never an update');
  assert.equal(feed.isNewerVersion('1.9.0', '1.10.0'), true, '1.10 sorts after 1.9, not before it');
  assert.equal(feed.isNewerVersion('1.10.0', '1.9.0'), false);
  assert.equal(feed.isNewerVersion('v1.0.0', '1.1.0'), true, 'a leading v is decoration');
  for (const junk of ['', 'next', '1.10', undefined, null]) {
    assert.equal(feed.isNewerVersion(junk, '1.1.0'), false, `${JSON.stringify(junk)} cannot justify swapping code`);
    assert.equal(feed.isNewerVersion('1.0.0', junk), false, `a garbage latest must offer nothing, not everything`);
  }
});

test('the staged local package is read from the updates folder', () => {
  const dir = tmpDir('local');
  assert.equal(feed.readLocalRelease(dir), null, 'no latest.json is no release');

  writeJson(path.join(dir, 'latest.json'), { version: '1.1.0', notes: 'stuff' });
  const noZip = feed.readLocalRelease(dir);
  assert.equal(noZip.version, '1.1.0');
  assert.equal(noZip.zip, null, 'notes without the package beside them are not installable');

  fs.writeFileSync(path.join(dir, 'update.zip'), 'pretend');
  assert.notEqual(feed.readLocalRelease(dir).zip, null, 'the default name pairs with the notes');

  writeJson(path.join(dir, 'latest.json'), { version: '1.2.0', zip: 'other.zip' });
  assert.equal(feed.readLocalRelease(dir).zip, null, 'a named package that is absent is still absent');
  fs.writeFileSync(path.join(dir, 'other.zip'), 'pretend');
  const named = feed.readLocalRelease(dir);
  assert.equal(named.zip.name, 'other.zip');
  assert.equal(named.zip.path, path.join(dir, 'other.zip'));

  fs.writeFileSync(path.join(dir, 'empty.zip'), '');
  writeJson(path.join(dir, 'latest.json'), { version: '1.3.0', zip: 'empty.zip' });
  assert.equal(feed.readLocalRelease(dir).zip, null, 'a zero-byte download is not a package');
});

test('the newest candidate wins, and only a local one can be installed here', () => {
  const local = { version: '1.1.0', notes: 'l', zip: { path: 'D:\\x\\update.zip' }, source: 'local' };
  const current = '1.0.0';

  const a = feed.chooseRelease({ current, live: { version: '1.0.5' }, bundled: { version: '1.0.0' }, local });
  assert.equal(a.best.version, '1.1.0', 'a package the owner dropped is an offer, feed or no feed');
  assert.equal(a.updateAvailable, true);
  assert.equal(a.applyAvailable, true);

  const b = feed.chooseRelease({ current, live: { version: '2.0.0', url: 'https://example' }, local });
  assert.equal(b.best.version, '2.0.0');
  assert.equal(b.applyAvailable, false, 'a version that is not on this disk cannot be applied by this machine');

  const c = feed.chooseRelease({ current, live: { version: '1.1.0' }, local });
  assert.equal(c.best.source, 'local', 'on a tie the one already downloaded is preferred');
  assert.equal(c.applyAvailable, true);

  const d = feed.chooseRelease({ current, local: { version: '1.1.0', zip: null } });
  assert.equal(d.updateAvailable, true, 'say there is a newer version...');
  assert.equal(d.applyAvailable, false, '...but do not offer to install a file that is not there');

  const e = feed.chooseRelease({ current: '1.1.0', local });
  assert.equal(e.updateAvailable, false, 'an update already applied is not offered again');

  assert.equal(feed.chooseRelease({ current }).updateAvailable, false, 'no candidate at all says nothing');
});

test('the state folder can be moved off a read-only install', () => {
  const dir = tmpDir('state');
  const saved = process.env.FBPOSTER_UPDATE_STATE_DIR;
  assert.equal(feed.stateDir('C:\\app'), 'C:\\app', 'default is the app root the launcher watches');
  process.env.FBPOSTER_UPDATE_STATE_DIR = dir;
  assert.equal(feed.stateDir('C:\\app'), dir, 'an installed copy under Program Files is not writable');
  if (saved === undefined) delete process.env.FBPOSTER_UPDATE_STATE_DIR;
  else process.env.FBPOSTER_UPDATE_STATE_DIR = saved;
});

test('a request is pending, then claimed, then gone', () => {
  const dir = tmpDir('request');
  assert.equal(feed.readRequest(dir), null, 'nothing asked for');

  feed.writeRequest(dir, { zip: 'D:\\u\\update.zip', to: '1.1.0', from: '1.0.0' });
  assert.equal(feed.readRequest(dir).state, 'pending');
  assert.equal(fs.existsSync(feed.statusPath(dir)), false, 'asking is not running');

  // The launcher claims a request by renaming it before acting, so a crash halfway
  // cannot leave a fresh ask for the next boot to repeat.
  fs.renameSync(feed.requestPath(dir), feed.runningPath(dir));
  const claimed = feed.readRequest(dir);
  assert.equal(claimed.state, 'abandoned');
  assert.equal(claimed.to, '1.1.0', 'the claim keeps the request it came from');

  fs.rmSync(feed.runningPath(dir), { force: true });
  assert.equal(feed.readRequest(dir), null, 'finishing clears the ask');
});

test('a write leaves no half-file behind, and a broken one is not a request', () => {
  const dir = tmpDir('broken');
  fs.writeFileSync(feed.requestPath(dir), '{ this is not json');
  assert.equal(feed.readRequest(dir), null, 'a torn file must not be acted on');
  feed.writeRequest(dir, { to: '1.1.0' });
  assert.equal(JSON.parse(fs.readFileSync(feed.requestPath(dir), 'utf8')).to, '1.1.0');
  assert.equal(fs.existsSync(`${feed.requestPath(dir)}.tmp`), false, 'the temp name is renamed away, not left beside it');
});

test('an update never resurrects a consumed request through rollback', () => {
  // snapshotCode() copies every root entry NOT on NEVER_COPY, and restoreSnapshot()
  // puts them all back. A consumed request that had been snapshotted would return on
  // rollback and the next boot would apply the same update again, forever.
  for (const name of [feed.REQUEST_FILE, feed.RUNNING_FILE, feed.STATUS_FILE, '.update-pack']) {
    assert.ok(NEVER_COPY.has(name), `${name} must never be snapshotted, copied, or restored`);
  }
});

test('the packer keeps scratch, data and machine binaries out of the package', () => {
  assert.equal(pack.isTestJunk('live-upload-test.cjs'), true);
  assert.equal(pack.isTestJunk('test-publish.cjs'), true);
  assert.equal(pack.isTestJunk('releaseCheck.cjs'), false, 'a real module is not skipped for containing a similar word');
  assert.equal(pack.isTestJunk('tokenWatch.cjs'), false);
  assert.equal(pack.isTestJunk('postFailure.cjs'), false);

  const mods = pack.rootModules();
  assert.ok(mods.includes('updateFeed.cjs'), 'the server requires it at boot; shipping without it bricks the app');
  assert.ok(!mods.some(m => m.includes('live-upload-test')), 'scratch must not ride along');

  const plan = pack.buildList();
  pack.assertNoForbidden(plan);
  assert.throws(() => pack.assertNoForbidden({ files: ['latest.json'], dirs: [] }), /forbidden/);
  assert.throws(() => pack.assertNoForbidden({ files: ['server.cjs'], dirs: ['uploads', 'pgdata'] }), /uploads/);
});

test('the packer refuses to guess a version', () => {
  assert.throws(() => pack.parseArgs([]), /--version is required/);
  assert.throws(() => pack.parseArgs(['--version', '1.10']), /must look like/);
  assert.equal(pack.parseArgs(['--version', '1.1.0']).version, '1.1.0');
  assert.equal(pack.parseArgs(['--version', '1.1.0', '--dry-run']).dryRun, true);
});

test('the update banner reads the update fields from the endpoint that has them', () => {
  // This is the bug the whole check existed around: the banner looked for
  // updateAvailable on /api/health, which has never returned it, so it stayed hidden.
  const fn = appjs.slice(appjs.indexOf('async function checkForUpdates'), appjs.indexOf('const UPDATE_PHASES'));
  assert.ok(fn.length > 50, 'checkForUpdates is still here');
  assert.match(fn, /api\('\/api\/health'\)/, 'health still answers which build is running');
  assert.match(fn, /api\('\/api\/version'\)/, 'and the update question goes to /api/version');
  assert.doesNotMatch(fn, /v\.(updateAvailable|latest|current)/, 'no update field may be read off the health response again');
  assert.match(server, /current = APP_VERSION/, 'installed version comes from version.json, the one place UPDATE.md bumps');
  assert.doesNotMatch(server, /const current = readAppVersion\(\);/, 'package.json is not the installed version');
});

test('the launcher starts one server, raises the window it owns, and never dialogs after boot', () => {
  assert.match(vbs, /APP_WINDOW_TITLE = "Easy FB Poster"/, 'AppActivate matches the page title, not the shortcut name');
  assert.match(vbs, /If ServerUp\(\) Then\s*\r?\n\s*FocusOrOpen\s*\r?\n\s*WScript\.Quit/, 'a second double-click raises and exits');
  assert.match(vbs, /fso\.BuildPath\(scriptDir, "server\.cjs"\)/, 'an absolute path is what makes our node findable again');
  // StartServer must not block: while Run waits there is nobody left to check health,
  // and the alternative (a second blocking launch for supervision) starts a node that
  // dies on the advisory lock every five seconds. The updater call is allowed to block.
  assert.match(vbs, /WshShell\.Run "cmd \/c " & q & inner & q, 0, False/, 'node is launched without waiting');

  // pg_ctl must be called directly: wrapped in cmd it reported stale-lock codes for a
  // live server and rc=1 for a start that had actually worked.
  assert.match(vbs, /statusLine = q & pgCtl & q & " status -D "/);
  assert.doesNotMatch(vbs, /cmd \/c " & q & q & pgCtl/);
  assert.match(vbs, /For attempt = 1 To 3/);

  // Supervision after the first boot is silent by agreement: a MsgBox every five
  // seconds on a crash loop is worse than the log line it replaced.
  const start = vbs.indexOf('\nDo\n') >= 0 ? vbs.indexOf('\nDo\n') : vbs.indexOf('\nDo\r\n');
  const stop = vbs.lastIndexOf('Loop');
  assert.ok(start > 0 && stop > start, 'the supervise loop is still the tail of the script');
  assert.doesNotMatch(vbs.slice(start, stop), /Fail /, 'the loop may log, but it may not dialog');
  assert.match(vbs.slice(start, stop), /ApplyPendingUpdate/, 'the update the app asked for is applied here, not in the server');
  assert.match(vbs, /fso\.MoveFile requestFile, runningFile/, 'a request is claimed before it is acted on');
  assert.match(vbs, /--no-restart/, 'only the launcher brings node back');
});

test('the updater is told which version is not good enough', () => {
  assert.match(server, /app\.post\('\/api\/update\/apply'/);
  assert.match(server, /if \(PUBLIC_BIND\)/, 'a hosted app must not be able to swap its own code from a browser');
  assert.match(server, /res\.status\(409\)/, 'two queued updates is one too many');
  assert.match(server, /applyAvailable\)/, 'the button cannot queue a package that is not on disk');
  assert.match(server, /app\.get\('\/api\/update\/status'/);
});
