const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// logger.cjs resolves LOG_DIR the first time it is required and appends every
// logError from here on to that file. Left alone, a test run writes its simulated
// monitor failures into the live production app.log - which it did, 16 lines, before
// this existed. Redirect before requiring monitor.cjs, and pin it below so a future
// refactor cannot quietly point the logger back at the repo.
process.env.LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fbposter-monitor-test-'));

const { recoverMissedPosts } = require('../monitor.cjs');
const { LOG_FILE } = require('../logger.cjs');

// PostgreSQL answers a Parse message that declares a parameter the statement never
// references with exactly the wording production has logged 5,302 times:
//   could not determine data type of parameter $2
// A stub pool that only looks at the SQL text would let the broken UPDATE through
// green, so this stub checks the placeholders against the bound array before it
// records anything - the same agreement the server enforces.
function parameterProblem(sql, params) {
  const used = [...String(sql).matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  const bound = (params || []).length;
  // Checked first because this is what production actually reported: the server stops
  // on the declared-but-unreferenced parameter before it ever notices the missing one.
  for (let n = 1; n <= bound; n++) {
    if (!used.includes(n)) return `could not determine data type of parameter $${n}`;
  }
  const missing = used.filter((n) => n > bound);
  if (missing.length) return `there is no parameter $${Math.max(...missing)}`;
  return null;
}

// Rows are answered by the shape of the statement, the way queueCleanup's stub pool
// works: record everything, fail only what the test asks to fail.
function makeStubPool({ pages = [], missed = [], failOn = null } = {}) {
  const statements = [];
  const events = [];
  return {
    statements,
    events,
    queries: () => statements.map((s) => s.text),
    find: (frag) => statements.find((s) => s.text.includes(frag)),
    async query(sql, params) {
      const text = String(sql).trim().replace(/\s+/g, ' ');
      const problem = parameterProblem(sql, params);
      if (problem) {
        statements.push({ text, params, rejected: problem });
        const err = new Error(problem);
        err.code = '42P18';
        throw err;
      }
      statements.push({ text, params });
      if (failOn && text.includes(failOn)) throw new Error(`stub failure on: ${failOn}`);
      if (/^select distinct user_id, page_id from queue/i.test(text)) {
        return { rows: pages, rowCount: pages.length };
      }
      if (/^select \* from queue where status = 'queued'/i.test(text)) {
        return { rows: missed, rowCount: missed.length };
      }
      if (/^update queue set/i.test(text)) return { rows: [], rowCount: 1 };
      if (/^insert into monitor_events/i.test(text)) {
        events.push({ kind: params[0], severity: params[1], title: params[2], message: params[3] });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

const PLANED = new Date('2026-11-02T09:00:00.000Z');
const OVERDUE = { id: 'a1111111-2222-3333-4444-555555555555', file_name: 'video-7.mp4', scheduled_for: new Date('2026-10-31T06:00:00.000Z') };
const PAGES = [{ user_id: 'local-user', page_id: '983384118191722' }];

function harness(opts = {}) {
  const pool = makeStubPool(opts);
  const notices = [];
  const deps = {
    pool,
    nextSlot: async () => PLANED,
    notify: async (title, text) => { notices.push({ title, text }); },
  };
  return { pool, notices, deps, run: () => recoverMissedPosts(deps) };
}

test('an overdue row is recovered by an UPDATE whose placeholders and bound values agree', async () => {
  const { pool, run } = harness({ pages: PAGES, missed: [OVERDUE] });
  await run();

  const update = pool.find('update queue set');
  assert.ok(update, 'no UPDATE was issued for an overdue row');

  // the invariant the defect broke: every bound value is referenced, and every
  // placeholder has a value. $1..$4 with three values is not a passing statement.
  const highest = Math.max(...[...update.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  assert.equal(highest, update.params.length, `statement uses $${highest} but binds ${update.params.length} values`);
});

test('each bound value lands in the column the statement names', async () => {
  const { pool, run } = harness({ pages: PAGES, missed: [OVERDUE] });
  await run();

  const update = pool.find('update queue set');
  const slot = Number(/set scheduled_for = \$(\d+)/.exec(update.text)[1]);
  const note = Number(/, error = \$(\d+)/.exec(update.text)[1]);
  const id = Number(/where id = \$(\d+)/.exec(update.text)[1]);

  assert.equal(update.params[slot - 1], PLANED.toISOString(), 'scheduled_for must receive the planned next slot');
  assert.equal(update.params[note - 1], 'Missed post recovered by monitor', 'error must receive the recovery note');
  assert.equal(update.params[id - 1], OVERDUE.id, 'the WHERE clause must bind the row that was read');
});

test('the recovered row keeps the queued-and-overdue guard and clears started_at', async () => {
  const { pool, run } = harness({ pages: PAGES, missed: [OVERDUE] });
  await run();

  const update = pool.find('update queue set');
  assert.match(update.text, /started_at = null/, 'a recovered row must not stay claimed as processing');
  assert.match(update.text, /where id = \$\d+ and status = 'queued'/, 'the guard must not steal a row another process claimed');
  assert.match(update.text, /scheduled_for <= now\(\) - interval '30 minutes'/, 'and only a still-overdue row may be moved');
});

test('a successful recovery is recorded as a recovery event, not a recovery_error', async () => {
  const { pool, notices, run } = harness({ pages: PAGES, missed: [OVERDUE] });
  await run();

  assert.equal(pool.events.length, 1, `expected one event, saw ${JSON.stringify(pool.events)}`);
  assert.equal(pool.events[0].kind, 'recovery');
  assert.equal(pool.events[0].severity, 'warn');
  assert.equal(pool.events[0].title, 'Recovered 1 missed post');
  assert.match(pool.events[0].message, /video-7\.mp4/);
  assert.equal(notices.length, 1, 'the owner is told once about a recovered post');
});

test('a rejected UPDATE goes down the existing error path and still reports why', async () => {
  const { pool, notices, run } = harness({ pages: PAGES, missed: [OVERDUE], failOn: 'update queue set' });
  await assert.doesNotReject(run, 'a database hiccup must never crash the monitor tick');

  assert.equal(pool.events.length, 1);
  assert.equal(pool.events[0].kind, 'recovery_error');
  assert.equal(pool.events[0].severity, 'error');
  assert.match(pool.events[0].title, /Recovery failed for local-user\/983384118191722/);
  assert.equal(notices.length, 0, 'nothing is announced when nothing was recovered');
});

test('a failed overdue scan is recorded and never crashes the tick', async () => {
  const { pool, run } = harness({ failOn: 'select distinct user_id, page_id from queue' });
  await assert.doesNotReject(run, 'the 60s tick must survive a dead scan query');

  assert.equal(pool.events.length, 1, `expected one event, saw ${JSON.stringify(pool.events)}`);
  assert.equal(pool.events[0].kind, 'recovery');
  assert.equal(pool.events[0].severity, 'error');
  assert.equal(pool.events[0].title, 'Missed post scan failed');
  assert.equal(pool.find('update queue set'), undefined, 'a broken scan must not try to move rows');
});

test('nothing is written when no page has an overdue row', async () => {
  const { pool, notices, run } = harness({ pages: [], missed: [] });
  await run();

  assert.equal(pool.find('update queue set'), undefined, 'an empty scan must not issue an UPDATE');
  assert.equal(pool.events.length, 0, 'and it must not fill monitor_events with noise');
  assert.equal(notices.length, 0);
});

test('the recovery tests log to a temp dir, never to the live app.log', () => {
  assert.ok(process.env.LOG_DIR.includes('fbposter-monitor-test-'), `LOG_DIR is ${process.env.LOG_DIR}`);
  assert.ok(LOG_FILE.startsWith(process.env.LOG_DIR), `logger resolved to ${LOG_FILE}`);
});
