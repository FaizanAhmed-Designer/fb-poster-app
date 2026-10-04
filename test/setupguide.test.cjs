const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

test('the guide asks for the five stages in the order the owner described', () => {
  const order = ['Pick your timezone', 'Choose the folder', 'videos in the queue', 'Check the token', 'Start auto-pilot'];
  const at = order.map(s => appjs.indexOf(s));
  assert.ok(at.every(i => i > -1), 'every stage must be present');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'the steps must be declared in walking order');
});

test('step state comes from the saved settings and the live queue, not the form', () => {
  assert.match(appjs, /state\.settings = s;/, 'loadSettings must publish what the server actually holds');
  assert.match(appjs, /const s = state\.settings;/, 'setupSteps reads the saved snapshot');
  assert.match(appjs, /allRows\.filter\(r => r\.status === 'queued'\)\.length/, 'the queue step counts real queued rows');
});

test('Start auto-pilot is one action that saves, is gated, then schedules', () => {
  const start = appjs.slice(appjs.indexOf("$('setupStart')"), appjs.indexOf('async function verifyPageToken'));
  assert.ok(start.length > 100, 'the setupStart handler must exist');
  assert.match(start, /body\.auto_schedule = true/, 'it turns auto-pilot on as part of the one click');
  assert.match(start, /api\('\/api\/settings'/);
  assert.match(start, /api\('\/api\/schedule\/apply'/, 'and it puts the whole queue on the saved times');
  assert.match(start, /e\.status === 409/, 'a refused token check must reach the user');
  assert.match(start, /await loadSettings\(\)/, 'the guide must re-read saved state, not trust the form');
});

test('a token verified for one page cannot vouch for the next page', () => {
  const sw = appjs.slice(appjs.indexOf('function switchPage'), appjs.indexOf('function switchPage') + 900);
  assert.match(sw, /state\.tokenCheck = undefined;/);
});

test('the retired button names are gone from every surface the user reads', () => {
  for (const [name, src] of [['index.html', html], ['app.js', appjs], ['README.md', readme]]) {
    assert.doesNotMatch(src, /Spread All Queued/, `${name} still advertises a button that no longer exists`);
    assert.doesNotMatch(src, /Post All Now/, `${name} still advertises a renamed button`);
  }
});

test('the duplicate spread controls are behind a disclosure, not beside each other', () => {
  const queueCard = html.slice(html.indexOf('id="queueCard"'), html.indexOf('id="reportsCard"'));
  const primary = queueCard.slice(0, queueCard.indexOf('<details'));
  assert.ok(!primary.includes('id="scheduleAll"'), 'scheduleAll must not sit in the primary toolbar');
  assert.ok(!primary.includes('id="postAll"'), 'postAll belongs in More queue actions');
  const previewCard = html.slice(html.indexOf('id="previewCard"'), html.indexOf('id="previewCard"') + 3000);
  assert.ok(previewCard.indexOf('details') < previewCard.indexOf('id="bulkSpread"'), 'campaign spread must be inside its disclosure');
});

test('the guide refreshes when the things it reports on change', () => {
  const callSites = (appjs.match(/renderSetupGuide\(\)/g) || []).length;
  assert.ok(callSites >= 4, `expected the guide to be re-rendered from settings, queue, switch and failure paths; found ${callSites}`);
  const rq = appjs.slice(appjs.indexOf('async function refreshQueue'), appjs.indexOf('async function refreshQueue') + 1600);
  assert.match(rq, /renderSetupGuide\(\);\n\s*const sig =/, 'queue counts must update before the early return');
});
