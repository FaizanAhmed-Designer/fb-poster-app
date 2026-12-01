// The update endpoints, over HTTP, on the real server.
//
// Deliberately NOT covered here, and why:
//   - the hosted refusal (POST -> 403 when bound publicly): the harness pins
//     HOST=127.0.0.1 on purpose, so a public bind cannot be booted from a test without
//     relaxing the guard that keeps this suite off the network. The branch is covered
//     as a source assertion in test/updatefeed.test.cjs instead.
//   - the swap itself (stop, apply, migrate, rollback): that stops and replaces the
//     running app. tools/update.cjs is exercised by --dry-run and by the live check in
//     this task's verification, not by a test that would have to kill a server.
//
// The package and the request file live in the harness's own scratch folders
// (app.updatesDir / app.updateStateDir), never in D:\FB-Poster-Updates and never in the
// repo root: a real launcher watches the root for a request and would act on a test's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const H = require('./app.cjs');
const { before, after } = require('node:test');

const NEW_VERSION = '9.9.9';

let app = null;
const REQUEST = () => path.join(app.updateStateDir, '.update-request.json');
const RUNNING = () => `${REQUEST()}.running`;

function stagePackage({ version = NEW_VERSION, withZip = true } = {}) {
  for (const f of fs.readdirSync(app.updatesDir)) fs.rmSync(path.join(app.updatesDir, f), { force: true });
  fs.rmSync(REQUEST(), { force: true });
  fs.rmSync(RUNNING(), { force: true });
  fs.writeFileSync(path.join(app.updatesDir, 'latest.json'),
    JSON.stringify({ version, notes: 'integration notes', zip: 'update.zip' }));
  if (withZip) fs.writeFileSync(path.join(app.updatesDir, 'update.zip'), 'not really a zip, just a package on disk');
}

before(async () => {
  app = await H.start();
  assert.equal(fs.readdirSync(app.updatesDir).length, 0, 'the harness hands each run an empty package folder');
  stagePackage();
});

after(async () => {
  if (app) {
    await app.stop().catch(() => {});
    await H.runTeardown(app);
  }
});

test('the update check ignores whatever prod has staged on this machine', async () => {
  // routes.test.cjs asserts source='bundled' / updateAvailable=false, which is only
  // honest if the local folder the check now reads is empty by construction.
  for (const d of [app.updatesDir, app.updateStateDir]) {
    assert.ok(d.startsWith(app.tmp), `${d} must live inside the scratch dir`);
  }
  assert.equal(fs.readdirSync(app.updateStateDir).length, 0, 'no request may be written outside the scratch state folder');
  assert.deepEqual(fs.readdirSync(app.updatesDir).sort(), ['latest.json', 'update.zip'], 'the staged package is in the scratch folder, not prod\'s');
  assert.equal(app.childEnv.FBPOSTER_UPDATES_DIR, app.updatesDir, 'the server under test must be pointed at the scratch folder');
  assert.equal(app.childEnv.FBPOSTER_UPDATE_STATE_DIR, app.updateStateDir);
});

test('/api/version reports the installed version from version.json, not package.json', async () => {
  const { status, json } = await app.api('GET', '/api/version');
  assert.equal(status, 200);
  const fromFile = JSON.parse(fs.readFileSync(path.join(REPO, 'version.json'), 'utf8')).version;
  assert.equal(json.current, fromFile, 'UPDATE.md says version.json is the only place to bump; current must agree');
  assert.equal(json.latest, NEW_VERSION, 'the package staged on this machine is the newest thing known');
  assert.equal(json.source, 'local');
  assert.equal(json.updateAvailable, true);
  assert.equal(json.applyAvailable, true, 'a local zip is the one update this machine can install itself');
  assert.equal(json.notes, 'integration notes');
});

test('/api/update/status starts empty', async () => {
  const { status, json } = await app.api('GET', '/api/update/status');
  assert.equal(status, 200);
  assert.equal(json.pending, false);
  assert.equal(json.status, null);
  assert.equal(fs.existsSync(REQUEST()), false);
});

test('asking for an update writes one request file and nothing else', async () => {
  const { status, json } = await app.api('POST', '/api/update/apply');
  assert.equal(status, 202, 'accepted, not completed - the launcher has the swap');
  assert.equal(json.started, true);
  assert.equal(json.to, NEW_VERSION);

  const body = JSON.parse(fs.readFileSync(REQUEST(), 'utf8'));
  assert.equal(body.to, NEW_VERSION);
  assert.equal(body.zip, path.join(app.updatesDir, 'update.zip'));
  assert.ok(body.from, 'it records what is being replaced');
  assert.equal(fs.existsSync(RUNNING()), false, 'only the launcher claims a request');
  // The file that must never appear in the repo root is the REQUEST, because that is the one a
  // live launcher acts on. It is still asserted absolutely.
  assert.equal(fs.existsSync(path.join(REPO, '.update-request.json')), false, 'the repo root must stay clean or a live launcher would act on it');
  assert.equal(fs.existsSync(`${path.join(REPO, '.update-request.json')}.running`), false, 'and never a claimed one either');
  // The STATUS file is different, and the old blanket "must not exist" was only true right up
  // until the feature worked for real: prod applied v1.1.0 through this very button on this
  // machine, and that record is permanent by design. What has to be impossible is this run
  // writing its own - so the check is on identity, not on existence.
  const repoStatus = path.join(REPO, '.update-status.json');
  if (fs.existsSync(repoStatus)) {
    const s = JSON.parse(fs.readFileSync(repoStatus, 'utf8'));
    assert.notEqual(s.to, NEW_VERSION, 'a status naming this run\'s fake version means the harness wrote into prod\'s folder');
    assert.notEqual(s.phase, 'extract', 'and a half-swapped prod is not something a test should leave behind');
  }

  // The app is still the same process on the same port: nothing was stopped.
  const health = await app.api('GET', '/api/health');
  assert.equal(health.status, 200);
});

test('the status endpoint shows the queued request', async () => {
  const { status, json } = await app.api('GET', '/api/update/status');
  assert.equal(status, 200);
  assert.equal(json.pending, true);
  assert.equal(json.request.state, 'pending');
  assert.equal(json.request.to, NEW_VERSION);
});

test('a second request is refused while one is queued', async () => {
  const { status, json } = await app.api('POST', '/api/update/apply');
  assert.equal(status, 409);
  assert.match(json.error, /already queued/i);

  // A request the launcher claimed but never finished must not be silently retried.
  fs.rmSync(REQUEST(), { force: true });
  fs.writeFileSync(RUNNING(), JSON.stringify({ to: NEW_VERSION }));
  const again = await app.api('POST', '/api/update/apply');
  assert.equal(again.status, 409, 'an interrupted update is a question for a human, not a loop');
  const st = await app.api('GET', '/api/update/status');
  assert.equal(st.json.request.state, 'abandoned');
  fs.rmSync(RUNNING(), { force: true });
});

test('no package on disk means no button and a refused request', async () => {
  stagePackage({ withZip: false });
  const v = await app.api('GET', '/api/version');
  assert.equal(v.json.updateAvailable, true, 'the newer version is still worth mentioning');
  assert.equal(v.json.applyAvailable, false, 'but there is nothing here to install');

  const { status, json } = await app.api('POST', '/api/update/apply');
  assert.equal(status, 400);
  assert.match(json.error, /no update package/i);
  assert.equal(fs.existsSync(REQUEST()), false, 'a refusal leaves nothing for the launcher to act on');
});

test('a package that is not newer is not offered', async () => {
  const current = JSON.parse(fs.readFileSync(path.join(REPO, 'version.json'), 'utf8')).version;
  stagePackage({ version: current });
  const v = await app.api('GET', '/api/version');
  assert.equal(v.json.updateAvailable, false, 'already on it');
  assert.equal(v.json.applyAvailable, false);
  const { status } = await app.api('POST', '/api/update/apply');
  assert.equal(status, 400);

  stagePackage({ version: '0.9.9' });
  const older = await app.api('GET', '/api/version');
  assert.equal(older.json.updateAvailable, false, 'an older package is never an upgrade');
});

test('a staged package is offered again on the next read, with no caching in between', async () => {
  // readLocalRelease is consulted per request: dropping a package next to a running
  // app must surface without a restart, which is the whole "owner drops a zip" story.
  const beforeDrop = await app.api('GET', '/api/version');
  assert.equal(beforeDrop.json.updateAvailable, false);
  stagePackage();
  const afterDrop = await app.api('GET', '/api/version');
  assert.equal(afterDrop.json.updateAvailable, true);
  assert.equal(afterDrop.json.applyAvailable, true);
});

test('the page carries the controls the update flow needs', async () => {
  const { status, text } = await app.api('GET', '/');
  assert.equal(status, 200);
  for (const id of ['updateBanner', 'updateBannerBtn', 'updateApplyBtn', 'updateApplyNote', 'updateIntegrity']) {
    assert.ok(text.includes(`id="${id}"`), `#${id} must exist in the served page`);
  }
  const js = await app.api('GET', '/app.js');
  assert.equal(js.status, 200);
  assert.match(js.text, /api\('\/api\/version'\)/, 'the shipped banner asks the endpoint that answers it');
  assert.match(js.text, /\/api\/update\/apply/);
  assert.match(js.text, /\/api\/update\/status/);
});
