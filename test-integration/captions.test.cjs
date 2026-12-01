// Routes: who may ask for a caption, and what state a row ends up in. The provider itself is
// not reached from here - HTTP gives no way to inject deps, and calling Groq to test a router
// would spend the owner's quota proving nothing about the router. The two HTTP tests that DO
// run the caption path are the two that answer before any binary or any request: a page with no
// API key, and a row that is not on the page. Everything about what a caption says is covered
// hermetically in test/composecaption.test.cjs, and the DB write shape is asserted here on the
// rows those routes do touch.
const test = require('node:test');
const assert = require('node:assert');
const { before, after } = require('node:test');

const H = require('./app.cjs');
const { composeCaptionForRow, GROUND_REASONS } = require('../captionCompose.cjs');

let app = null;
let db = null;
const PAGE = '300000000000001';

before(async () => {
  app = await H.start();
  db = await app.db();
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Cap',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE, name: 'Cap', access_token: 't' }])]);
});

after(async () => {
  if (db) await db.end().catch(() => {});
  if (app) {
    await app.stop().catch(() => {});
    // verifyNoRealDamage first, then the scratch drop and the temp dir - the harness ordering,
    // so a red run still names the damage rather than the leak.
    await H.runTeardown(app);
  }
});

async function newRow(name, pageId = PAGE, extra = {}) {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
      values ('local-user', $1, $2, $3, $4) returning id, file_path, status, caption, caption_source, caption_grounded, caption_reason, seen`,
    [`C:\\x\\${name}.mp4`, `${name}.mp4`, `${name}-hash`, pageId]
  );
  if (extra.status) {
    await db.query('update queue set status = $2 where id = $1', [rows[0].id, extra.status]);
  }
  return rows[0];
}

async function rowState(id) {
  return (await db.query(
    'select caption, caption_source, caption_grounded, caption_reason, seen from queue where id = $1', [id]
  )).rows[0];
}

test('asking for a caption on a row that is not there is a 404', async () => {
  const r = await app.api('POST', '/api/queue/00000000-0000-4000-8000-000000000000/ai-caption', { pageId: PAGE });
  assert.equal(r.status, 404, r.text);
});

test('asking for a caption on a page that does not own the row is a 404', async () => {
  const row = await newRow('otherpage');
  const r = await app.api('POST', `/api/queue/${row.id}/ai-caption`, { pageId: '999999999999999' });
  assert.equal(r.status, 404, r.text);
  assert.deepEqual(await rowState(row.id), {
    caption: '', caption_source: '', caption_grounded: false, caption_reason: '', seen: '',
  }, 'a refused request writes nothing at all, not even a reason');
});

test('a row that already posted is not re-captioned', async () => {
  const row = await newRow('postedrow', PAGE, { status: 'posted' });
  const r = await app.api('POST', `/api/queue/${row.id}/ai-caption`, { pageId: PAGE });
  assert.equal(r.status, 404, r.text, 'the caption belongs to the queue, not to the history');
});

test('an owner-typed caption is accepted and marked trusted', async () => {
  const row = await newRow('o');
  const r = await app.api('POST', `/api/queue/${row.id}/caption-owner`, { pageId: PAGE, text: 'our dog found the sea' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await rowState(row.id), {
    caption: 'our dog found the sea', caption_source: 'owner', caption_grounded: true, caption_reason: '', seen: '',
  });
});

test('an empty owner caption is refused with a human sentence', async () => {
  const row = await newRow('e');
  const r = await app.api('POST', `/api/queue/${row.id}/caption-owner`, { pageId: PAGE, text: '   ' });
  assert.equal(r.status, 400, r.text);
  assert.match(r.json.error, /one line/i);
  assert.equal((await rowState(row.id)).caption, '');
});

test('a caption typed for a row on another page does not land on this one', async () => {
  const row = await newRow('crosspage');
  const r = await app.api('POST', `/api/queue/${row.id}/caption-owner`, { pageId: '999999999999999', text: 'ours' });
  assert.equal(r.status, 404, r.text);
  assert.equal((await rowState(row.id)).caption, '', 'nothing was written under the wrong page');
});

test('a single row with no API key answers 200 and keeps the row honest', async () => {
  // The whole point of the ruling: a missing caption is information, not an outage. This is the
  // caption path running end to end through the real router, the real queue row and the real
  // UPDATE - and it stops at the key, so no binary is exec'd and no request is made.
  const row = await newRow('nokey');
  const r = await app.api('POST', `/api/queue/${row.id}/ai-caption`, { pageId: PAGE });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.reason, 'no-api-key');
  assert.match(r.json.detail, /Groq API key/i);
  assert.equal(r.json.caption, '', 'nothing invented is handed back either');
  assert.deepEqual(await rowState(row.id), {
    caption: '', caption_source: '', caption_grounded: false, caption_reason: 'no-api-key', seen: '',
  });
});

test('the batch refuses to start without a key, and writes nothing', async () => {
  const row = await newRow('batchnokey');
  const r = await app.api('POST', '/api/queue/ai-caption-all', { pageId: PAGE });
  assert.equal(r.status, 400, r.text);
  assert.match(r.json.error, /API key/i);
  assert.equal((await rowState(row.id)).caption_reason, '', 'no half-run, no reason stamped on the row');
});

test('the queue hands the grounding columns to the client without a second query', async () => {
  const row = await newRow('shape');
  const r = await app.api('GET', `/api/queue?pageId=${PAGE}`);
  assert.equal(r.status, 200, r.text);
  const found = (r.json.rows || []).filter(x => x.id === row.id);
  assert.equal(found.length, 1, JSON.stringify((r.json.rows || []).length));
  for (const col of ['seen', 'caption_source', 'caption_grounded', 'caption_reason']) {
    assert.ok(Object.prototype.hasOwnProperty.call(found[0], col), `/api/queue must carry ${col} - select * is the contract, adding a query is not`);
  }
});

test('with no key saved the caption path stops before anything is asked of the machine or the provider', async () => {
  // What this test's name used to claim was "no ffmpeg" - but the key check answers first, so the
  // frames stub below had never been called. Now it asserts the gate it actually exercises: the
  // row is answered without a decoder being started and without a request being made.
  const row = await newRow('nokeygate');
  let framesAsked = 0, modelAsked = 0;
  const r = await composeCaptionForRow(row, { ai_api_key: '', ai_vision_model: 'x' }, {
    frames: async () => { framesAsked++; return { ok: false, files: [], reason: 'no-ffmpeg' }; },
    model: async () => { modelAsked++; return { parsed: { seen: 'x', caption: 'y', tags: [] } }; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-api-key');
  assert.equal(r.caption, '');
  assert.equal(framesAsked, 0, 'a page with no key must not spawn a decoder');
  assert.equal(modelAsked, 0, 'and must not make a request');
});

test('with no ffmpeg the row is left honest, not captioned with fiction', async () => {
  // The name's promise, kept this time: a key IS saved, so the answer comes from the decoder and
  // not from the gate. Still no binary: the frames seam is stubbed, which is the point of it.
  const row = await newRow('noffmpeg');
  let modelAsked = 0;
  const r = await composeCaptionForRow(row, { ai_api_key: 'gsk-stub-never-sent', ai_vision_model: 'x' }, {
    frames: async () => ({ ok: false, files: [], reason: 'no-ffmpeg', note: 'ffmpeg.exe was not found in any of the usual folders' }),
    model: async () => { modelAsked++; return { parsed: { seen: 'x', caption: 'y', tags: [] } }; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-ffmpeg', 'the reason names the thing the owner can actually fix');
  assert.equal(r.caption, '');
  assert.equal(modelAsked, 0, 'no frames means no request: the model is never asked to describe a video nobody showed it');
  assert.match(r.detail, /ffmpeg/i);
});

test('nothing a route can answer with is outside the reasons the queue knows', async () => {
  // The set Task 6 maps to sentences: if the live app produced a reason outside it, the queue
  // would show the owner a word with no explanation.
  const row = await newRow('reasonset');
  const r = await app.api('POST', `/api/queue/${row.id}/ai-caption`, { pageId: PAGE });
  assert.ok(GROUND_REASONS.has(r.json.reason), `${r.json.reason} is not a known reason`);
  const stored = (await db.query('select caption_reason from queue where id = $1', [row.id])).rows[0].caption_reason;
  assert.ok(stored === '' || GROUND_REASONS.has(stored), `row carries '${stored}'`);
});

test('with a key saved the app really looks at the clip, and a clip it cannot ground stays empty with a named reason', async () => {
  // Everything above this test stops at the API key or stubs the seams, so the production
  // DEFAULT_DEPS - the real decoder, the real UPDATE - had never been driven from a route.
  // This is the design doc's rule proven on that path: the row is entered (a key exists, so
  // nothing is stopped at the gate), the clip cannot be read, and the row is left with an
  // EMPTY caption and a NAMED reason. No request is made: the decoder answers before the
  // transport is reached, which is why 'no-api-key' and 'provider-error' are excluded below -
  // either one would mean the row never got as far as the file.
  await db.query(
    `insert into app_config (user_id, ai_api_key) values ('local-user', $1)
      on conflict (user_id) do update set ai_api_key = excluded.ai_api_key`,
    ['gsk-integration-stub-never-used']
  );
  const row = await newRow('noground');
  const r = await app.api('POST', `/api/queue/${row.id}/ai-caption`, { pageId: PAGE });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, false);
  assert.notEqual(r.json.reason, '', 'a refusal that names nothing is the silence this feature replaced');
  assert.ok(GROUND_REASONS.has(r.json.reason), `${r.json.reason} is not a reason the queue can explain`);
  assert.notEqual(r.json.reason, 'no-api-key', 'a key was saved, so the row was not stopped at the gate');
  assert.notEqual(r.json.reason, 'provider-error', 'no request was made, so no outage can be claimed');
  assert.equal(r.json.caption, '', 'and the answer handed back is not a caption either');
  assert.equal(r.json.seen, '', 'nothing was observed, so nothing is kept as an observation');
  assert.deepEqual(await rowState(row.id), {
    caption: '', caption_source: '', caption_grounded: false, caption_reason: r.json.reason, seen: '',
  }, 'the row carries the same named reason the route answered with, and no caption at all');
  // The other half of the rule: a caption is never a gate. The reel is still queued, still
  // unscheduled-for-failure, and nothing the caption attempt wrote can hold it back.
  const after = (await db.query('select status, error, caption from queue where id = $1', [row.id])).rows[0];
  assert.equal(after.status, 'queued', 'a refused caption does not take the row out of the queue');
  assert.equal(after.error, null, 'nor is it recorded as a post failure - it was never a post');
  assert.equal(after.caption, '');
});

// ---------------------------------------------------------------- the door the owner actually uses
//
// Round 1 review, Important 3. The queue's caption textarea saves through PATCH /api/queue/:id/
// caption, and until now that statement wrote `caption` and nothing else. So an owner's own
// sentence sat on a row with caption_source='', caption_grounded=false and whatever
// caption_reason an earlier failed attempt had left - while the newer /caption-owner route stamped
// all five columns correctly. Two doors, two meanings, and the invariant "a caption says only what
// the model saw or the owner typed" unverifiable on the more-used path. These tests are why both
// doors now go through the one outcome writer.

test('typing a caption into the queue box is recorded as the owner typing it', async () => {
  const row = await newRow('manualdoor');
  // A stale failure from an earlier attempt, so "cleared" is provable rather than assumed.
  await db.query(`update queue set caption_reason = 'not-grounded', caption_source = '', caption_grounded = false where id = $1`, [row.id]);
  const r = await app.api('PATCH', `/api/queue/${row.id}/caption`, { caption: 'our dog found the sea', pageId: PAGE });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await rowState(row.id), {
    caption: 'our dog found the sea', caption_source: 'owner', caption_grounded: true, caption_reason: '', seen: '',
  }, 'the row must be able to say who wrote its caption, on the door the owner really uses');
});

test('both owner doors leave the row identical, because they run the same statement', async () => {
  const viaRoute = await newRow('doorowner');
  const viaPatch = await newRow('doorpatch');
  const text = 'first beach day, she did not like it';
  const a = await app.api('POST', `/api/queue/${viaRoute.id}/caption-owner`, { pageId: PAGE, text });
  const b = await app.api('PATCH', `/api/queue/${viaPatch.id}/caption`, { caption: text, pageId: PAGE });
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  assert.deepEqual(await rowState(viaPatch.id), await rowState(viaRoute.id),
    'two doors, one meaning: a caption is a caption wherever it was typed');
});

test('an owner edit keeps the observation from an earlier attempt, and a cleared box is honest', async () => {
  const row = await newRow('editskeepseen');
  await db.query(`update queue set seen = 'a puppy in shallow water' where id = $1`, [row.id]);
  await app.api('PATCH', `/api/queue/${row.id}/caption`, { caption: 'our girl met the sea', pageId: PAGE });
  assert.equal((await rowState(row.id)).seen, 'a puppy in shallow water', 'typing over a caption does not erase what was seen');
  const cleared = await app.api('PATCH', `/api/queue/${row.id}/caption`, { caption: '', pageId: PAGE });
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual(await rowState(row.id), {
    caption: '', caption_source: '', caption_grounded: false, caption_reason: '', seen: 'a puppy in shallow water',
  }, 'an empty caption is not a vouched-for caption - but the observation stays for the owner to use');
});

test('a caption typed for a row on another page still does not land, through the manual door', async () => {
  const row = await newRow('manualcrosspage');
  const r = await app.api('PATCH', `/api/queue/${row.id}/caption`, { caption: 'ours', pageId: '999999999999999' });
  assert.equal(r.status, 404, r.text);
  assert.deepEqual(await rowState(row.id), {
    caption: '', caption_source: '', caption_grounded: false, caption_reason: '', seen: '',
  });
});

// ---------------------------------------------------------------- the free frames route
//
// These run a real ffmpeg over a clip this file synthesises, because the whole claim of the
// route is "look at the video without paying for the privilege", and that is only worth
// asserting end to end. Nothing here needs or touches an API key: the route never reads
// settings, so a page with no Groq key still gets its frames. That is the difference between
// this and every caption path above it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);
const FBINS = require('../frameExtract.cjs').locateBinaries({ env: process.env });

let clipDir = null;
let realClip = null;

before(async () => {
  if (!FBINS.ffmpeg) return;
  clipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbposter-freeframes-'));
  realClip = path.join(clipDir, 'synth.mp4');
  await execFileP(FBINS.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=15',
    '-pix_fmt', 'yuv420p', '-y', realClip,
  ]);
});

test.after(async () => {
  if (clipDir) fs.rmSync(clipDir, { recursive: true, force: true });
});

const skipNoFfmpeg = FBINS.ffmpeg ? false : `no ffmpeg on this machine: ${FBINS.reason || ''}`;

test('a row can be looked at with no key, no token and no provider', { skip: skipNoFfmpeg }, async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
      values ('local-user', $1, 'synth.mp4', 'free-frames-hash', $2) returning id`,
    [realClip, PAGE]
  );
  const id = rows[0].id;
  const r = await app.api('GET', `/api/queue/${id}/frames?pageId=${PAGE}`);
  assert.equal(r.status, 200, r.json && r.json.error);
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.ok(Array.isArray(r.json.frames) && r.json.frames.length >= 1, 'at least one frame came back');
  assert.ok(r.json.frames.length <= 3, `the extractor caps at three, got ${r.json.frames.length}`);
  for (const f of r.json.frames) {
    assert.match(f.dataUrl, /^data:image\/jpeg;base64,/, 'a real JPEG, not a path the browser cannot read');
    assert.ok(f.bytes > 500, `a frame with actual pixels: ${f.bytes}`);
  }
  assert.equal(r.json.costTokens, 0, 'the route says out loud that this cost nothing');
  assert.equal(r.json.source, 'local');
  await db.query('delete from queue where id = $1', [id]);
});

test('a second look is served from the same cached frames, not decoded again', { skip: skipNoFfmpeg }, async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
      values ('local-user', $1, 'synth2.mp4', 'free-frames-cache-hash', $2) returning id`,
    [realClip, PAGE]
  );
  const id = rows[0].id;
  const a = await app.api('GET', `/api/queue/${id}/frames?pageId=${PAGE}`);
  const b = await app.api('GET', `/api/queue/${id}/frames?pageId=${PAGE}`);
  assert.equal(a.json.ok && b.json.ok, true);
  assert.deepEqual(b.json.frames.map(f => f.bytes), a.json.frames.map(f => f.bytes),
    'identical frames the second time - the key is the content hash, so the cache is per clip');
  await db.query('delete from queue where id = $1', [id]);
});

// The 247 rows on this machine's real queue that point at another drive or another Windows
// user. Naming the path is the point: "no frames" alone would read as a broken video, and the
// truth is that the file is simply not here — which no decoder, free or paid, can fix.
test('a row whose file is not on this computer says so, by path', async () => {
  const row = await newRow('gone-from-disk');
  const r = await app.api('GET', `/api/queue/${row.id}/frames?pageId=${PAGE}`);
  assert.equal(r.status, 200, 'a missing file is information, not a server error');
  assert.equal(r.json.ok, false);
  assert.equal(r.json.reason, 'missing-file');
  assert.deepEqual(r.json.frames, []);
  assert.match(r.json.note, /gone-from-disk\.mp4/, 'the note names the file it looked for');
  assert.match(r.json.note, /not on this computer|has to be back/i, 'and says what has to happen, not that ffmpeg failed');
});

test('frames are page-scoped and need a pageId', async () => {
  const row = await newRow('scoped');
  const noPage = await app.api('GET', `/api/queue/${row.id}/frames`);
  assert.equal(noPage.status, 400, 'pageId is required, so an id alone cannot read another page');
  const wrongPage = await app.api('GET', `/api/queue/${row.id}/frames?pageId=999999999999999`);
  assert.equal(wrongPage.status, 404, 'and a row that is not on that page does not exist');
});

test('the frames route is read-only: it never writes a caption or a reason', { skip: skipNoFfmpeg }, async () => {
  // Uses the real synthesised clip on purpose. Pointing it at an absent file would make the
  // route answer ok:false - correctly - and the test would then be asserting that a refusal
  // wrote nothing, which is a much weaker claim than the one the name makes.
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
      values ('local-user', $1, 'read-only.mp4', 'free-frames-readonly-hash', $2) returning id`,
    [realClip, PAGE]
  );
  const id = rows[0].id;
  const first = await app.api('GET', `/api/queue/${id}/frames?pageId=${PAGE}`);
  const again = await app.api('GET', `/api/queue/${id}/frames?pageId=${PAGE}`);
  assert.equal(first.json.ok, true, 'a real clip went through the route');
  assert.equal(again.json.ok, true, 'twice');
  const s = await rowState(id);
  assert.equal(s.caption, '', 'looking at frames writes no text');
  assert.equal(s.caption_reason, '', 'and records no failure, because nothing was attempted');
  assert.equal(s.caption_source, '', 'caption_source stays unset until the owner actually saves');
  assert.equal(s.caption_grounded, false, 'and nothing is claimed as checked');
  await db.query('delete from queue where id = $1', [id]);
});


// ---------------------------------------------------------------- the batch free write

async function setMode(pageId, mode) {
  await db.query(
    `insert into page_settings (user_id, page_id, ai_caption_mode) values ('local-user', $1, $2)
     on conflict (user_id, page_id) do update set ai_caption_mode = excluded.ai_caption_mode`,
    [pageId, mode]);
}
// One job at a time is the design (it is CPU-bound work on a four-core laptop), which means a test
// must not assume the machine is idle just because the previous test finished its own page.
async function waitIdle(app) {
  for (let i = 0; i < 120; i++) {
    const st = (await app.api('GET', '/api/queue/caption-free-all?pageId=0')).json;
    if (st.running === false) return st;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the free-caption job never went idle');
}

async function clearMode(pageId) {
  await db.query('delete from page_settings where user_id = $1 and page_id = $2', ['local-user', pageId]);
}

test('the batch writes the rows that have no caption, and leaves the one that does', async () => {
  const PAGE2 = '300000000000002';
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Batch',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE2, name: 'Curio Animals', access_token: 't' }])]);
  await setMode(PAGE2, 'local');
  try {
    const a = await newRow('b1', PAGE2);
    const b = await newRow('b2', PAGE2);
    const mine = await newRow('b3', PAGE2);
    await db.query("update queue set caption = 'my own line', caption_source = 'owner', caption_grounded = true where id = $1", [mine.id]);

    await waitIdle(app);
    const r = await app.api('POST', '/api/queue/caption-free-all', { pageId: PAGE2 });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.started, true, r.text);
    assert.equal(r.json.total, 2, 'the count of rows it is about to work on');
    let st = null;
    for (let i = 0; i < 60; i++) {
      st = (await app.api('GET', `/api/queue/caption-free-all?pageId=${PAGE2}`)).json;
      if (st.running === false) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    assert.equal(st.written, 2, JSON.stringify(st));
    assert.equal(st.remaining, 0, 'the owner is told what is left, in rows not in guesses');

    for (const row of [a, b]) {
      const st = await rowState(row.id);
      assert.ok(st.caption.length > 20, `${row.file_name} got no caption: ${JSON.stringify(st)}`);
      assert.equal(st.caption_source, 'local', 'the row says who wrote it');
      assert.equal(st.caption_grounded, false, 'and it does not claim to have looked at a picture it could not read');
      assert.equal(st.caption_reason, '', 'a caption that landed is not also a failure');
    }
    assert.deepEqual(await rowState(mine.id), {
      caption: 'my own line', caption_source: 'owner', caption_grounded: true, caption_reason: '', seen: '',
    }, 'the batch never overwrites words the owner typed');
  } finally { await clearMode(PAGE2); }
});

test('the batch refuses a page that is not in the free mode, and stamps nothing', async () => {
  const PAGE3 = '300000000000003';
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Paid',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE3, name: 'Curio Animals', access_token: 't' }])]);
  await setMode(PAGE3, 'vision');
  try {
    const row = await newRow('p1', PAGE3);
    const r = await app.api('POST', '/api/queue/caption-free-all', { pageId: PAGE3 });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json.error, /On this PC| Settings/i, 'and says where to change it');
    assert.deepEqual(await rowState(row.id), {
      caption: '', caption_source: '', caption_grounded: false, caption_reason: '', seen: '',
    }, 'a refused batch writes not even a reason');
  } finally { await clearMode(PAGE3); }
});

test('a page with no name and no folder is answered with the reason, not an empty success', async () => {
  const PAGE5 = '300000000000005';
  // A page record with no name at all: the free writer's only refusal is having nothing to say.
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Nameless',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE5, name: '', access_token: 't' }])]);
  await setMode(PAGE5, 'local');
  try {
    const row = await newRow('n1', PAGE5);
    const r = await app.api('POST', `/api/queue/${row.id}/ai-caption`, { pageId: PAGE5, engine: 'free' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'no-words', JSON.stringify(r.json));
    assert.match(r.json.detail, /no name and no sync folder/i, r.json.detail);
    assert.equal((await rowState(row.id)).caption_reason, 'no-words', 'and the row carries the real reason, not not-grounded');
  } finally { await clearMode(PAGE5); }
});

// ---------------------------------------------------------------- the batch, as a job

// Measured on the owner's own 87-second clip: 0.7s to decode the frames, 4.0s to measure them,
// 0.9s to read the text - about 5.6s a row. A folder of 249 is therefore ~23 minutes of work, which
// is not an HTTP request anybody can make to their own app. The batch is a background job instead:
// one press starts it, it writes rows as it goes, and it can be stopped.
test('the free batch starts a job, answers at once, and fills the rows while it runs', async () => {
  const PAGE6 = '300000000000006';
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Job',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE6, name: 'Job Page', access_token: 't' }])]);
  await setMode(PAGE6, 'local');
  try {
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push(await newRow(`j${i}`, PAGE6));

    await waitIdle(app);
    const started = await app.api('POST', '/api/queue/caption-free-all', { pageId: PAGE6 });
    assert.equal(started.status, 202, started.text);
    assert.equal(started.json.started, true, started.text);
    assert.equal(started.json.total, 3, JSON.stringify(started.json));

    // Ask for a second run while it is going: it must say so, not start a second decoder.
    const again = await app.api('POST', '/api/queue/caption-free-all', { pageId: PAGE6 });
    assert.equal(again.status, 409, again.text);
    assert.match(again.json.error, /already running/i, again.text);

    let status = null;
    for (let i = 0; i < 60; i++) {
      status = await app.api('GET', `/api/queue/caption-free-all?pageId=${PAGE6}`);
      if (status.json && status.json.running === false) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(status.json.running, false, JSON.stringify(status.json));
    assert.equal(status.json.written, 3, JSON.stringify(status.json));
    assert.equal(status.json.remaining, 0, JSON.stringify(status.json));

    const filled = await db.query('select caption, caption_source from queue where page_id = $1 order by file_name', [PAGE6]);
    for (const r of filled.rows) {
      assert.ok(r.caption.length > 20, JSON.stringify(r));
      assert.equal(r.caption_source, 'local');
    }
  } finally { await clearMode(PAGE6); }
});

test('the free batch can be stopped, and says it was stopped rather than finished', async () => {
  const PAGE7 = '300000000000007';
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Stop',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE7, name: 'Stop Page', access_token: 't' }])]);
  await setMode(PAGE7, 'local');
  try {
    for (let i = 0; i < 6; i++) await newRow(`s${i}`, PAGE7);
    await waitIdle(app);
    const started = await app.api('POST', '/api/queue/caption-free-all', { pageId: PAGE7 });
    assert.equal(started.status, 202, started.text);
    const stop = await app.api('POST', '/api/queue/caption-free-all/stop', { pageId: PAGE7 });
    assert.equal(stop.json.ok, true, stop.text);
    assert.equal(stop.json.stopping, true, stop.text);

    let status = null;
    for (let i = 0; i < 80; i++) {
      status = await app.api('GET', `/api/queue/caption-free-all?pageId=${PAGE7}`);
      if (status.json.running === false) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(status.json.running, false, JSON.stringify(status.json));
    assert.equal(status.json.stopped, true, 'it says it stopped, so the toast cannot claim it finished');
    const left = (await db.query(
      "select count(*)::int n from queue where page_id = $1 and btrim(coalesce(caption,'')) = ''", [PAGE7])).rows[0].n;
    assert.ok(left >= 0);
    assert.ok(status.json.written + left <= 6, `it wrote ${status.json.written} and left ${left} of 6`);
  } finally { await clearMode(PAGE7); }
});

test('stopping a batch that is not running is an answer, not an error', async () => {
  await waitIdle(app);
  const r = await app.api('POST', '/api/queue/caption-free-all/stop', { pageId: '300000000000099' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.stopping, false, 'nothing was running, and it says so');
});

// The queue UI reads /api/queue/search, not /api/queue. A flag added to only one of them is a flag
// the client never sees - which is how the "Use what it saw" guard first shipped: correct in the
// tests that looked at the route I had just edited, and inert in the browser.
test('both routes that hand rows to the browser carry the same evidence flag', async () => {
  const row = await newRow('flagcheck', PAGE);
  await db.query("update queue set seen = '576x1024 · 87s · brightness 114/255 · 18 luma jumps' where id = $1", [row.id]);
  const prose = await newRow('flagcheck2', PAGE);
  await db.query("update queue set seen = 'a large golden number two on a black background' where id = $1", [prose.id]);

  const list = (await app.api('GET', `/api/queue?pageId=${PAGE}`)).json.rows;
  const search = (await app.api('GET', `/api/queue/search?pageId=${PAGE}`)).json.rows;
  for (const [name, rows] of [['/api/queue', list], ['/api/queue/search', search]]) {
    const measured = rows.find((r) => r.id === row.id);
    const written = rows.find((r) => r.id === prose.id);
    assert.ok(measured, `${name} did not return the row at all`);
    assert.equal(measured.seen_is_measurement, true, `${name}: a measurements line must be flagged as one`);
    assert.equal(written.seen_is_measurement, false, `${name}: a model description stays offerable`);
  }
});
