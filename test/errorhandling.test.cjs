const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const s = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');

test('server.cjs centralizes route-error logging via failRoute', () => {
  assert.match(s, /function failRoute\(req, res, err, status/, 'failRoute helper must exist');
  assert.match(s, /logError\('HTTP error'[\s\S]*?method: req\.method/, 'failRoute must log method/path');
});
test('silent 500 swallows were migrated to failRoute', () => {
  const bare = (s.match(/res\.status\(500\)\.json\(\{ error: e\.message \}\)/g) || []).length;
  assert.ok(bare <= 2, `expected nearly all silent 500 catches migrated to failRoute; found ${bare} remaining`);
});
test('graceful shutdown closes the HTTP server', () => {
  assert.match(s, /httpServer = app\.listen/, 'server handle must be module-scoped');
  assert.match(s, /httpServer\.close\(/, 'gracefulShutdown must close the server');
});
test('/ready reports monitor health (not just the raw snapshot)', () => {
  const i = s.indexOf("app.get('/ready'");
  assert.ok(i >= 0, '/ready route must exist');
  const ready = s.slice(i, i + 600);
  assert.match(ready, /last_tick_age_ms/, '/ready must compute last_tick_age_ms');
  assert.match(ready, /healthy/, '/ready must compute healthy');
});
test('dotenv uses override:false so the real cloud environment wins', () => {
  // A repo .env must not replace variables supplied by systemd on the VM.
  assert.match(s, /config\(\{\s*path:\s*process\.env\.DOTENV_CONFIG_PATH,\s*override:\s*false[^}]*\}\)/);
});
test('installed bundle refuses to start without DOTENV_CONFIG_PATH', () => {
  assert.match(s, /!process\.env\.DOTENV_CONFIG_PATH[\s\S]{0,80}runtime[\s\S]{0,320}process\.exit\(2\)/);
});
test('EADDRINUSE exits fatal (2) instead of zombie-restarting forever', () => {
  assert.match(s, /EADDRINUSE[\s\S]{0,160}process\.exit\(2\)/);
});
test('folder-load/sync 500s route through failRoute (logged)', () => {
  assert.ok((s.match(/failRoute\(req, res, e, e\.httpStatus \|\| 500\)/g) || []).length >= 2,
    'both folder load and sync must use failRoute with the dynamic status');
});

test('a second instance is stopped by a database lock, before it can post', () => {
  assert.match(s, /acquireInstanceLock\(rows\[0\]\.db\)/, 'lock is taken on the database actually in use');
  assert.match(s, /process\.exit\(3\)/, 'a refused start must exit non-zero so the launcher stops looping');
  assert.match(s, /await releaseInstanceLock\(instanceLock\)/, 'graceful shutdown releases the lock');
  assert.match(s, /would post the same video twice/i, 'the message must say why, not just "already running"');
  const ldb = fs.readFileSync(path.join(ROOT, 'localdb.cjs'), 'utf8');
  assert.match(ldb, /pg_try_advisory_lock\(\$1\)/);
  assert.match(ldb, /const client = await pool\.connect\(\);/, 'the session holding the lock must outlive the call');
});

test('a hosted rollout may outlive the instance that still holds the lock', () => {
 const at = s.indexOf('instanceLock = await acquireInstanceLock');
 const block = s.slice(at, at + 1200);
 assert.match(block, /if \(!HOSTED\) \{/, 'the hard refusal is local-only - a deploy overlaps two containers by design');
 assert.match(block, /process\.exit\(3\)/, 'a desktop install still refuses to run beside another copy');
 assert.match(block, /one container per service/, 'the hosted warning says why it is safe to continue');
});

test('retention runs daily and its destructive parts are guarded', () => {
  assert.match(s, /async function runRetention\(\)/);
  assert.match(s, /startRetention\(\);/, 'must actually be started');
  assert.match(s, /setTimeout\(\(\) => \{ runRetention\(\)/, 'first pass is delayed, so a crash loop cannot spend its uptime deleting history');
  assert.match(s, /24 \* 60 \* 60_000/, 'then daily');
  assert.match(s, /retention\.BACKUP_NAME\.test\(n\)/, 'only the app own backup files are candidates');
  assert.match(s, /selectBackupsToDelete\(files,/, 'deletion goes through the tested selector, not an ad-hoc loop');
  assert.match(s, /rotateLog\(limits\.logMaxBytes\)/);
  const logger = fs.readFileSync(path.join(ROOT, 'logger.cjs'), 'utf8');
  assert.match(logger, /function rotateLog\(maxBytes/, 'the logger must be able to roll the file it writes');
});
