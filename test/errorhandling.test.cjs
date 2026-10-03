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
