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
  app = await H.start();
  // start() took the fingerprint; it is exposed here so the first test can assert what
  // it covers. The comparison itself is the harness's job (verifyNoRealDamage), so
  // every test file is guarded and not only this one.
  beforeFingerprint = app.beforeFingerprint;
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
    // The real databases are compared before anything else in teardown can throw, and
    // runTeardown keeps it that way: a scratch drop or temp-dir failure is reported
    // behind the damage message instead of replacing it, so a red run still says which
    // of the two it was. See test-integration/teardown.test.cjs.
    await H.runTeardown(app);
  }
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

test('a stored video sends the browser to its url instead of 404ing a file that is not here', async () => {
  const url = 'https://res.cloudinary.com/demo/video/upload/fb-poster/local-user/reel.mp4';
  const ins = await db.query(`insert into queue (user_id, file_path, file_name, file_hash, page_id, file_size, storage_kind, storage_ref)
      values ('local-user',$1,'reel.mp4','stored-hash-1',$2,2048,'cloudinary','fb-poster/reel') returning id`, [url, PAGE]);
  const id = ins.rows[0].id;
  // redirect:'manual' for two reasons. The obvious one is that following the redirect is
  // what an auto-fetching test client does, and this one would then make a real outbound
  // request to a CDN during the suite. The other is that the status the browser sees is the
  // thing under test.
  const res = await fetch(`${app.base}/uploads/${id}`, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
  assert.equal(res.status, 302, 'a preview that quietly 404s looks to the owner like a broken video, not a missing disk');
  assert.equal(res.headers.get('location'), url, 'and it goes to the stored asset, not to a path');
  // The same scope rule as a file: another user's row must not hand out its url.
  const foreign = await db.query(`insert into queue (user_id, file_path, file_name, file_hash, page_id, storage_kind)
      values ('someone-else',$1,'theirs.mp4','stored-hash-2',$2,'cloudinary') returning id`, [url, PAGE]);
  assert.equal((await app.api('GET', `/uploads/${foreign.rows[0].id}`)).status, 404);
  await db.query('delete from queue where file_hash = any($1)', [['stored-hash-1', 'stored-hash-2']]);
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
  for (const field of ['posting', 'overdue']) {
    assert.ok(field in r.json, `/api/power must expose ${field}`);
  }
  // The app no longer holds the machine awake at all, so it must not report a flag about it.
  // A field that is always false still invites a client to render advice built on it.
  assert.equal(r.json.keepAwake, undefined, 'no keepAwake in the response - nothing is held awake any more');
  assert.equal(r.json.shutdownWarning, undefined, 'and no shutdown-warning either');
});

test('/api/app/quit-ask states what stopping would cost, without stopping anything', async () => {
  const r = await app.api('GET', '/api/app/quit-ask');
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.queued, 'number', 'the count is a number even when the queue is empty');
  assert.match(r.json.sentence, /FB Poster|queued|nothing/i, 'the sentence the confirm will show');
  assert.ok('next24h' in r.json && 'inFlight' in r.json);
  assert.equal(fs.existsSync(path.join(app.updateStateDir, '.quit-request.json')), false,
    'asking is not quitting - no request may be written by a GET');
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

// ---------- Task 6: the settings and caption-error surface ----------

test('the model list is asked from the account, and with no key the answer says so', async () => {
  // The scratch app_config holds no AI key, so this route answers BEFORE it could reach Groq -
  // which is the only reason this suite can test the endpoint at all. The with-key branch is
  // covered hermetically against a stubbed fetch in test/aicaption.test.cjs.
  const r = await app.api('GET', `/api/ai/models?pageId=${PAGE}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, false, 'no key is not an outage, and the client must be able to tell them apart');
  assert.equal(r.json.error, 'no-api-key');
  assert.deepEqual(r.json.models, [], 'an empty list, never a guessed one');
  assert.equal(typeof r.json.vision, 'string');
  assert.ok(r.json.vision.length > 0, 'the vision default is still named, so the select can say what will be used');
  assert.doesNotMatch(JSON.stringify(r.json), /gsk_|sk-[A-Za-z0-9]/, 'nothing key-shaped comes back');
});

test('the vision model a page picked is stored per page and comes back unchanged', async () => {
  // This is the column migration v9 added and nothing has ever written: a caption asks
  // `s.ai_vision_model || VISION_MODEL`, so until the settings path carries it, the saved
  // dropdown was decoration.
  const saved = await setSettings({ pageId: PAGE, ...SETTINGS, ai_vision_model: 'qwen/qwen3.8-27b' });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const back = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(back.status, 200);
  assert.equal(back.json.ai_vision_model, 'qwen/qwen3.8-27b');

  // A model id the old two-name whitelist would have rejected still round-trips, because the
  // account decides what exists - and a value that is not an id at all still does not.
  const other = await setSettings({ pageId: PAGE, ...SETTINGS, ai_vision_model: 'openai/gpt-oss-20b' });
  assert.equal(other.status, 200);
  assert.equal((await app.api('GET', `/api/settings?pageId=${PAGE}`)).json.ai_vision_model, 'openai/gpt-oss-20b');

  const junk = await setSettings({ pageId: PAGE, ...SETTINGS, ai_vision_model: 'not a model; set ai_api_key' });
  assert.equal(junk.status, 200, 'a bad model id is not a reason to refuse the whole save');
  assert.equal(junk.json.ok, true, 'and the save answers that it saved - only the one unusable field was dropped');
  const after = await app.api('GET', `/api/settings?pageId=${PAGE}`);
  assert.equal(after.json.ai_vision_model, '', 'it is dropped to the app default instead of stored');
  // The contract used to end with `assert.doesNotMatch(after.json.ai_vision_model, /;/)`, which
  // could not fail: the line above already pins that same field to '', and '' has no semicolon.
  // What can actually break is WHERE the drop happens. mergeSettings hides a bad value on every
  // read, so this green '' is also exactly what a database that kept `not a model; set ai_api_key`
  // in the column looks like from the API - and the next build that stops hiding it sends that
  // text to the provider as a model name. So the row is asked directly.
  const db = await app.db();
  try {
    const stored = await db.query(
      'select ai_vision_model, ai_model, timezone, import_batch_size from page_settings where page_id = $1', [PAGE]);
    assert.equal(stored.rowCount, 1, 'the settings row this save wrote is really in the database');
    assert.equal(stored.rows[0].ai_vision_model, '', 'the rejected id is not sitting in the column, waiting for a read that shows it');
    assert.doesNotMatch(stored.rows[0].ai_model, /;/, 'and it did not leak into the model field beside it');
    assert.equal(stored.rows[0].timezone, SETTINGS.timezone, 'one refused field did not reset the page timezone');
    assert.equal(Number(stored.rows[0].import_batch_size), SETTINGS.import_batch_size, 'or the import window the same save carried');
  } finally {
    await db.end().catch(() => {});
  }
});

test('a caption-owner save the database cannot answer is a JSON error, not a hung request', async () => {
  // The read this route does first used to sit outside any try: a hiccup there left the
  // response to the framework rather than to the route. A row id that cannot exist makes the
  // same query fail for the same reason, on purpose, with no database to break.
  const t0 = Date.now();
  const r = await app.api('POST', '/api/queue/not-a-uuid/caption-owner', { pageId: PAGE, text: 'our dog found the sea' });
  const ms = Date.now() - t0;
  assert.equal(r.status, 500, r.text);
  assert.ok(r.json && typeof r.json.error === 'string', `must answer JSON, got ${r.text.slice(0, 200)}`);
  assert.match(r.json.error, /caption/i, 'the sentence has to be about the thing the owner asked for');
  assert.doesNotMatch(r.json.error, /invalid input syntax|uuid|password|constraint|select /i,
    'and it is a sentence, not the database talking');
  assert.ok(ms < 25_000, `answered in ${ms}ms instead of holding the socket open to the 30s timeout`);
  const alive = await app.api('GET', '/api/health');
  assert.equal(alive.status, 200, 'the server is still serving afterwards');
});
