// The storage card is read-only reporting plus one existing cleanup action. These
// checks pin the parts that would misreport space: the per-page grouping, the disk
// figures and the fact that the report sits behind the same auth gate as the queue.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('the storage report sums queue bytes per page', () => {
  const server = read('server.cjs');
  const at = server.indexOf("app.get('/api/storage'");
  assert.ok(at > -1, 'the route exists');
  const body = server.slice(at, at + 2600);
  assert.match(body, /group by page_id/, 'the card is per page, not one anonymous total');
  assert.match(body, /sum\(file_size\) filter \(where storage_kind = 'file'\)/, 'disk bytes exclude cloud assets');
  assert.match(body, /filter \(where status = 'posted'\)/, 'the card can say what is reclaimable');
  assert.match(body, /MAX_UPLOAD_FILE_BYTES/, 'limits come from the enforced constants, not a second copy');
  assert.match(body, /reserveMb: Math\.round\(MIN_FREE_DISK_BYTES \/ 1048576\)/, 'the reserve is computed from the enforced constant, not a name that does not exist');
  assert.doesNotMatch(body, /UPLOAD_ROOT\s*[:,}]/, 'the absolute host path is not sent to the browser');
});

test('storage is behind the hosted auth gate', () => {
  const server = read('server.cjs');
  const gate = server.indexOf('if (!PUBLIC_BIND || PUBLIC_EXEMPT.has(req.path)) return next();');
  const route = server.indexOf("app.get('/api/storage'");
  assert.ok(gate > 0 && route > gate, 'the report describes the owner\'s content and must require the password');
});

test('the home card loads on every visit and offers per-page cleanup', () => {
  const html = read('public/index.html');
  const js = read('public/app.js');
  assert.match(html, /id="storageCard"/);
  assert.match(html, /id="storageBody"/);
  const home = js.slice(js.indexOf('function showHome()'), js.indexOf('function showPage('));
  assert.match(home, /loadStorage\(\)/, 'returning to the home view refreshes the figures');
  const render = js.slice(js.indexOf('function renderStorage('), js.indexOf('async function clearPostedStorage('));
  assert.match(render, /formatBytes/, 'sizes are human-readable');
  assert.match(render, /clear-posted|data-clear-page/);
  assert.match(js, /api\('\/api\/queue\/clear-posted'/, 'cleanup reuses the tested delete path');
});

test('a capped bucket gets its own meter, separate from the disk one', () => {
 const js = read('public/app.js');
 const render = js.slice(js.indexOf('function renderStorage('), js.indexOf('async function clearPostedStorage('));
 assert.match(render, /d\.remote && d\.remote\.quotaBytes > 0/, 'only a store with a cap shows the second line');
 assert.match(render, /in the bucket/, 'the number is labelled as the bucket, not the disk');
 assert.match(render, /measured from the bucket/, 'and the card says how the figure was measured');
});

test('every storage constant the report uses is defined', () => {
 const server = read('server.cjs');
 const defined = new Set([...server.matchAll(/const (MIN_FREE_DISK_[A-Z_]+)\b/g)].map(m => m[1]));
 const used = [...server.matchAll(/(?<![A-Za-z_'"])MIN_FREE_DISK_[A-Z_]+(?![A-Za-z_'"])/g)].map(m => m[0]);
 const missing = [...new Set(used)].filter(name => !defined.has(name));
 assert.deepEqual(missing, [], `used but never defined: ${missing.join(', ')}`);
});
