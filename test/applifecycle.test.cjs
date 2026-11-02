// appLifecycle.cjs is the file contract between the app and its supervisor, so it is tested
// the way a wire format is tested: what a writer produces must be what a reader parses, on a
// directory the integration suite can point somewhere harmless.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('node:os');
const path = require('node:path');

const savedStateDir = process.env.FBPOSTER_UPDATE_STATE_DIR;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fbquit-'));
process.env.FBPOSTER_UPDATE_STATE_DIR = scratch;
const ROOT = path.join(__dirname, '..');
const L = require('../appLifecycle.cjs');

function freshDir(name) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test.after(() => {
  if (savedStateDir === undefined) delete process.env.FBPOSTER_UPDATE_STATE_DIR;
  else process.env.FBPOSTER_UPDATE_STATE_DIR = savedStateDir;
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('a quit request is absent until someone asks, and absent again after it is cleared', () => {
  const dir = freshDir('absent');
  assert.equal(L.readQuitRequest(dir), null, 'no file is no request - the watchdog must keep supervising');
  L.writeQuitRequest(dir, { reason: 'user' });
  assert.ok(L.readQuitRequest(dir), 'and writing one is the whole ask');
  L.clearQuitRequest(dir);
  assert.equal(L.readQuitRequest(dir), null);
  L.clearQuitRequest(dir);
  assert.equal(L.readQuitRequest(dir), null, 'clearing twice cannot throw at a supervisor mid-shutdown');
});

test('the request lives in the overridable state dir, not hardwired to the app root', () => {
  // The live launcher watches the app root. A test that wrote there would be a real quit
  // request against a real running app, which is why updateFeed.stateDir() is reused here
  // rather than a second path rule that could disagree with the first.
  const dir = freshDir('env');
  assert.equal(path.dirname(L.quitPath(dir)), scratch);
  process.env.FBPOSTER_UPDATE_STATE_DIR = dir;
  assert.equal(path.dirname(L.quitPath('/ignored')), dir);
  process.env.FBPOSTER_UPDATE_STATE_DIR = scratch;
});

test('a written request survives a round trip with the fields the launcher needs', () => {
  const dir = freshDir('roundtrip');
  const written = L.writeQuitRequest(dir, { reason: 'closed-window', stopDatabase: true });
  const read = L.readQuitRequest(dir);
  assert.equal(read.reason, written.reason);
  assert.equal(read.stopDatabase, true, 'whether to stop the cluster is the owner\'s answer, not the launcher\'s guess');
  assert.ok(!Number.isNaN(Date.parse(read.at)), 'the log line quotes it');
  assert.equal(fs.existsSync(path.join(dir, '.quit-request.json.tmp')), false, 'the temp file is renamed, not left behind');
});

test('stopDatabase is false unless it was explicitly asked for', () => {
  const dir = freshDir('default');
  L.writeQuitRequest(dir, { reason: 'user' });
  assert.equal(L.readQuitRequest(dir).stopDatabase, false,
    'quitting the app must not take PostgreSQL down with it - the cluster is shared with the dev copy');
});

// The direction of a corrupt file matters more than its contents. A truncated request could
// only be handled as one of two things: "nobody asked to quit" or "somebody did". Silence is
// the wrong answer, because the person who pressed Quit sees the app come back in five seconds
// and has no way to stop it.
test('an unreadable request is read as a request to stop, not as silence', () => {
  const dir = freshDir('corrupt');
  const file = L.quitPath(dir);
  fs.writeFileSync(file, '{ this is not json');
  const r = L.readQuitRequest(dir);
  assert.ok(r, 'a half-written quit is still a quit');
  assert.match(r.reason, /unreadable/);
  assert.equal(r.stopDatabase, false, 'but it does not escalate to taking the database down');
});

test('an empty file is a corrupt request, not a missing one', () => {
  const dir = freshDir('empty');
  fs.writeFileSync(L.quitPath(dir), '');
  assert.ok(L.readQuitRequest(dir), 'JSON.parse("") throws, and that throw is the unreadable path');
});

test('the reason is bounded, because it is written into a log line', () => {
  const dir = freshDir('bounded');
  const long = 'x'.repeat(5000);
  const w = L.writeQuitRequest(dir, { reason: long });
  assert.ok(w.reason.length <= 60, `reason was capped, got ${w.reason.length}`);
  assert.equal(L.readQuitRequest(dir).reason, w.reason);
});

test('the quit sentence names what actually stops', () => {
  // Not "Are you sure?" - an owner with 272 clips in the queue cannot infer from the word
  // "Quit" that no video will post until they double-click the icon again.
  const s = L.quitSentence({ queued: 272, next24h: 18, inFlight: 0, nextDue: null });
  assert.match(s, /272/, 'the size of the queue');
  assert.match(s, /18/, 'and how many of them are due soon');
  assert.match(s, /until you open FB Poster again/i, 'and the consequence, in plain words: nothing posts until it is reopened');

  const uploading = L.quitSentence({ queued: 3, next24h: 3, inFlight: 1, nextDue: null });
  assert.match(uploading, /uploading right now/i, 'a mid-upload quit says so rather than pretending it is clean');
  assert.match(uploading, /resume/i, 'and that the bytes are not lost');

  const empty = L.quitSentence({ queued: 0, next24h: 0, inFlight: 0, nextDue: null });
  assert.match(empty, /nothing (is )?(queued|waiting|scheduled)/i, 'an empty queue is the case where quitting costs nothing');
});

// ---------------------------------------------------------------- the supervisor's half
//
// start-hidden.vbs cannot be executed from a test, so these read the ordering facts out of
// its source. The one that matters most: a quit request must be examined BEFORE the branch
// that decides "the server is not answering, relaunch it". Node exits itself a moment after
// it answers /api/app/quit, so on the next tick a deliberately stopped app looks exactly like
// a crashed one, and a relaunch on that tick is what would make the Quit button a lie.

test('a quit is honoured before the loop can mistake it for a crash', () => {
  const v = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'utf8');
  const quitCheck = v.indexOf('fso.FileExists(quitFile)');
  const relaunch = v.indexOf('server gone; relaunch');
  assert.ok(quitCheck > -1, 'the loop looks for a quit request');
  assert.ok(relaunch > -1, 'and it can still relaunch a server that really did die');
  assert.ok(quitCheck < relaunch, 'the quit must be examined first, or a quit reads as a crash');
  assert.match(v, /Exit Do/, 'obeying it ends the supervision loop, not merely this tick');
  assert.match(v, /supervisor ended \(quit\)/, 'and the log says the app was stopped on purpose');
});

test('stopping node does not take its children down with it', () => {
  const v = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'utf8');
  const stop = v.slice(v.indexOf('Sub StopOurNode'), v.indexOf('End Sub', v.indexOf('Sub StopOurNode')));
  assert.doesNotMatch(stop, /\/T\b/,
    '/T kills the whole tree - ffmpeg, pg_dump, a PowerShell helper mid-write - which is how an upload loses bytes already committed to Facebook');
  assert.match(stop, /taskkill \/PID " & it\.ProcessId & " \/F/);
  assert.match(stop, /InStr\(cl, "server\.cjs"\) > 0 And InStr\(cl, LCase\(scriptDir\)\)/,
    'only OUR node is matched, never a dev run on 8099 or an unrelated node process');
});

test('the database is left up unless the request explicitly asked otherwise', () => {
  const v = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'utf8');
  assert.match(v, /PerformQuit "app request", QuitWantsDatabaseStopped\(qt\)/,
    'the flag comes from the file the app wrote, not a guess made here');
  assert.match(v, /If stopDb Then StopDatabase\(\)/, 'and only then is the cluster stopped');
  // PostgreSQL is shared with the development copy: a Quit that took it down would stop the
  // other instance too, a bigger blast radius than the button advertises.
  const quit = v.slice(v.indexOf('Sub PerformQuit'), v.indexOf('End Sub', v.indexOf('Sub PerformQuit')));
  assert.doesNotMatch(quit, /StopDatabase\(\)[\s\S]*If stopDb/, 'stopping is conditional, never unconditional');
});

test('the window question is asked once, and only on a real close', () => {
  const v = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'utf8');
  // The search for the loop's end has to start at the loop. There is an earlier `Loop` in
  // this file - the .env reader at the top - and slicing to it yields an empty string, which
  // fails every assertion below as "the guard is missing" when it is plainly there.
  const start = v.indexOf('restarts = 0');
  const loop = v.slice(start, v.indexOf('Loop', start));
  assert.ok(loop.length > 200, 'the supervision loop was actually captured');
  // The guard that makes this a decision rather than a reminder.
  assert.match(v, /closeQuestionAsked = False/, 'a flag exists so it cannot be asked twice');
  assert.match(loop, /Not closeQuestionAsked/, 'the question is gated on it');
  assert.match(loop, /closeQuestionAsked = True/, 'and is spent the first time it is asked');
  // Only a present-to-absent transition asks; absence-to-absence stays silent for the session.
  assert.match(loop, /windowWasOpen/, 'the previous state is remembered');
  assert.match(loop, /\(Not openNow\) And windowWasOpen/, 'present then absent is the only trigger');
  assert.match(v, /windowWasOpen = True/, 'the first probe cannot look like a close, because FocusOrOpen just ran');
});

test('the window probe never raises the window it is checking', () => {
  const v = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'utf8');
  const fn = v.slice(v.indexOf('Function AppWindowOpen'), v.indexOf('End Function', v.indexOf('Function AppWindowOpen')));
  assert.doesNotMatch(fn, /AppActivate/,
    'AppActivate answers the question by stealing focus; a per-minute poll on it is worse than the dialog it replaced');
  assert.match(fn, /windowProbe/, 'it runs a script file instead');
  assert.match(fn, /AppWindowOpen = True/, 'a probe that cannot run assumes the window is there - the failure mode is no question, never a wrong one');
  // FocusOrOpen still legitimately uses AppActivate to raise the window at boot.
  assert.match(v, /If WshShell\.AppActivate\(APP_WINDOW_TITLE\) Then/, 'raising on purpose is still allowed');

  const psRaw = fs.readFileSync(path.join(ROOT, 'installer', 'launcher', 'Test-AppWindow.ps1'), 'utf8');
  // Assert on the code, not the file. Its header comment names MainWindowTitle and AppActivate to
  // explain why they are gone, and a comment must not be what fails this test.
  const ps = psRaw.split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n');
  // These assertions used to pin MainWindowTitle and Get-Process. That was the defect, not the
  // requirement: MainWindowTitle is a process's MAIN window, and for a multiprocess browser the
  // FB Poster --app window is never it, so the probe answered found=0 with the window on screen and
  // found=1 only in the moments after open-app had just raised it. Measured side by side on one
  // window: old probe 0,0,0,0 - new probe 1,1,1,1.
  assert.match(ps, /EnumWindows/, 'the existence check enumerates top-level windows by title');
  assert.match(ps, /IsWindowVisible/, 'and counts only windows a person can actually see');
  assert.doesNotMatch(ps, /MainWindowTitle/,
    'never MainWindowTitle - it tracks the foreground window, so a focused app reads as closed and the supervisor asks a false quit question');
  assert.doesNotMatch(ps, /Set-ThreadExecutionState|AppActivate|CloseMainWindow|SetForegroundWindow|ShowWindow/,
    'the probe cannot change power state or windows');
  assert.match(ps, /exit 0[\s\S]*exit 1/, 'the answer is an exit code, which is all a VBScript caller can read cheaply');
});

test('the shipped launcher always has the probe it calls', () => {
  // start-hidden.vbs is packed as a top-level file. If installer/ stayed out of the package,
  // an updated machine would get a launcher whose probe file is missing - and because the
  // probe fails open, the close question would simply never appear. Silent, not loud.
  const pack = fs.readFileSync(path.join(ROOT, 'tools', 'pack-update.cjs'), 'utf8');
  assert.match(pack, /const TOP_DIRS = \[[^\]]*'installer'/, 'installer/ is in the package');
  for (const heavy of ['build', 'dist', 'bin']) {
    assert.ok(pack.includes(`'${heavy}'`), `${heavy} stays excluded, so this adds ~69 KB and not ~600 MB`);
  }
});

test('the quit request file is not something git or an update can carry', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /\.quit-request\.json/, 'a machine-local request must never be committed');
  const upd = fs.readFileSync(path.join(ROOT, 'tools', 'update.cjs'), 'utf8');
  assert.match(upd, /NEVER_COPY/, 'and the updater refuses entries by name, so it cannot be shipped sideways either');
});

test('the app asks before it quits, and says what stopping costs', () => {
  const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /id="quitAppBtn"/, 'there is a deliberate Quit control');
  const at = appjs.indexOf("const quitBtn = $('quitAppBtn')");
  assert.ok(at > -1, 'it is bound');
  const handler = appjs.slice(at, at + 1600);
  assert.match(handler, /\/api\/app\/quit-ask/, 'it reads the consequence from the server first, not from a cached number');
  assert.match(handler, /confirm\(/, 'and asks before doing it');
  assert.match(handler, /q\.sentence/, 'the question quotes what stopping costs, in videos');
  assert.match(handler, /pages, queue and settings are not changed/, 'and says what is NOT affected, which is the first worry');
  assert.doesNotMatch(handler, /window\.close\(\)/, 'a browser cannot close its own app tab reliably, and pretending otherwise leaves node running');
  assert.match(handler, /has stopped/, 'afterwards the page admits the app is gone rather than showing dead buttons');

  const srv = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
  assert.match(srv, /app\.get\('\/api\/app\/quit-ask'/);
  assert.match(srv, /app\.post\('\/api\/app\/quit'/);
  assert.match(srv, /setTimeout\(\(\) => gracefulShutdown\('QUIT'\), 250\)\.unref\(\)/,
    'the response is flushed before the process leaves, and the timer cannot hold the process open');
  assert.match(srv, /if \(PUBLIC_BIND\)[\s\S]{0,220}Quitting is a desktop action/, 'a hosted app is not stopped from a browser tab');
  assert.match(srv, /Recomputed here rather than trusted from the page/, 'the cost is re-measured at commit time, not trusted from the confirm');
});

test('the consequence query is parameterised and scoped to one user', async () => {
  const seen = [];
  const fakePool = { query: async (sql, params) => { seen.push({ sql, params }); return { rows: [{ queued: 4, next24h: 2, inFlight: 0 }] }; } };
  const c = await L.quitConsequence(fakePool, 'local-user', Date.parse('2026-10-08T12:00:00Z'));
  assert.equal(seen.length, 1, 'one query, not a per-page loop over 28 pages');
  assert.match(seen[0].sql, /user_id = \$1/, 'the values are bound, never interpolated');
  assert.match(seen[0].sql, /status in \('queued','processing'\)/, 'posted rows are not at stake');
  assert.deepEqual(seen[0].params, ['local-user', new Date(Date.parse('2026-10-08T12:00:00Z')).toISOString()]);
  assert.equal(c.queued, 4);
  assert.equal(c.next24h, 2);

  const zeros = await L.quitConsequence({ query: async () => ({ rows: [] }) }, 'local-user');
  assert.deepEqual(zeros, { queued: 0, next24h: 0, inFlight: 0, nextDue: null }, 'a missing row still answers with numbers');
});
