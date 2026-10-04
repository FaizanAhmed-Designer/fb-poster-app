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
test('dotenv uses override:true so the provisioned .env wins', () => {
  assert.match(s, /config\(\{\s*path:\s*process\.env\.DOTENV_CONFIG_PATH,\s*override:\s*true\s*\}\)/);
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
