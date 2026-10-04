// Route-level tests: the real server, the real router, the real database - driven
// over HTTP. `npm test` proves the decision modules; this proves the decisions are
// actually wired into the endpoints.
//
// Deliberately NOT covered here, and why:
//   - any route that posts (/api/queue/:id/now, /:id/retry, the scheduler tick):
//     a test must never be able to publish to a Facebook page, not even with a fake
//     token, because it would also make real outbound requests.
//   - the token gate's "Facebook says no" branches: they call checkTokenScopes over
//     the network. The gate's decision logic is covered by test/tokengate.test.cjs;
//     here only the branches that answer without a network call are exercised.
//   - folder auto-sync and retention timers: FBPOSTER_AUTOMATION=0 keeps every loop
//     off, so no test can be raced by a background prune.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const H = require('./app.cjs');
const { Client: PgClient } = require('pg');
const { normalizeBatchSize, DEFAULT_IMPORT_BATCH } = require('../importWindow.cjs');

const { before, after } = require('node:test');

let app = null;
let db = null;
let beforeFingerprint = null;
const PAGE = '100000000000001';
// What the settings form actually posts: a complete object, not a single field.
const SETTINGS = {
  reels_per_day: 3,
  min_gap_minutes: 120,
  jitter_min: 10,
  jitter_max: 60,
  pattern: ['12:00', '17:30'],
  timezone: 'Europe/London',
  import_batch_size: 10,
};
const VIDEO_DIR = () => path.join(app.tmp, 'videos');

before(async () => {
  beforeFingerprint = await H.fingerprint();
  app = await H.start();
  db = await app.db();
  // An account whose page has a token, so routes see a connected page. Nothing is
  // ever posted from here, because the loops are off and no test calls a post route.
  await db.query(`insert into accounts (user_id, name, fb_user_token, fb_pages) values
      ('local-user','Integration Page','fake-user-token',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE, name: 'Integration Page', access_token: 'fake-page-token' }])]);
  fs.mkdirSync(VIDEO_DIR(), { recursive: true });
});

after(async () => {
  if (db) await db.end().catch(() => {});
  if (app) {
    await app.stop().catch(() => {});
    // Drop the scratch database and remove the temp data dir the app wrote into.
    const c = new PgClient({ ...H.PG, database: 'postgres' });
    await c.connect();
    await c.query('select pg_terminate_backend(pid) from pg_stat_activity where datname=$1', [H.SCRATCH_DB]);
    await c.query(`drop database ${H.SCRATCH_DB}`);
    await c.end();
    fs.rmSync(app.tmp, { recursive: true, force: true });
  }
  const afterFingerprint = await H.fingerprint();
  const touched = Object.keys(beforeFingerprint).filter(k => String(beforeFingerprint[k]) !== String(afterFingerprint[k]));
  assert.deepEqual(touched, [],
    `the suite changed a real database: ${touched.map(k => `${k} ${beforeFingerprint[k]}->${afterFingerprint[k]}`).join(', ')}`);
});

async function setSettings(body) {
  return app.api('POST', '/api/settings', body);
}

function makeVideos(count, tag = 'a') {
  const names = [];
  for (let i = 1; i <= count; i++) {
    const name = `clip-${tag}-${String(i).padStart(3, '0')}.mp4`;
    // distinct bytes per file, so content hashing sees distinct reels
    fs.writeFileSync(path.join(VIDEO_DIR(), name), Buffer.concat([Buffer.from(`${tag}${i}-`), Buffer.alloc(2048, i)]));
    names.push(name);
  }
  return names;
}

async function queueRows(pageId = PAGE) {
  const { rows } = await db.query('select id, file_name, status, file_hash, file_path, scheduled_for, attempts from queue where page_id=$1 order by file_name', [pageId]);
  return rows;
}

test('the server boots against a throwaway database and the real one is untouched', async () => {
  const r = await app.api('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  const who = (await db.query('select current_database() as d')).rows[0].d;
  assert.equal(who, H.SCRATCH_DB, 'the app must be on the scratch database');
  assert.ok(!Object.keys(beforeFingerprint).some(k => k.startsWith(H.SCRATCH_DB)), 'the fingerprint excludes the scratch database');
});

test('settings need a page, and answer with the batch default the guided setup expects', async () => {
  const missing = await app.api('GET', '/api/settings');
  assert.equal(missing.status, 400);
  const s = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(s.status, 200);
  assert.equal(s.json.import_batch_size, DEFAULT_IMPORT_BATCH, 'a fresh page imports 25 at a time');
  assert.equal(typeof s.json.reels_per_day, 'number');
});

test('the import batch size is saved, and a nonsense value is normalised, not stored', async () => {
  // Saved the way the app saves it: one complete settings object, because the route
  // refuses a schedule-less write rather than half-saving.
  const ok = await setSettings({ pageId: PAGE, ...SETTINGS });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const back = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(back.json.import_batch_size, 10);

  const silly = await setSettings({ pageId: PAGE, ...SETTINGS, import_batch_size: 99999 });
  assert.equal(silly.status, 200);
  const again = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(again.json.import_batch_size, normalizeBatchSize(99999), 'what the route stores must be what the window decides');
  assert.ok(again.json.import_batch_size <= 1000);
  await setSettings({ pageId: PAGE, ...SETTINGS, import_batch_size: DEFAULT_IMPORT_BATCH });
});

test('a settings save without a time pattern is refused instead of half-saved', async () => {
  const r = await setSettings({ pageId: PAGE, reels_per_day: 4 });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.match(r.json.error, /pattern/i);
  const s = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(s.json.reels_per_day, SETTINGS.reels_per_day, 'the refused value must not have been written');
});

test('auto-pilot cannot be switched on for a page nothing connects, and nothing is saved', async () => {
  const r = await setSettings({ pageId: 'does-not-exist', auto_schedule: true });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.match(r.json.error, /connect/i, 'the message has to tell the user what to do');
  const rows = await db.query('select auto_schedule from page_settings where page_id=$1', ['does-not-exist']);
  assert.equal(rows.rows.length, 0, 'a refused setting must not leave a row behind');
});

test('re-saving a running auto-pilot is not re-gated, so an update cannot lock a user out', async () => {
  // The gate only fires when switching OFF -> ON. Otherwise every ordinary settings
  // save would need a live Facebook call, and a user with no internet could not
  // change their caption template.
  await db.query(`insert into page_settings (user_id, page_id, auto_schedule) values ('local-user',$1,true)
     on conflict (user_id, page_id) do update set auto_schedule = true`, [PAGE]);
  const r = await setSettings({ pageId: PAGE, ...SETTINGS, auto_schedule: true, reels_per_day: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const s = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(s.json.reels_per_day, 2);
  assert.equal(s.json.auto_schedule, true);
});

test('a folder import fills the window and reports the rest as waiting', async () => {
  // State this test needs is set here, not inherited from an earlier test: an
  // earlier settings save can leave the page on a different batch size.
  await setSettings({ pageId: PAGE, ...SETTINGS, import_batch_size: DEFAULT_IMPORT_BATCH });
  await db.query('delete from queue where page_id=$1', [PAGE]);
  makeVideos(30, 'w');
  const r = await app.api('POST', '/api/folder/load', { path: VIDEO_DIR(), pageId: PAGE });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.batch, DEFAULT_IMPORT_BATCH);
  assert.equal(r.json.queued, DEFAULT_IMPORT_BATCH, 'only the window worth of reels is admitted');
  assert.equal(r.json.waiting, 5, 'the leftovers are counted, not silently dropped');
  const rows = await queueRows();
  assert.equal(rows.length, DEFAULT_IMPORT_BATCH);
  assert.ok(rows.every(x => x.file_path.startsWith(VIDEO_DIR())), 'files are referenced where they lie, not copied');
});

test('a second import while the window is full admits nothing new', async () => {
  makeVideos(4, 'b');
  const r = await app.api('POST', '/api/folder/load', { path: VIDEO_DIR(), pageId: PAGE });
  assert.equal(r.status, 200);
  assert.equal(r.json.queued, 0, 'the rolling window is what keeps the queue at 25');
  assert.equal(r.json.waiting, 9, 'the 4 new clips plus the 5 still waiting');
  assert.equal((await queueRows()).length, DEFAULT_IMPORT_BATCH);
});

test('queue health reports lost files as a blocker and names the folder it lost them from', async () => {
  const rows = await queueRows();
  const victim = rows[0];
  fs.unlinkSync(victim.file_path);
  const r = await app.api('GET', `/api/queue/health?pageId=${PAGE}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.missing, 1);
  assert.equal(r.json.ok, false);
  assert.ok(r.json.blockers.includes('files'), JSON.stringify(r.json.blockers));
  assert.deepEqual(r.json.missing_dirs, [VIDEO_DIR()]);
});

test('deleting a queued video logs it, and a later import does not quietly bring it back', async () => {
  const rows = await queueRows();
  const target = rows[1];
  const del = await app.api('DELETE', `/api/queue/${target.id}?pageId=${PAGE}`);
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(del.json.ok, true);

  const left = await queueRows();
  assert.equal(left.length, DEFAULT_IMPORT_BATCH - 1);
  const logged = await db.query('select file_hash from deleted_log where page_id=$1', [PAGE]);
  assert.deepEqual(logged.rows.map(r => r.file_hash), [target.file_hash], 'the hash is logged so the reel is never re-imported by surprise');

  const re = await app.api('POST', '/api/folder/load', { path: VIDEO_DIR(), pageId: PAGE });
  assert.equal(re.status, 200);
  assert.equal(re.json.previouslyDeleted, 1, 'it is reported as previously deleted');
  assert.ok(!(await queueRows()).some(r => r.file_hash === target.file_hash), 'and it does not come back on its own');
});

test('deleting the same row twice says so instead of pretending to have removed a file', async () => {
  const rows = await queueRows();
  const again = await app.api('DELETE', `/api/queue/${rows[0].id}?pageId=nope`);
  assert.equal(again.status, 404);
  const noPage = await app.api('DELETE', `/api/queue/${rows[0].id}`);
  assert.equal(noPage.status, 400, 'pageId is required, so a stray id cannot delete across pages');
});

test('the update check never reads a failed feed as "up to date", and carries the installer integrity fields', async () => {
  const t0 = Date.now();
  const first = await app.api('GET', '/api/version?refresh=1');
  const elapsed = Date.now() - t0;
  assert.equal(first.status, 200);
  assert.ok(elapsed < 4000, `the endpoint must answer at once instead of waiting on the feed (took ${elapsed}ms)`);
  // This suite points UPDATE_FEED_URL at a closed localhost port on purpose, so the
  // failure is guaranteed and no test reaches the internet.
  assert.equal(first.json.pending, true, 'the very first answer is "checking now", never a stale number');
  assert.ok('installerSize' in first.json && 'installerSha256' in first.json && 'installerName' in first.json,
    'the integrity fields are part of the contract even when unknown');

  let settled = first.json;
  const until = Date.now() + 20000;
  while (Date.now() < until && !settled.checkedAt) {
    await new Promise(r => setTimeout(r, 300));
    settled = (await app.api('GET', '/api/version')).json;
  }
  assert.ok(settled.checkedAt, 'the background check must eventually report, not stay pending forever');
  assert.ok(settled.error, `a refused feed has to be reported as an error, got ${JSON.stringify(settled)}`);
  assert.equal(settled.source, 'bundled', 'and it falls back to the snapshot shipped inside the app');
  assert.equal(settled.updateAvailable, false, 'nothing is invented');
  assert.equal(settled.checking, false);
});

test('a video streams only to the user whose row it is', async () => {
  const rows = await queueRows();
  // An earlier test deleted one file off the disk to check the health report, so
  // pick a row that still has its video.
  const mine = rows.find(r => fs.existsSync(r.file_path));
  assert.ok(mine, 'the queue has no row with a file left on disk');
  const bad = await app.api('GET', '/uploads/not-a-uuid');
  assert.equal(bad.status, 400);
  const foreign = await db.query(`insert into queue (user_id, file_path, file_name, file_hash, page_id)
      values ('someone-else',$1,'theirs.mp4','their-hash',$2) returning id`, [mine.file_path, PAGE]);
  const other = foreign.rows[0].id;
  const scoped = await app.api('GET', `/uploads/${other}`);
  assert.equal(scoped.status, 404, 'a foreign user id must not stream someone else file');
  const own = await app.api('GET', `/uploads/${mine.id}`);
  assert.ok(own.status === 200 || own.status === 206, `own file should stream, got ${own.status}`);
  assert.match(own.text, /^.+/, 'and the bytes arrive');
  await db.query('delete from queue where id=$1', [other]);
});

test('the admin routes stay closed without the key', async () => {
  const noKey = await app.api('POST', '/api/admin/backup', {});
  assert.equal(noKey.status, 403, JSON.stringify(noKey.json));
  const wrong = await app.api('GET', '/api/admin/backups', undefined, { 'x-admin-key': 'guess' });
  assert.equal(wrong.status, 403);
  const right = await app.api('GET', '/api/admin/backups', undefined, { 'x-admin-key': app.adminKey });
  assert.equal(right.status, 200, 'the guard is the only thing between a LAN peer and a database dump');
});

test('the power strip answers what the queue is allowed to show', async () => {
  const r = await app.api('GET', '/api/power');
  assert.equal(r.status, 200);
  for (const field of ['posting', 'keepAwake', 'overdue']) {
    assert.ok(field in r.json, `/api/power must expose ${field}`);
  }
  assert.equal(r.json.keepAwake, false, 'automation is off, so nothing may hold the machine awake');
});

test('a second instance sharing this database refuses to start', async () => {
  const env = { ...app.childEnv, PORT: String(app.port + 1) };
  const second = await H.spawnSecondInstance(env);
  assert.equal(second.code, 3, `expected the lock to stop it, got ${second.code}\n${second.text.slice(-800)}`);
  assert.match(second.text, /already using this database/i);
});

test('an unknown api route is a 404, and a broken body is a 4xx rather than a crash', async () => {
  const gone = await app.api('GET', '/api/no-such-thing');
  assert.equal(gone.status, 404);
  const raw = await fetch(app.base + '/api/settings', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"pageId": ',
  });
  const text = await raw.text();
  assert.ok(raw.status >= 400 && raw.status < 500, `malformed JSON should be a client error, got ${raw.status}: ${text.slice(0, 200)}`);
  const alive = await app.api('GET', '/api/health');
  assert.equal(alive.status, 200, 'and the server is still serving afterwards');
});
