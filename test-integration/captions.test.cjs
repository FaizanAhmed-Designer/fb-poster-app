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
