const test = require('node:test');
const assert = require('node:assert');
const {
  parseEnvFile, identityOf, isSameDatabase, planTables, redact, defaultTargetEnvPath,
  jsonParam,
  TABLE_ORDER, REWRITE_PAIR,
} = require('../tools/dataMigration.cjs');

test('the env file is parsed the way dotenv would read it', () => {
  const parsed = parseEnvFile([
    '# FB Poster environment',
    'PG_HOST=127.0.0.1',
    'PG_PORT=5434',
    'PG_PASSWORD="quoted secret"',
    "PG_DATABASE = spaced_key  ",
    '',
    'PG_USER=outreachpro',
  ].join('\r\n'));
  assert.equal(parsed.PG_HOST, '127.0.0.1');
  assert.equal(parsed.PG_PORT, '5434');
  assert.equal(parsed.PG_PASSWORD, 'quoted secret', 'quotes are part of the file format, not the value');
  assert.equal(parsed.PG_DATABASE, 'spaced_key', 'keys and values are trimmed');
  assert.equal(parsed.PG_USER, 'outreachpro');
});

test('a byte-order mark does not hide the first key', () => {
  const withBom = '﻿PG_DATABASE=fb_poster\nPG_PORT=5433';
  assert.equal(parseEnvFile(withBom).PG_DATABASE, 'fb_poster');
});

test('a commented-out value is not treated as set', () => {
  const parsed = parseEnvFile('#PG_PASSWORD=leakme\nPG_USER=x');
  assert.equal(parsed.PG_PASSWORD, undefined);
  assert.equal(parsed.PG_USER, 'x');
});

test('a connection is identified by host, port and database', () => {
  const a = { PG_HOST: '127.0.0.1', PG_PORT: '5433', PG_DATABASE: 'fb_poster' };
  assert.equal(identityOf(a), '127.0.0.1:5433/fb_poster');
  assert.ok(isSameDatabase(a, { ...a, PG_USER: 'someone-else', PG_PASSWORD: 'other' }),
    'credentials do not make it a different database');
  assert.ok(!isSameDatabase(a, { ...a, PG_DATABASE: 'fb_poster_installed' }));
  assert.ok(!isSameDatabase(a, { ...a, PG_PORT: '5434' }));
  assert.ok(isSameDatabase({ PG_HOST: 'Localhost', PG_PORT: 5433, PG_DATABASE: 'fb_poster' },
    { PG_HOST: 'localhost', PG_PORT: '5433', PG_DATABASE: 'fb_poster' }), 'port may arrive as a number');
});

test('migrating a database onto itself is refused', () => {
  const db = { PG_HOST: '127.0.0.1', PG_PORT: '5433', PG_DATABASE: 'fb_poster' };
  assert.throws(() => assertSameTarget(db, db), /same database|refuse/i);
});
function assertSameTarget(src, tgt) {
  const { assertDistinctDatabases } = require('../tools/dataMigration.cjs');
  return assertDistinctDatabases(src, tgt);
}

test('only columns present on both sides are copied, and the order is parent first', () => {
  const plan = planTables({
    sourceColumns: {
      accounts: ['id', 'user_id', 'name', 'fb_pages', 'token_expires_at'],
      queue: ['id', 'user_id', 'file_path', 'file_name', 'file_hash', 'page_id', 'attempts'],
      page_settings: ['user_id', 'page_id', 'reels_per_day'],
    },
    targetColumns: {
      accounts: ['id', 'user_id', 'name', 'fb_pages', 'token_expires_at'],
      queue: ['id', 'user_id', 'file_path', 'file_name', 'file_hash', 'page_id'],
      page_settings: ['user_id', 'page_id', 'reels_per_day'],
    },
  });
  assert.deepEqual(plan.map(p => p.table), ['accounts', 'page_settings', 'queue'],
    'only tables present on the source are planned, in parent-first order');
  assert.deepEqual(plan.find(p => p.table === 'accounts').columns.slice(0, 3), ['id', 'user_id', 'name']);
  assert.ok(!plan.find(p => p.table === 'queue').columns.includes('attempts'),
    'a column the target does not have yet must be dropped, not fail the copy');
  assert.ok(plan.findIndex(p => p.table === 'accounts') < plan.findIndex(p => p.table === 'page_settings'),
    'accounts must be copied before anything referencing it');
});

test('a table missing on the target is reported, not silently skipped', () => {
  const plan = planTables({
    sourceColumns: { accounts: ['id', 'user_id', 'name'], posted_log: ['user_id', 'page_id', 'file_hash'] },
    targetColumns: { accounts: ['id', 'user_id', 'name'] },
  });
  assert.ok(plan.some(p => p.table === 'accounts'));
  const skipped = plan.filter(p => p.skipped).map(p => p.table);
  assert.deepEqual(skipped, ['posted_log']);
});

test('history tables are opt-in', () => {
  const cols = { monitor_events: ['id', 'occurred_at'], accounts: ['id', 'user_id', 'name'] };
  const withHistory = planTables({ sourceColumns: cols, targetColumns: cols, includeHistory: true });
  assert.ok(withHistory.some(p => p.table === 'monitor_events'));
  const without = planTables({ sourceColumns: cols, targetColumns: cols });
  assert.ok(!without.some(p => p.skipped && p.table === 'monitor_events'), 'not even mentioned unless asked for');
});

test('no credential can be printed by accident', () => {
  const secret = 'S3cr3t-Pg-Password';
  const message = `connect failed to postgres://outreachpro:${secret}@127.0.0.1:5433/fb_poster`;
  const out = redact(message, [secret]);
  assert.ok(!out.includes(secret), out);
  assert.match(out, /\*+/, 'the secret must be masked, not removed');
  assert.match(out, /127\.0\.0\.1:5433/, 'host and port stay, they are useful');
});

test('the target env file is found where the installer puts it', () => {
  const path = require('path');
  const p = defaultTargetEnvPath({ LOCALAPPDATA: 'C:\\Users\\Fixiiii\\AppData\\Local' });
  assert.equal(p, path.join('C:\\Users\\Fixiiii\\AppData\\Local', 'FBPoster', '.env'));
  const custom = defaultTargetEnvPath({ FBPOSTER_DATA_DIR: 'D:\\elsewhere\\fbdata', LOCALAPPDATA: 'C:\\x' });
  assert.equal(custom, path.join('D:\\elsewhere\\fbdata', '.env'));
});

test('path rewrites are whole-prefix and reject malformed input', () => {
  assert.ok(REWRITE_PAIR.test('D:\\old=D:\\new'));
  assert.ok(!REWRITE_PAIR.test('just-one-path'));
  assert.ok(!REWRITE_PAIR.test('='));
});

test('jsonb values cross as JSON text, because pg hands them back parsed', () => {
  // Live bug this pins: fb_pages / pattern arrived as "[object Object]" and the
  // whole migration aborted on "invalid input syntax for type json".
  assert.equal(jsonParam([{ id: '10001' }]), '[{"id":"10001"}]');
  assert.equal(jsonParam({ a: 1 }), '{"a":1}');
  assert.equal(jsonParam(['12:00', '15:00']), '["12:00","15:00"]');
});

test('a null json column stays SQL null, not the text "null"', () => {
  assert.equal(jsonParam(null), null);
  assert.equal(jsonParam(undefined), null);
});

test('json that pg already handed back as text is not encoded twice', () => {
  assert.equal(jsonParam('["12:00"]'), '["12:00"]');
  assert.equal(jsonParam('"plain"'), '"plain"');
  // a bare word is not valid JSON, so it has to become a JSON string
  assert.equal(jsonParam('plain'), '"plain"');
});

test('scalars and booleans in a json column survive as json', () => {
  assert.equal(jsonParam(0), '0');
  assert.equal(jsonParam(false), 'false');
});

test('every table the tool copies has a key to conflict on', () => {
  // A missing key means planTables marks it uncopyable and the user silently loses
  // that table, so this has to be checked against the list rather than by eye.
  const { CONFLICT_KEY } = require('../tools/dataMigration.cjs');
  for (const t of TABLE_ORDER.concat(require('../tools/dataMigration.cjs').HISTORY_TABLES)) {
    assert.ok(CONFLICT_KEY[t], `${t} has no conflict key - the copy would skip it`);
  }
  const plan = planTables({
    sourceColumns: Object.fromEntries(TABLE_ORDER.map(t => [t, ['user_id', 'id']])),
    targetColumns: Object.fromEntries(TABLE_ORDER.map(t => [t, ['user_id', 'id']])),
  });
  assert.equal(plan.filter(p => p.skipped).length, 0);
  assert.ok(plan.every(p => p.conflictKey));
});

test('every conflict key names a real column in the app schema', () => {
  // Same class of bug the retention test catches: a wrong column name here does not
  // fail until the copy reaches that table on a real machine. app_config was written
  // as "key" while its primary key is user_id.
  const fs = require('fs');
  const path = require('path');
  const { CONFLICT_KEY, HISTORY_TABLES } = require('../tools/dataMigration.cjs');
  const ldb = fs.readFileSync(path.join(__dirname, '..', 'localdb.cjs'), 'utf8');
  for (const table of TABLE_ORDER.concat(HISTORY_TABLES)) {
    const block = ldb.match(new RegExp(`create table if not exists ${table}\\s*\\(([\\s\\S]*?)\\)\``));
    assert.ok(block, `${table} is not created by localdb.cjs`);
    const key = CONFLICT_KEY[table];
    assert.ok(key, `${table} has no conflict key`);
    for (const col of key.split(',').map(s => s.trim())) {
      assert.ok(new RegExp(`^\\s*${col}\\s`, 'm').test(block[1]),
        `${table} has no ${col} column - on conflict would abort the copy`);
    }
  }
});
