const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const monitor = fs.readFileSync(path.join(ROOT, 'monitor.cjs'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

test('the monitor warns once a day, not once per check', () => {
  assert.match(monitor, /require\('\.\/tokenWatch\.cjs'\)/);
  assert.match(monitor, /if \(!shouldWarnToday\(/, 'the daily dedup must gate the toast');
  assert.match(monitor, /lastTokenWarning\.set\(a\.id, dayKey\(now\)\)/);
  assert.doesNotMatch(monitor, /const TOKEN_WARN_DAYS = \d+/, 'the window lives in tokenWatch.cjs only');
  // The old build nagged on every 6h check with a hand-rolled day count.
  assert.doesNotMatch(monitor, /Token expiring soon: /);
});

test('a dead token is not re-refreshed forever', () => {
  assert.match(monitor, /if \(daysLeft > 0\) await tryAutoRefreshToken\(a\.id\)/,
    'only a token that can still be renewed gets a Graph call spent on it');
});

test('auto-pilot cannot be switched on with a token Facebook will not honour', () => {
  assert.match(server, /if \(b\.auto_schedule === true && !before\.auto_schedule\)/,
    'the gate fires when turning auto-pilot ON, not on every settings save');
  assert.match(server, /await accounts\.checkPageCanPost\(pageId, LOCAL_USER\)/);
  assert.match(server, /return res\.status\(409\)\.json\(\{ error: v\.reason, unverified: v\.unverified === true \}\)/);
});

test('the verification is reachable on its own, for the setup guide', () => {
  assert.match(server, /app\.post\('\/api\/pages\/:pageId\/verify-token'/);
  const accounts = require(path.join(ROOT, 'accounts.cjs'));
  assert.equal(typeof accounts.checkPageCanPost, 'function');
});

test('renewal leaves the queue alone, so auto-pilot is never interrupted', () => {
  const accountsSrc = fs.readFileSync(path.join(ROOT, 'accounts.cjs'), 'utf8');
  const body = accountsSrc.slice(accountsSrc.indexOf('async function refreshToken'), accountsSrc.indexOf('async function checkPageCanPost'));
  assert.doesNotMatch(body, /update queue|delete from queue|insert into queue/,
    'refreshToken must not touch queue rows — renewal has to be post-safe');
  assert.match(body, /update accounts set fb_pages/);
});

test('the UI agrees with the server about when a token is old', () => {
  assert.match(appjs, /const TOKEN_WARN_DAYS = 10;/);
  assert.match(appjs, /if \(days <= TOKEN_WARN_DAYS\)/);
  assert.match(appjs, /if \(e\.status === 409\) \$\('autoSchedule'\)\.checked = false;/,
    'a refused auto-pilot must not stay ticked in the UI');
  assert.match(appjs, /err\.status = res\.status/, 'api() must surface the status code');
  assert.match(appjs, /r\.tokenWarning/, 'a valid-but-aging token is reported after saving');
});

test('an account with no recorded expiry nags once a day instead of staying silent', () => {
  const monitorSrc = fs.readFileSync(path.join(ROOT, 'monitor.cjs'), 'utf8');
  assert.match(monitorSrc, /where fb_user_token is not null and fb_user_token <> ''/,
    'accounts without a stored expiry must still be examined');
  assert.doesNotMatch(monitorSrc, /from accounts where token_expires_at is not null/,
    'filtering on token_expires_at is what made the blind spot invisible');
  assert.match(monitorSrc, /if \(lastTokenWarning\.get\(a\.id\) === dayKey\(now\)\) continue;/, 'once per day, not once per check');
  assert.match(monitorSrc, /warningText\(a\.name, null\)/, 'the unknown-expiry wording is the one tokenWatch owns');
});

test('the gate looks at the account expiry, not only the page token', () => {
  const gate = fs.readFileSync(path.join(ROOT, 'tokenGate.cjs'), 'utf8');
  assert.match(gate, /\[scope\.expiresAt, account\.token_expires_at\]/, 'earliest of the two wins');
  assert.match(gate, /expiryKnown/, 'unknown must be distinguishable from never-expires');
  const accountsSrc = fs.readFileSync(path.join(ROOT, 'accounts.cjs'), 'utf8');
  assert.match(accountsSrc, /const account = await getAccount\(resolved\.accountId, userId\);/,
    'checkPageCanPost must hand the gate the full account row, not just the page token');
});
