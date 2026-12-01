// The kill switch is the one control whose failure is silent: posting simply continues.
// The helpers are unit-tested against a fake pool; the wiring is checked in the source
// because those paths need a whole running server to exercise.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { getControl, setPaused, MAX_REASON } = require('../control.cjs');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function fakePool(...results) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: results.shift() || [] };
    },
  };
}

test('a missing control row reads as running, never as paused', async () => {
  const pool = fakePool([]);
  const c = await getControl(pool);
  assert.deepStrictEqual(c, { paused: false, reason: '', updatedAt: null });
  assert.match(pool.calls[0].sql, /from app_control where id = 1/);
});

test('getControl reports the stored pause and reason', async () => {
  const when = new Date('2026-01-01T00:00:00Z');
  const pool = fakePool([{ paused: true, reason: 'token compromised', updated_at: when }]);
  assert.deepStrictEqual(await getControl(pool), { paused: true, reason: 'token compromised', updatedAt: when });
});

test('setPaused trims the reason and caps it', async () => {
  const pool = fakePool([{ paused: true, reason: 'x'.repeat(MAX_REASON), updated_at: new Date() }]);
  await setPaused(pool, true, '  ' + 'x'.repeat(MAX_REASON + 100) + '  ');
  assert.strictEqual(pool.calls[0].params[0], true);
  assert.strictEqual(pool.calls[0].params[1].length, MAX_REASON);
  assert.match(pool.calls[0].sql, /on conflict \(id\) do update/, 'upsert keeps the switch working after a manual delete');
});

test('resuming clears the old reason', async () => {
  const pool = fakePool([{ paused: false, reason: '', updated_at: new Date() }]);
  await setPaused(pool, false, 'old reason');
  assert.strictEqual(pool.calls[0].params[0], false);
  assert.strictEqual(pool.calls[0].params[1], '');
});

test('the migration creates exactly one durable control row', () => {
  const db = read('localdb.cjs');
  assert.match(db, /create table if not exists app_control/);
  assert.match(db, /check \(id = 1\)/, 'a second row would make the switch ambiguous');
  assert.match(db, /insert into app_control \(id\) values \(1\) on conflict \(id\) do nothing/);
});

test('the scheduler checks the switch before selecting anything due', () => {
  const sched = read('scheduler.cjs');
  const run = sched.indexOf('async function runDue()');
  const gate = sched.indexOf('control.paused', run);
  const due = sched.indexOf('scheduled_for <= now()', run);
  assert.ok(gate > run, 'runDue reads the switch');
  assert.ok(due > gate, 'the pause check must run before the due query');
  assert.match(sched.slice(gate, gate + 400), /return;/, 'a paused tick must not fall through to posting');
});

test('the pause route refuses non-boolean input', () => {
  const server = read('server.cjs');
  assert.match(server, /app\.get\('\/api\/control'/);
  assert.match(server, /app\.post\('\/api\/control\/pause'/);
  assert.match(server, /typeof req\.body\?\.paused !== 'boolean'/);
  assert.match(server, /setPaused\(pool, req\.body\.paused, req\.body\.reason\)/);
});

test('the home banner mirrors and toggles the stored switch', () => {
  const html = read('public/index.html');
  const js = read('public/app.js');
  assert.match(html, /id="pauseCard"/);
  assert.match(html, /id="pauseBtn"/);
  assert.match(js, /loadControl\(\)/);
  assert.match(js, /api\('\/api\/control\/pause'/);
  assert.match(js, /renderControl\(out\)/);
});
