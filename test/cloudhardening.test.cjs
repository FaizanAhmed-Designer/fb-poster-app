// Guardrails for a permanently-on cloud VM. These are source-level checks where the
// behaviour depends on a whole server boot; the runtime pieces are tested in the
// suites that already exercise storage and cleanup.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const server = read('server.cjs');

test('the monitor probes the configured port, not a hard-coded 8081', () => {
  const monitor = read('monitor.cjs');
  assert.match(monitor, /runtimePort\(\)/, 'the self-probe must use the port this process listens on');
  assert.match(monitor, /FBPOSTER_SELF_URL/, 'operators can override the probe URL behind a proxy');
  assert.doesNotMatch(monitor, /127\.0\.0\.1:8081/, 'a different PORT must not cause false "scheduler down" alerts');
  assert.match(server, /process\.env\.PORT = String\(RUNTIME_PORT\)/, 'the chosen port is shared with the monitor');
});

test('the scheduler watchdog only runs while the scheduler is running', () => {
  const sched = read('scheduler.cjs');
  assert.match(sched, /function startWatchdog\(\)/);
  const start = sched.indexOf('function startScheduler()');
  const stop = sched.indexOf('function stopScheduler()');
  const installed = sched.indexOf('startWatchdog();', start);
  assert.ok(installed > start && installed < stop, 'watchdog belongs to startScheduler, not module load');
  assert.match(sched.slice(stop, stop + 500), /clearInterval\(watchdogHandle\)/, 'stopScheduler clears it');
  const watchdogStart = sched.indexOf('function startWatchdog()');
  assert.doesNotMatch(sched.slice(sched.indexOf('let watchdogHandle = null;'), watchdogStart), /setInterval\(/,
    'no interval is installed at require time — automation=0 must be inert');
});

test('hosted storage fails closed before any request can arrive', () => {
  const storage = read('storage/index.cjs');
  assert.match(storage, /CLOUD_STORAGE_REQUIRED/);
  assert.doesNotMatch(storage, /falling back to local/, 'no silent local-disk fallback in hosted mode');
  const decide = server.indexOf('storageFor(');
  assert.ok(decide > 0 && decide < server.indexOf('app.listen(PORT, HOST'));
});

test('bulk cancel reclaims remote assets and reports what it could not remove', () => {
  const from = server.indexOf("app.post('/api/queue/bulk-action'");
  const bulk = server.slice(from, server.indexOf('// ---------- Phase 2', from));
  assert.match(bulk, /removeSourceFiles\(rows, UPLOAD_ROOT, false, STORE\)/);
  assert.match(bulk, /storageFailed/, 'a leaked Cloudinary asset must be visible, not silent');
  assert.match(bulk, /returning id, file_path, storage_kind, storage_ref/, 'the delete must return the refs needed for cleanup');
});

test('frame OCR never spawns PowerShell on a non-Windows host', () => {
  const ocr = read('frameOcr.cjs');
  assert.match(ocr, /process\.platform !== 'win32'/, 'Linux must take the no-powershell path');
  assert.match(ocr, /reason: 'no-powershell'/, 'the caller gets a clean "tool missing" answer');
  const guard = ocr.indexOf("process.platform !== 'win32'");
  const spawn = ocr.indexOf("spawn('powershell.exe'");
  assert.ok(guard < spawn, 'the guard runs before the spawn is reachable');
});

test('a fatal uncaught exception exits so the supervisor can restart the worker', () => {
  assert.match(server, /process\.on\('uncaughtException'[\s\S]{0,400}process\.exit\(1\)/);
  assert.match(server, /let shuttingDown = false/, 'shutdown must be idempotent');
  assert.match(server, /if \(shuttingDown\) return/, 'signals arriving together cannot double-close the pool');
});

test('public auth throttles guesses and hosted errors do not leak internals', () => {
  assert.match(server, /AUTH_MAX_FAILURES/);
  assert.match(server, /status\(429\)\.json/, 'too many guesses gets a bounded pause');
  assert.match(server, /authFailures\.delete\(ip\)/, 'a successful login clears the counter');
  assert.match(server, /Server error\. Check the application log\./, 'raw errors stay in the log on a public bind');
  assert.match(server, /PUBLIC_BIND && status >= 500/, 'local desktop errors keep their detail');
});
test('a fatal error exits non-zero, while a requested stop exits zero', () => {
  assert.match(server, /gracefulShutdown\('uncaughtException: ' \+ err\.message, 1\)/, 'the crash path asks for status 1');
  assert.match(server, /async function gracefulShutdown\(signal, code = 0\)/, 'one shutdown path, explicit status');
  assert.match(server, /finally \{\s*process\.exit\(code\);/, 'the status it was given is the status the process exits with');
  assert.doesNotMatch(server.slice(server.indexOf('async function gracefulShutdown'), server.indexOf('process.on(\'SIGINT\'')), /process\.exit\(0\)/,
    'no unconditional zero-exit left behind to hide a crash');
});

test('proxy headers are trusted only when the operator says so', () => {
  assert.match(server, /function trustProxySetting\(raw\)/);
  assert.match(server, /const TRUST_PROXY = trustProxySetting\(process\.env\.TRUST_PROXY\)/);
  assert.match(server, /if \(TRUST_PROXY !== false\) app\.set\('trust proxy', TRUST_PROXY\)/,
    'default off: a forged X-Forwarded-For must not become an identity on a desktop');
  assert.match(server, /app\.disable\('x-powered-by'\)/);
});

test('an upload cannot fill the volume before the first byte is processed', () => {
  assert.match(server, /MAX_UPLOAD_TOTAL_BYTES/);
  assert.match(server, /MIN_FREE_DISK_BYTES/);
  assert.match(server, /function preflightUpload\(req, res, next\)/, 'Content-Length is refused before multer writes');
  assert.match(server, /requireUploadRoom\(declared\)/);
  assert.match(server, /app\.post\('\/api\/upload', preflightUpload, upload\.fields/);
  assert.match(server, /discardStaged\(\[\.\.\.staged/, 'a refused batch leaves no staged files behind');
  assert.match(server, /507, 'INSUFFICIENT_STORAGE'/, 'a full disk is 507, not a generic 500');
});

test('space is charged once, and every early return cleans up', () => {
  assert.match(server, /function requireUploadRoom\(bytes = 0\)/, 'the post-multer check needs no size');
  assert.match(server, /Already on disk: only the reserve has to survive now\.\s*\n\s*requireUploadRoom\(\);/,
    'subtracting the batch again deletes a valid upload after it lands');
  assert.doesNotMatch(server, /requireUploadRoom\(totalBytes\)/);
  assert.match(server, /if \(!page\) \{\s*\/\/[^\n]*\n\s*discardStaged\(Object\.values\(req\.files \|\| \{\}\)\.flat\(\)\);/,
    'an invalid page must not leave the uploaded bytes behind');
});

test('backups and restores use the same database the app connected to', () => {
  const db = read('localdb.cjs');
  assert.match(db, /function pgDumpArgs\(outFile\)/);
  assert.match(db, /function psqlArgs\(file\)/);
  assert.match(db, /await runMigrations\(pool\);\s*\n\}/, 'boot no longer waits on a synchronous dump');
  assert.doesNotMatch(server, /PG_HOST \|\| '127\.0\.0\.1'/, 'the admin routes must not rebuild the connection from defaults');
  assert.match(server, /spawnSync\(pgDump, pgDumpArgs\(outFile\)/);
  assert.match(server, /spawnSync\(psql, psqlArgs\(src\)/);
  assert.match(server, /autoBackup\(\)\.catch/, 'the scheduled dump is fire-and-forget after listen');
});

test('the pool has timeouts, and the monitor stops writing a row every minute', () => {
  const db = read('localdb.cjs');
  assert.match(db, /statement_timeout: DB_STATEMENT_TIMEOUT_MS/);
  assert.match(db, /query_timeout: DB_STATEMENT_TIMEOUT_MS/);
  const monitor = read('monitor.cjs');
  assert.match(monitor, /MONITOR_TICK_LOG_MIN/);
  assert.match(monitor, /TICK_EVENT_EVERY_MS/);
  assert.match(monitor, /if \(tickCount === 1 \|\| Date\.now\(\) - lastTickEventAt >= TICK_EVENT_EVERY_MS\)/,
    'a failure is still recorded every tick; only the OK heartbeat is throttled');
  assert.match(read('notify.cjs'), /timeout: 10_000/);
  assert.match(read('notify.cjs'), /Promise\.allSettled\(sends\)/);
});
