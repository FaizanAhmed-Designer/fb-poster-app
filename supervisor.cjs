// FB Poster supervisor - the Node twin of start-hidden.vbs.
//
// WHY THIS FILE EXISTS
//
// Antivirus ate the .vbs. Not once: 360 Total Security recorded BOTH copies it ever saw by hash
// (`6dc4fbc2…`, 17870 bytes, and `772efabc…`, the CRLF version) in
// C:\ProgramData\360Quarant\360safe.Summary.dat, alongside the literal path. It killed the wscript
// and deleted the script within ~15 minutes of a boot that had worked. A launcher whose FILE is the
// detection target cannot be made to survive by re-saving it, so the launcher stopped being a .vbs.
// Node is a signed, well-known binary and there is no script file for a hash rule to match.
//
// WHAT IT DOES, same order as the script it replaces
//
//   starts PostgreSQL if the cluster is down → starts node → waits for health → shows the window
//   → then supervises every 5 s: applies an update the app asked for, relaunches a node that died,
//   and stops for good when the app writes its quit request.
//
// The rules themselves live in supervisorLogic.cjs, which is tested without a process, a
// filesystem or a network. Several of them carry a comment naming the incident that produced them
// (stale postmaster.pid, taskkill without /T, quit-checked-before-crash). Those are preserved
// deliberately, not tidied up.
//
// start-hidden.vbs is still on disk and still tracked, as a fallback and because the update packer
// lists it. Nothing needs it to launch the app any more.
//
// Run: node supervisor.cjs          (or let the Desktop / Start Menu / Startup shortcut run it)

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const L = require('./supervisorLogic.cjs');

const ROOT = __dirname;

function readIfExists(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

const CFG = L.parseLauncherEnv(readIfExists(path.join(ROOT, '.env')));
const PGCTL = L.pgCtlPath(CFG.pgDump);

// Absolute, so it works when PATH is not ready at Windows login.
const NODE_EXE = fs.existsSync('C:\\Program Files\\nodejs\\node.exe')
  ? 'C:\\Program Files\\nodejs\\node.exe' : 'node';

// Three logs, on purpose, and none of them shared with another writer. server.log belongs to the
// node child's redirected stdio, update.log to the updater's, launcher.log to this file only.
// A pg_ctl -l that shared a path with a cmd >> once produced no file at all - a silent failure of
// the logging itself.
const LOGS = {
  server: path.join(ROOT, 'server.log'),
  postgres: path.join(ROOT, 'pg-startup.log'),
  launcher: path.join(ROOT, 'launcher.log'),
  update: path.join(ROOT, 'update.log'),
};

const FILES = {
  request: path.join(ROOT, '.update-request.json'),
  running: path.join(ROOT, '.update-request.json.running'),
  status: path.join(ROOT, '.update-status.json'),
  quit: path.join(ROOT, '.quit-request.json'),
  windowProbe: path.join(ROOT, 'installer', 'launcher', 'Test-AppWindow.ps1'),
};

// Project-local ffprobe, so Reel duration/resolution checks still find a binary.
const CHILD_ENV = { ...process.env, PATH: `${path.join(ROOT, 'tools', 'bin')};${process.env.PATH || ''}` };

// The .vbs wrote "M/D/YYYY h:mm:ss AM" through VBScript's Now(). Keeping the shape means one log
// file with one format across both launchers, and the greps people already run keep working.
function stamp(d = new Date()) {
  const h12 = d.getHours() % 12 || 12;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} ${h12}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${d.getHours() >= 12 ? 'PM' : 'AM'}`;
}

// The hidden child's stdout IS launcher.log, so echoing every message there too would write each
// line twice. The console copy is only for a person running it in the foreground.
const FOREGROUND = process.argv.includes('--fg');

function log(msg) {
  try { fs.appendFileSync(LOGS.launcher, `${stamp()}  ${msg}\n`); } catch { /* a broken log must not stop the app */ }
  if (FOREGROUND) process.stdout.write(`[supervisor] ${msg}\n`);
}

// --- the only three things this file asks a human about ----------------------------------------
// A dialog is deliberately available only BEFORE the first successful boot. After that the
// supervisor keeps running and keeps a log, because a modal every five seconds on a crash loop is
// worse than the silence it replaced. The one exception is the close question, asked at most once.
function dialog(text, icon, buttons) {
  const ps = `Add-Type -AssemblyName System.Windows.Forms | Out-Null; `
    + `([System.Windows.Forms.MessageBox]::Show(${JSON.stringify(text)}, 'FB Poster', `
    + `[System.Windows.Forms.MessageBoxButtons]::${buttons}, `
    + `[System.Windows.Forms.MessageBoxIcon]::${icon}))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
    { encoding: 'utf8', windowsHide: false, timeout: 10 * 60 * 1000 });
  return String((r.stdout || '')).trim();
}

function fail(title, detail) {
  log(`FAIL: ${title} - ${detail}`);
  dialog(`${title}\n\n${detail}\n\nLogs:\n  ${LOGS.launcher}\n  ${LOGS.server}\n  ${LOGS.postgres}`,
    'Error', 'OK');
  process.exit(1);
}

// --- is the server answering? ------------------------------------------------------------------
function serverUp() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: CFG.port, path: '/api/health', timeout: 2500 },
      (res) => { res.resume(); resolve(res.statusCode === 200); },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(seconds) {
  for (let i = 0; i < seconds; i++) {
    if (await serverUp()) return true;
    await sleep(1000);
  }
  return false;
}

// Is OUR node still there? Matched on the absolute path to server.cjs, so a dev run on 8099 in the
// same folder - which would look identical as "node server.cjs" - cannot be mistaken for prod and
// stop us restarting a dead one.
function ourNodePids() {
  const needle = path.join(ROOT, 'server.cjs').toLowerCase();
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object "
    + `{ if ($_.CommandLine -and $_.CommandLine.ToLower().Contains('${needle.replace(/'/g, "''")}')) { $_.ProcessId } }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (r.status !== 0) return [];
  return String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number);
}

// --- bring the database up if it is down ------------------------------------------------------
// pg_ctl is run directly, never through "cmd /c": the wrapped form reported a stale-lock exit code
// and rc=1 even when the server came up fine, and its redirect never produced a log file. Readiness
// is re-checked with status rather than trusting what start claims.
async function ensurePostgres() {
  if (!fs.existsSync(PGCTL)) {
    fail('PostgreSQL was not found',
      `Expected pg_ctl at:\n  ${PGCTL}\n\nFix PG_DUMP in ${path.join(ROOT, '.env')} and try again.`);
  }
  // stdio:'ignore' is load-bearing, not tidiness. spawnSync defaults to 'pipe', and pg_ctl hands
  // that pipe to the postmaster it starts - so the pipe stays open for the life of the database,
  // and spawnSync keeps waiting for it to close long after pg_ctl itself has finished. Measured on
  // a real login boot: postgres reported "ready to accept connections" 2 s in, the supervisor
  // logged it 90 s in, because 90 s was the spawnSync timeout. The .vbs never had this because
  // WshShell.Run waits on the process, not on a handle.
  const quiet = { windowsHide: true, stdio: 'ignore' };
  const status = () => spawnSync(PGCTL, ['status', '-D', CFG.pgData], { ...quiet, timeout: 30000 }).status;

  const rc = status();
  if (rc === 0) return;
  log(`postgres not running (status rc=${rc}), starting it`);

  // status exits 4 when postmaster.pid outlived the server it belonged to (a killed or crashed
  // cluster), and postgres refuses to start until that lock file is gone. It is a lock, not data,
  // and rc=4 is itself the proof that no postmaster owns it.
  const pidFile = path.join(CFG.pgData, 'postmaster.pid');
  if (L.shouldClearStalePid(rc) && fs.existsSync(pidFile)) {
    log('removing stale postmaster.pid');
    try { fs.unlinkSync(pidFile); } catch (e) { log(`could not remove postmaster.pid: ${e.message}`); }
  }

  for (let attempt = 1; attempt <= L.PG_START_ATTEMPTS; attempt++) {
    spawnSync(PGCTL, ['-D', CFG.pgData, '-l', LOGS.postgres, '-w', '-t', '60', 'start'],
      { ...quiet, timeout: 75000 });
    if (status() === 0) { log(`postgres up (attempt ${attempt})`); return; }
    log(`postgres start attempt ${attempt} did not bring the cluster up`);
    await sleep(3000);
  }

  fail('PostgreSQL did not start',
    `Tried three times and the cluster on port ${CFG.pgPort} is still down, so FB Poster was not `
    + `started - nothing was posted.\n\nRead:\n  ${LOGS.postgres}\nData folder:\n  ${CFG.pgData}`);
}

// --- start the server, once, without blocking -------------------------------------------------
// Blocking here would make the 15 second health gate impossible, and launching a second supervised
// copy would put two processes on one database advisory lock.
function startServer() {
  const fd = fs.openSync(LOGS.server, 'a');
  const child = spawn(NODE_EXE, [path.join(ROOT, 'server.cjs')], {
    cwd: ROOT, detached: true, stdio: ['ignore', fd, fd], env: CHILD_ENV, windowsHide: true,
  });
  child.unref();
  fs.closeSync(fd);
  log('started node server.cjs');
}

// --- raise the app window, or open one if there is none ---------------------------------------
// Delegated whole: open-app.cjs already waits for health and retries the activation itself before
// it opens anything, because a page still loading has no title to match yet.
function focusOrOpen() {
  const fd = fs.openSync(LOGS.server, 'a');
  const child = spawn(NODE_EXE, [path.join(ROOT, 'tools', 'open-app.cjs')], {
    cwd: ROOT, detached: true, stdio: ['ignore', fd, fd], env: CHILD_ENV, windowsHide: true,
  });
  child.unref();
  fs.closeSync(fd);
  log('asked open-app.cjs for a window');
}

// --- apply an update the app asked for --------------------------------------------------------
// Claiming the request (renaming it) happens first: if this process dies halfway, the next boot
// sees the claim and does NOT run the same update again.
function applyPendingUpdate() {
  if (!fs.existsSync(FILES.request)) return;
  let text = '';
  try { text = fs.readFileSync(FILES.request, 'utf8'); } catch { /* read it as empty, then report */ }
  fs.renameSync(FILES.request, FILES.running);

  const { zip, to } = L.readUpdateRequest(text);
  if (!zip || !fs.existsSync(zip)) {
    log(`update request named no readable package: [${zip}]`);
    writeAbandoned(`the update package named by the request is not on disk: ${zip}`);
    try { fs.unlinkSync(FILES.running); } catch { /* already gone */ }
    return;
  }

  log(`applying requested update to v${to} from ${zip}`);
  const fd = fs.openSync(LOGS.update, 'a');
  const r = spawnSync(NODE_EXE, [
    path.join(ROOT, 'tools', 'update.cjs'), '--zip', zip, '--status', FILES.status,
    '--no-restart', '--require-newer',
  ], { cwd: ROOT, stdio: ['ignore', fd, fd], env: CHILD_ENV, windowsHide: true, timeout: 30 * 60 * 1000 });
  fs.closeSync(fd);
  try { fs.unlinkSync(FILES.running); } catch { /* already gone */ }
  log(`updater finished with code ${r.status}`);
  if (r.status !== 0) log('update failed; the old code was restored - see update.log');
}

// A request left claimed by a run that never finished. Reported, then cleared: retrying an
// interrupted swap automatically is how a bad package becomes a boot loop.
function writeAbandoned(reason) {
  try {
    fs.writeFileSync(FILES.status, JSON.stringify({ phase: 'abandoned', error: reason, at: new Date().toISOString() }));
  } catch { /* nothing to do about an unwritable status file from here */ }
}

// --- stop the app for good --------------------------------------------------------------------
// The app can stop itself (POST /api/app/quit calls gracefulShutdown after answering), so this is
// the backstop for the two cases where it cannot: a quit asked by the close question, and a node
// that is wedged and never wrote anything.
//
// taskkill WITHOUT /T: /T would take the whole process tree, and node's children here are ffmpeg,
// pg_dump and PowerShell helpers mid-work. Killing the tree is how an upload loses bytes it had
// already committed.
function stopOurNode() {
  for (const pid of ourNodePids()) {
    spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
    log(`stopped node pid ${pid} (quit)`);
  }
}

// Defaults to false: PostgreSQL is shared with the development copy, and "Quit FB Poster" must not
// take that with it.
function stopDatabase() {
  if (!fs.existsSync(PGCTL)) return;
  spawnSync(PGCTL, ['-D', CFG.pgData, '-m', 'fast', 'stop'],
    { windowsHide: true, stdio: 'ignore', timeout: 90000 });
  log('postgres stopped (quit asked for it)');
}

function performQuit(source, stopDb) {
  log(`quit performed (${source})`);
  stopOurNode();
  if (stopDb) stopDatabase();
  if (fs.existsSync(FILES.quit)) { try { fs.unlinkSync(FILES.quit); } catch { /* already gone */ } }
}

// Does the app window exist? Deliberately NOT an activate, which answers the question by raising
// the window - a five-second poll on that would steal the owner's focus all day, which is worse
// than the reminder this replaced. Costs ~250-770 ms, so the loop asks once a minute and only while
// the server is answering. Fails OPEN: if the probe cannot run, assume the window is there, because
// the wrong answer here would be an unasked question.
function appWindowOpen() {
  if (!fs.existsSync(FILES.windowProbe)) return true;
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', FILES.windowProbe,
  ], { windowsHide: true, timeout: 30000 });
  return r.error ? true : r.status === 0;
}

// The one question this supervisor is still allowed to ask, and the only time it asks it: the
// moment the app window goes from present to absent. Answering "keep posting" is remembered, so a
// session that was told once is never told twice.
function askQuitOnClose() {
  const answer = dialog(
    'FB Poster keeps posting videos after this window is closed.\n\n'
    + 'Do you want to stop it completely?\n\n'
    + 'Yes - stop FB Poster. No more videos will post until you open it again.\n'
    + 'No  - leave it running and keep posting.',
    'Question', 'YesNo');
  if (answer === 'Yes') {
    performQuit('window closed', false);
    return true;
  }
  log('close question answered: keep posting');
  return false;
}

// --- hidden self-relaunch ----------------------------------------------------------------------
// node is a console binary, so a shortcut that points straight at it shows a black window for the
// whole session - the .vbs never did, because wscript has no console. Rather than put a script file
// back on disk for a hash rule to eat, the supervisor re-spawns itself once with CREATE_NO_WINDOW
// and the parent exits. The console that exists for the parent lives about a tenth of a second.
const SUPERVISED_FLAG = 'FBPOSTER_SUPERVISED';

if (!process.argv.includes('--fg') && process.env[SUPERVISED_FLAG] !== '1') {
  const fd = fs.openSync(LOGS.launcher, 'a');
  const child = spawn(NODE_EXE, [path.join(ROOT, 'supervisor.cjs')], {
    cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    env: { ...CHILD_ENV, [SUPERVISED_FLAG]: '1' },
  });
  child.unref();
  fs.closeSync(fd);
  // The parent's stdout is the real console here, so this one line is printed, not logged.
  console.log('FB Poster supervisor started in the background.');
  process.exit(0);
}

async function main() {
  const plan = L.bootPlan({
    staleClaim: fs.existsSync(FILES.running),
    updateRequested: fs.existsSync(FILES.request),
    serverUp: await serverUp(),
  });

  if (plan[0] === 'abandon-claim') {
    log('found an update claim left behind by a run that did not finish');
    writeAbandoned('a previous update was interrupted; it was not retried automatically');
    try { fs.unlinkSync(FILES.running); } catch { /* already gone */ }
    // The .vbs showed this dialog and then exited 1 without starting anything, so the owner reads
    // what happened before another swap touches the tree. Its wording promises a start that does
    // not happen; the behaviour is preserved and the wording is not repeated here.
    fail('An update did not finish',
      'The last FB Poster update was interrupted part way through.\n\nIt has not been retried '
      + `automatically. Read:\n  ${LOGS.update}\n\nStart FB Poster again to run the version on disk.`);
  }

  if (plan.includes('apply-update')) applyPendingUpdate();

  if (plan.includes('raise-window-and-exit')) {
    focusOrOpen();
    log('already serving; raised the window and left without supervising');
    return;
  }

  await ensurePostgres();
  startServer();
  if (!(await waitForHealth(15))) {
    fail('FB Poster did not start',
      `The server did not answer on port ${CFG.port} within 15 seconds, so PostgreSQL came up but `
      + `the app did not.\n\nRead:\n  ${LOGS.server}`);
  }
  log(`first boot healthy on port ${CFG.port}`);
  focusOrOpen();

  // Supervise. From here on failures are logged, never dialogged.
  let restarts = 0;
  // The window starts from "present", because focusOrOpen above just raised or opened it. Starting
  // from "absent" would make the first probe look like a close and pop the question at an owner who
  // has done nothing.
  let windowWasOpen = true;
  let windowTicks = 0;
  let closeQuestionAsked = false;
  // Disarmed until a probe actually sees the window. The probe is currently blind to Edge's --app
  // window, and an unconfirmed "it closed" would open a dialog whose Yes stops posting.
  let windowEverSeenOpen = false;

  for (;;) {
    await sleep(5000);

    const up = await serverUp();
    const nodeAlive = up ? false : ourNodePids().length > 0;
    // Counted only while healthy, exactly as the .vbs did: an unhealthy tick does not advance it
    // and does not rewind it either.
    if (up) windowTicks += 1;

    const steps = L.tickSteps({
      quitRequested: fs.existsSync(FILES.quit),
      updateRequested: fs.existsSync(FILES.request),
      serverUp: up,
      nodeAlive,
      windowProbeDue: L.windowProbeDue(windowTicks),
    });

    if (steps.includes('quit')) {
      // Quit is checked FIRST, before anything can decide the server has died: node exits itself a
      // fraction of a second after answering /api/app/quit, and relaunching there would restart an
      // app the owner just deliberately stopped.
      let qt = '';
      try { qt = fs.readFileSync(FILES.quit, 'utf8'); } catch { /* treat as a plain quit */ }
      performQuit('app request', L.wantsDatabaseStop(qt));
      break;
    }

    if (steps.includes('apply-update')) applyPendingUpdate();
    if (steps.includes('wait-booting')) {
      log(`port ${CFG.port} is not answering but node is running (booting or busy); waiting`);
    }
    if (steps.includes('relaunch')) {
      restarts += 1;
      log(`server gone; relaunch (${restarts})`);
      startServer();
    }

    if (steps.includes('probe-window')) {
      windowTicks = 0;
      const openNow = appWindowOpen();
      if (L.shouldAskCloseQuestion({
        openNow, wasOpen: windowWasOpen, alreadyAsked: closeQuestionAsked,
        everSeenOpen: windowEverSeenOpen,
      })) {
        closeQuestionAsked = true;
        if (askQuitOnClose()) break;
      }
      if (openNow) windowEverSeenOpen = true;
      windowWasOpen = openNow;
    }
  }

  log('supervisor ended (quit); not watching this copy any more');
}

main().catch((e) => {
  log(`supervisor crashed: ${e && e.message}`);
  process.exit(1);
});
