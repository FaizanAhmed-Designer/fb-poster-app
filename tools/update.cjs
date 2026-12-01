// Self-updater: ships a new app version onto this machine without touching user data.
//
//   node tools/update.cjs [--zip <path>] [--dry-run] [--env <dotenv path>]
//                         [--no-restart] [--status <file>] [--require-newer]
//
// --no-restart is for the launcher-driven flow: swap the code and stop, and let the
// one process that supervises node bring it back. --status writes the phase trail the
// browser polls. --require-newer refuses a package that is not ahead of what is
// installed, so a request that outlives its update cannot re-apply forever.
//
// Contract with the update package (update.zip):
//   - contains ONLY app code: server.cjs, public/, storage/, config/, tools/, localdb.cjs,
//     scheduler.cjs and the other .cjs modules, package.json, version.json
//   - never contains: pgdata/, uploads/, backups/, .env, node_modules/, .freebuff/,
//     logs/, server.log
// The updater enforces that second list itself — an entry whose path matches an
// EXCLUDED name is refused, so a badly-built zip fails loudly instead of deleting the
// user's queue data.
//
// Sequence (every step logged, every step reversible):
//   1. backup          - tools/backup.cjs dumps the whole DB + queue JSON
//   2. extract         - zip -> staging/ next to the app; excluded names abort the run
//   3. stop app        - SIGINT the running server (graceful: finishes the current post)
//   4. swap code       - copy staging over the app tree, PRESERVING everything excluded
//   5. migrate         - node tools/migrate-local.cjs (backup again first, ADD-only)
//   6. start + verify  - boot the app, poll /api/health until 200
//   7. rollback        - any failure after step 3 restores the previous code from
//                        snapshot/ (taken in step 3) and restarts the old version
// pgdata, uploads/, backups/, .env and node_modules are never written to, so a failed
// update cannot lose data — code-only rollback is always available.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const STAGING = path.join(ROOT, '.update-staging');
const SNAPSHOT = path.join(ROOT, '.update-snapshot');
const UPDATES_DIR = 'D:\\FB-Poster-Updates';
// The same semver rule the running app uses to decide "newer", so the answer the
// banner shows and the answer enforced here cannot drift apart.
const { isNewerVersion } = require('../updateFeed.cjs');

// Anything on this list is user state or machine state: an update package that
// carries it is refused, and the run stops before a single file is swapped.
//
// The three .update-* names are here for a second, sharper reason. snapshotCode()
// copies every root entry NOT on this list, and restoreSnapshot() copies them all
// back. A consumed update request that got snapshotted would therefore come back
// to life on rollback, and the next boot would re-apply the same update forever.
const NEVER_COPY = new Set([
  'pgdata', 'uploads', 'backups', 'logs', 'node_modules', '.freebuff',
  '.env', '.git', '.update-staging', '.update-snapshot', 'server.log',
  'latest.json', 'runtime', '.update-pack',
  '.update-request.json', '.update-request.json.running', '.update-status.json',
]);

function log(msg) { console.log(`[UPDATE] ${msg}`); }
function die(msg, code = 1) { console.error(`[UPDATE] FAILED: ${msg}`); process.exit(code); }
function appEnvLabel() {
  return String(process.env.APP_ENV || 'production').trim().toLowerCase() === 'development'
    ? 'development' : 'production';
}

// The in-app "Update Now" button cannot show progress over HTTP while this process
// is swapping the code that serves it, so the phases go to a file the launcher and
// the browser both read. With no --status path (a plain CLI run) nothing is written.
function createStatusWriter(statusPath) {
  if (!statusPath) return () => {};
  return (phase, extra = {}) => {
    const body = { phase, at: new Date().toISOString(), pid: process.pid, ...extra };
    try {
      const tmp = `${statusPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
      fs.renameSync(tmp, statusPath);
    } catch { /* progress is never a reason to fail an update */ }
  };
}

// The version the package claims, straight from the version.json inside it.
function packageVersion(pkgRoot) {
  try { return JSON.parse(fs.readFileSync(path.join(pkgRoot, 'version.json'), 'utf8')).version; }
  catch { return 'unknown'; }
}

function installedVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version || ''; }
  catch { return ''; }
}

function rmrf(p) { fs.rmSync(p, { recursive: true, force: true }); }

// ---------------------------------------------------------------- the copy, under a Windows lock
//
// Observed on this machine: two of three updates died here with "a file with a user-mapped section
// open" and "UNKNOWN ... copyfile" — a process that had only just exited, or an antivirus opening
// the file the instant it was written, still holding it for a few hundred milliseconds. The code
// treated that as fatal, and once, during the rollback, it failed the same way twice in a row.
//
// So: retry what a moment can fix, and fail immediately on what cannot. ENOENT retried is a stall
// that ends in the same error eight seconds later, with the owner waiting.
const TRANSIENT_CODES = new Set(['EBUSY', 'EAGAIN', 'EPERM', 'EACCES', 'ENOTEMPTY', 'UNKNOWN', 'EMFILE', 'ENFILE']);
const TRANSIENT_TRIES = 8;
const TRANSIENT_WAIT_MS = 250;
const TRANSIENT_MAX_WAIT_MS = 3000;

function sleepSync(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* the updater is a short-lived process; blocking is the honest primitive */ }
}

function withTransientRetry(fn, { tries = TRANSIENT_TRIES, sleepImpl = sleepSync, label = 'the file operation' } = {}) {
  let last = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    try { return fn(); } catch (e) {
      last = e;
      if (!TRANSIENT_CODES.has(e && e.code)) throw e;
      if (attempt + 1 < tries) sleepImpl(Math.min(TRANSIENT_WAIT_MS * (attempt + 1), TRANSIENT_MAX_WAIT_MS));
    }
  }
  throw new Error(`${label} was refused repeatedly: ${last && last.message}`);
}

const rawCopyFile = (s, d) => fs.copyFileSync(s, d);

function copyFileResilient(src, dst, { copyFileImpl = rawCopyFile, sleepImpl = sleepSync } = {}) {
  return withTransientRetry(() => copyFileImpl(src, dst), { label: `copying ${src} to ${dst}`, sleepImpl });
}

// A tree is copied file by file, each with its own retry: a directory-level retry would redo work
// that already landed, and on a partly-copied tree that is how a rollback ends up worse than the
// failure it isUndoing.
function copyTreeResilient(src, dst, opts = {}) {
  const {
    readdirImpl = (p) => fs.readdirSync(p, { withFileTypes: true }),
    statImpl = (p) => fs.statSync(p),
    mkdirImpl = (p) => fs.mkdirSync(p, { recursive: true }),
    copyFileImpl = rawCopyFile,
    sleepImpl = sleepSync,
  } = opts;
  mkdirImpl(dst);
  for (const entry of readdirImpl(src)) {
    const name = entry.name;
    const from = path.join(src, name);
    const to = path.join(dst, name);
    const isDir = typeof entry.isDirectory === 'function' ? entry.isDirectory() : statImpl(from).isDirectory();
    if (isDir) copyTreeResilient(from, to, opts);
    else copyFileResilient(from, to, { copyFileImpl, sleepImpl });
  }
}

// ---------------------------------------------------------------------------
// Zip extraction. Windows 10 ships tar.exe which reads zip; powershell
// Expand-Archive is the fallback. Neither needs admin or network.
function extractZip(zipPath, dest) {
  rmrf(dest); fs.mkdirSync(dest, { recursive: true });
  const tar = spawnSync('tar', ['-xf', zipPath, '-C', dest], { windowsHide: true });
  if (tar.status === 0) return 'tar';
  const ps = spawnSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Expand-Archive -LiteralPath "${zipPath}" -DestinationPath "${dest}" -Force`,
  ], { windowsHide: true });
  if (ps.status !== 0) {
    throw new Error(`could not extract zip (tar exit ${tar.status}, powershell exit ${ps.status})`);
  }
  return 'powershell';
}

// A zip may or may not carry a top-level folder. Find the root that holds server.cjs.
function packageRoot(staging) {
  if (fs.existsSync(path.join(staging, 'server.cjs'))) return staging;
  const entries = fs.readdirSync(staging, { withFileTypes: true }).filter(e => e.isDirectory());
  for (const e of entries) {
    if (fs.existsSync(path.join(staging, e.name, 'server.cjs'))) return path.join(staging, e.name);
  }
  throw new Error('update.zip does not contain server.cjs at its root');
}

// Walk the package and refuse the moment an excluded name appears at any level.
function assertSafe(pkgRoot) {
  const stack = [pkgRoot];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (NEVER_COPY.has(entry.name)) {
        throw new Error(`update.zip contains forbidden entry "${entry.name}" — rebuild the package (see UPDATE.md)`);
      }
      if (entry.isDirectory()) stack.push(full);
    }
  }
}

// ---------------------------------------------------------------------------
// Find the running server on this APP_ENV's port and stop it gracefully. On Windows
// node.exe answers SIGINT by running its handlers, so taskkill without /F is the
// graceful path; /F is the fallback and is logged as such.
function findPidOnPort(port) {
  const p = String(Number(port) || 0);
  if (!p) return null;
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true });
    if (out.status !== 0 || !out.stdout) return null;
    const line = out.stdout.split('\n')
      .find(l => l.includes('LISTENING') && l.trim().endsWith(`:${p} `) === false && new RegExp(`:\\${p}\\s`).test(l));
    if (!line) return null;
    const pid = line.trim().split(/\s+/).pop();
    return /^\d+$/.test(pid) ? Number(pid) : null;
  } catch { return null; }
}

function stopApp(port, { dryRun } = {}) {
  const pid = findPidOnPort(port);
  if (!pid) { log(`no process listening on port ${port} — nothing to stop`); return; }
  if (dryRun) { log(`(dry-run) would stop PID ${pid} on port ${port} with SIGINT (graceful)`); return; }
  log(`stopping PID ${pid} on port ${port} (graceful)...`);
  try { process.kill(pid, 'SIGINT'); } catch (e) {
    log(`SIGINT failed (${e.message}); trying taskkill without /F`);
    spawnSync('taskkill', ['/PID', String(pid)], { windowsHide: true });
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!findPidOnPort(port)) { log('app stopped cleanly'); return; }
    spawnSync('timeout', ['/t', '1', '/nobreak'], { windowsHide: true, shell: 'cmd.exe' });
  }
  log('app did not exit in 30s — sending forceful stop (the pre-stop backup already ran)');
  try { spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true }); } catch {}
  spawnSync('timeout', ['/t', '2', '/nobreak'], { windowsHide: true, shell: 'cmd.exe' });
}

function startApp(envFile, { dryRun } = {}) {
  if (dryRun) { log('(dry-run) would start node server.cjs detached'); return null; }
  // Preserve the supervised log: prod was launched as `node server.cjs >> server.log 2>&1`,
  // and an operator watches that file. stdio:'ignore' would silently drop every line the
  // new process writes, so append to the same server.log instead.
  let out = 'ignore'; let err = 'ignore';
  try {
    const logPath = path.join(ROOT, 'server.log');
    const fd = fs.openSync(logPath, 'a');
    out = fd; err = fd;
  } catch { /* if the log cannot be opened, still start — losing logs beats staying down */ }
  // Prod is normally launched as a bare `node server.cjs` with DOTENV_CONFIG_PATH unset, so
  // dotenv loads ./.env by default. Injecting an empty string instead would make dotenv
  // resolve path:'' ambiguously, so only set the var when a real file was named.
  const childEnv = { ...process.env };
  const resolvedEnv = envFile || process.env.DOTENV_CONFIG_PATH || '';
  if (resolvedEnv) childEnv.DOTENV_CONFIG_PATH = resolvedEnv;
  else delete childEnv.DOTENV_CONFIG_PATH;
  // Absolute path, not "server.cjs": start-hidden.vbs tells its own node apart from a
  // dev run by matching this command line, and a relative one is indistinguishable.
  const child = spawn(process.execPath, [path.join(ROOT, 'server.cjs')], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', out, err],
    windowsHide: true,
    env: childEnv,
  });
  child.unref();
  log(`started node server.cjs (PID ${child.pid}), logging to server.log`);
  return child.pid;
}

async function waitForHealth(port, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        const j = await res.json().catch(() => ({}));
        return { ok: true, version: j.version, env: j.env, db: j.database || null };
      }
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1500));
  }
  return { ok: false };
}

// ---------------------------------------------------------------------------
// Code swap. Snapshot the current tree first (code files only), copy the package
// over. Files that exist only in the package are added; files that exist only in the
// old tree stay (deletion is limited to files the package explicitly replaced —
// "new version removed a module" is handled by the removals manifest instead of
// guessing).
function snapshotCode() {
  rmrf(SNAPSHOT); fs.mkdirSync(SNAPSHOT, { recursive: true });
  let n = 0;
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (NEVER_COPY.has(entry.name)) continue;
    const src = path.join(ROOT, entry.name);
    const dst = path.join(SNAPSHOT, entry.name);
    if (entry.isDirectory()) { copyTreeResilient(src, dst); n++; }
    else if (entry.isFile()) { copyFileResilient(src, dst); n++; }
  }
  log(`snapshot of current code taken (${n} entries) -> .update-snapshot/`);
}

function applyPackage(pkgRoot) {
  let copied = 0;
  for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (NEVER_COPY.has(entry.name)) continue;
    const src = path.join(pkgRoot, entry.name);
    const dst = path.join(ROOT, entry.name);
    if (entry.isDirectory()) copyTreeResilient(src, dst);
    else copyFileResilient(src, dst);
    copied++;
  }
  log(`package applied (${copied} top-level entries)`);
}

function restoreSnapshot() {
  for (const entry of fs.readdirSync(SNAPSHOT, { withFileTypes: true })) {
    const src = path.join(SNAPSHOT, entry.name);
    const dst = path.join(ROOT, entry.name);
    // The rollback retries for the same reason the apply does - and harder, because this is the
    // path where giving up leaves the install split between two versions.
    if (entry.isDirectory()) { rmrf(dst); copyTreeResilient(src, dst, { sleepImpl: (ms) => sleepSync(Math.min(ms, TRANSIENT_MAX_WAIT_MS)) }); }
    else copyFileResilient(src, dst);
  }
  log('previous code restored from .update-snapshot/');
}

// ---------------------------------------------------------------------------
async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  // --no-restart: the caller owns starting the app. Used by the launcher, which is
  // the only process allowed to bring node back up after an update, so that a
  // rollback and a supervisor cannot both start a server and fight over the
  // per-database advisory lock.
  const noRestart = argv.includes('--no-restart');
  const statusIdx = argv.indexOf('--status');
  const statusPath = statusIdx !== -1 ? argv[statusIdx + 1] : '';
  const report = createStatusWriter(statusPath);
  // --require-newer: refuse a package that is not ahead of what is installed, so a
  // request file that outlives its update can never re-apply the same version.
  const requireNewer = argv.includes('--require-newer');
  const envIdx = argv.indexOf('--env');
  const envFile = envIdx !== -1 ? argv[envIdx + 1] : process.env.DOTENV_CONFIG_PATH || '';
  const zipIdx = argv.indexOf('--zip');
  let zipPath = zipIdx !== -1 ? argv[zipIdx + 1] : null;

  // --restart: reload the ALREADY-ON-DISK code into a fresh process. No zip, no swap —
  // for the case where the working tree is current (e.g. after a git pull or an in-place
  // edit) and the running process is stale. Backs up first, stops gracefully, restarts
  // with logging preserved, and verifies health. Migrations run at boot, so none here.
  if (argv.includes('--restart') || argv.includes('--restart-prod')) {
    const port = Number(process.env.PORT || (appEnvLabel() === 'development' ? 8099 : 8081));
    log(`restart mode: target port ${port} (${appEnvLabel()})`);
    log('step 1/3: backup');
    const { backup } = require('./backup.cjs');
    const b = await backup();
    log(`backup OK: ${path.basename(b.sqlFile)} (queue rows: ${b.rows})`);
    log('step 2/3: stop app');
    if (dryRun) { log(`(dry-run) would stop port ${port} and start node server.cjs`); return; }
    stopApp(port);
    if (noRestart) { log('--no-restart: stopped, and leaving the start to the caller'); report('stopped', { port }); return; }
    log('step 3/3: start + verify');
    startApp(envFile);
    const health = await waitForHealth(port);
    if (!health.ok) die(`server did not become healthy on port ${port} after restart — check server.log`);
    log(`restart OK: v${health.version} (${health.env}) healthy on port ${port}`);
    return;
  }

  if (!zipPath) {
    if (!fs.existsSync(UPDATES_DIR)) {
      die(`no --zip given and ${UPDATES_DIR} does not exist. Drop update.zip there or pass --zip <path>.`);
    }
    const candidates = fs.readdirSync(UPDATES_DIR).filter(f => f.toLowerCase().endsWith('.zip'))
      .map(f => ({ f, m: fs.statSync(path.join(UPDATES_DIR, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (!candidates.length) die(`${UPDATES_DIR} contains no .zip`);
    zipPath = path.join(UPDATES_DIR, candidates[0].f);
    log(`using newest zip: ${zipPath}`);
  }
  if (!fs.existsSync(zipPath)) die(`zip not found: ${zipPath}`);
  const zipSha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
  log(`zip sha256: ${zipSha.slice(0, 16)}...`);

  // 1. backup — before anything else, including stopping the app.
  log('step 1/6: backup');
  report('backup', { zip: zipPath });
  const { backup } = require('./backup.cjs');
  const b = await backup();
  log(`backup OK: ${path.basename(b.sqlFile)} (queue rows: ${b.rows})`);

  // 2. extract + safety check
  log('step 2/6: extract package');
  report('extract', { backup: path.basename(b.sqlFile), rows: b.rows });
  const how = extractZip(zipPath, STAGING);
  log(`extracted via ${how}`);
  let pkgRoot;
  try {
    pkgRoot = packageRoot(STAGING);
    assertSafe(pkgRoot);
  } catch (e) {
    rmrf(STAGING);
    report('failed', { error: e.message, phase_failed: 'extract' });
    die(e.message);
  }
  const newVersion = packageVersion(pkgRoot);
  log(`package version: ${newVersion}`);
  if (requireNewer) {
    const have = installedVersion();
    if (!isNewerVersion(have, newVersion)) {
      rmrf(STAGING);
      const msg = `package v${newVersion} is not newer than the installed v${have} — refusing to re-apply it`;
      report('failed', { error: msg, phase_failed: 'verify' });
      die(msg);
    }
  }
  if (dryRun) {
    log('(dry-run) package looks valid. Steps 3-6 would: stop app, swap code, migrate, restart+verify.');
    rmrf(STAGING);
    log('dry-run OK — no changes made');
    return;
  }

  // 3. stop the app
  log('step 3/6: stop app');
  const port = Number(process.env.PORT || (process.env.APP_ENV === 'development' ? 8099 : 8081));
  report('stop', { port, from: installedVersion(), to: newVersion });
  snapshotCode();
  stopApp(port);

  try {
    // 4. swap code
    log('step 4/6: apply package');
    report('swap', { to: newVersion });
    applyPackage(pkgRoot);

    // 5. migrate (backs up again internally, then ADD-only migrations)
    log('step 5/6: migrate');
    report('migrate', { to: newVersion });
    const mig = spawnSync(process.execPath, [path.join(__dirname, 'migrate-local.cjs')], {
      cwd: ROOT, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, DOTENV_CONFIG_PATH: envFile || '' },
    });
    if (mig.status !== 0) throw new Error(`migration exited ${mig.status}`);

    // 6. start + verify
    if (noRestart) {
      // The launcher owns starting the app in this mode. Starting it here as well
      // would put two processes on one database advisory lock, and the loser would
      // re-appear every five seconds for the rest of the session.
      log('step 6/6: --no-restart, leaving the start to the caller');
      rmrf(STAGING);
      rmrf(SNAPSHOT);
      report('applied', { to: newVersion, start: 'caller' });
      log(`code applied: v${newVersion} on disk, not yet running`);
      return;
    }
    log('step 6/6: start + verify');
    report('verify', { to: newVersion });
    startApp(envFile);
    const health = await waitForHealth(port);
    if (!health.ok) throw new Error('server did not become healthy on /api/health within 45s');
    log(`health OK: v${health.version} (${health.env}) on port ${port}`);

    rmrf(STAGING);
    rmrf(SNAPSHOT);
    // Say what the running server reports, not what the package claimed: those two
    // differ when something else is holding the port and the new code never booted.
    log(`update complete: running v${health.version} (package claimed ${newVersion})`);
    report('done', { to: newVersion, running: health.version, env: health.env });
  } catch (e) {
    console.error(`[UPDATE] FAILED at update step: ${e.message}`);
    console.error('[UPDATE] rolling back code (data dirs were never touched)...');
    report('failed', { error: String(e.message || e).slice(0, 400), rollback: true });
    restoreSnapshot();
    if (noRestart) {
      log('--no-restart: old code restored, and the caller is responsible for starting it');
    } else {
      startApp(envFile);
      const health = await waitForHealth(port);
      log(health.ok
        ? `rollback OK — previous version is serving again on port ${port}`
        : 'rollback: code restored but server did not come up — start it manually with node server.cjs');
    }
    console.error('[UPDATE] your data (pgdata, uploads, backups, .env) was never modified.');
    process.exit(1);
  }
}

// The pure parts, for tests and for tools/pack-update.cjs: importing this file must
// never start an update.
module.exports = { NEVER_COPY, assertSafe, packageRoot, packageVersion, extractZip, UPDATES_DIR,
  withTransientRetry, copyFileResilient, copyTreeResilient, TRANSIENT_CODES };

if (require.main === module) main().catch((e) => die(e.message));
