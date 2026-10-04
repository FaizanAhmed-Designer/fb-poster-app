// v10 columns, checked against the database the app actually migrated - not against
// the source text, because a typo in a column name is invisible until something
// tries to write it.
const test = require('node:test');
const assert = require('node:assert');
const H = require('./app.cjs');

let app, db;
test.before(async () => { app = await H.start(); db = await app.db(); });
test.after(async () => {
  if (db) await db.end().catch(() => {});
  if (app) {
    await app.stop().catch(() => {});
    // Damage to a real database is checked first and, if it throws, is the error this
    // run reports: runTeardown appends a leak rather than letting it overwrite the
    // diagnosis. See test-integration/teardown.test.cjs.
    await H.runTeardown(app);
  }
});

const EXPECT = [
  ['queue', 'seen', 'text', ''],
  ['queue', 'caption_source', 'text', ''],
  ['queue', 'caption_grounded', 'boolean', 'false'],
  ['queue', 'caption_reason', 'text', ''],
  ['page_settings', 'ai_vision_model', 'text', 'qwen/qwen3.8-27b'],
];

test('migration v10 adds every grounding column with the right type, nullability and default', async () => {
  const { rows } = await db.query(
    `select table_name, column_name, data_type, is_nullable, column_default
       from information_schema.columns
      where table_schema='public' and (table_name='queue' or table_name='page_settings')`);
  for (const [table, column, type, dflt] of EXPECT) {
    const hit = rows.find(r => r.table_name === table && r.column_name === column);
    assert.ok(hit, `${table}.${column} is missing - v10 did not run`);
    assert.equal(hit.data_type, type, `${table}.${column} type`);
    assert.equal(hit.is_nullable, 'NO', `${table}.${column} must be not null`);
    // A column with no default reports null here, and `String(null || '')` turns that
    // into the '' three of these columns are supposed to default to - so the old
    // version of this test could never have failed on a missing default. Assert the
    // default exists, then normalise the string.
    assert.notEqual(hit.column_default, null, `${table}.${column} has no default at all`);
    const bare = String(hit.column_default).replace(/::.*$/, '').replace(/^'/, '').replace(/'$/, '');
    assert.equal(bare, dflt, `${table}.${column} default`);
  }
});

test('a queue row can be written with grounding fields and read back', async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id, seen, caption_source, caption_grounded, caption_reason)
     values ('local-user','C:\\x\\a.mp4','a.mp4','h1','p1','a dog on a beach','vision',true,'')
     returning seen, caption_source, caption_grounded, caption_reason`);
  // `seen` is the whole point of the column: what the model observed has to survive the
  // write unchanged, or there is nothing to compare a caption against later.
  assert.equal(rows[0].seen, 'a dog on a beach', 'the observation round-trips');
  assert.equal(rows[0].caption_source, 'vision');
  assert.equal(rows[0].caption_grounded, true);
  assert.equal(rows[0].caption_reason, '');
  await db.query('delete from queue where file_hash=$1', ['h1']);
});

test('new rows default to ungrounded with no caption source', async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
     values ('local-user','C:\\x\\b.mp4','b.mp4','h2','p1')
     returning caption_source, caption_grounded, caption_reason, seen`);
  assert.deepEqual(rows[0], { caption_source: '', caption_grounded: false, caption_reason: '', seen: '' });
  await db.query('delete from queue where file_hash=$1', ['h2']);
});

test('v12 gives a queue row a place to say where its bytes live', async () => {
  const { rows } = await db.query(
    `select column_name, is_nullable, column_default from information_schema.columns
      where table_schema='public' and table_name='queue' and column_name in ('storage_kind','storage_ref')`);
  assert.equal(rows.length, 2, 'both storage columns must exist - v12 did not run');
  const kind = rows.find(r => r.column_name === 'storage_kind');
  assert.equal(kind.is_nullable, 'NO');
  assert.equal(String(kind.column_default).replace(/::.*$/, '').replace(/^'|'$/g, ''), 'file',
    'the default is the desktop answer, so every old row and old insert keeps working');
  const ref = rows.find(r => r.column_name === 'storage_ref');
  assert.equal(String(ref.column_default).replace(/::.*$/, '').replace(/^'|'$/g, ''), '',
    'not null: absence is an empty string, not a null every reader has to handle');
});

test('a stored row carries its url and its delete id together', async () => {
  // The point of the pair: file_path is what the scheduler streams from and storage_ref is
  // what makes the asset deletable. A row holding only the first is a bill nobody can cancel.
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id, file_size, storage_kind, storage_ref)
     values ('local-user','https://res.cloudinary.com/x/v1/reel.mp4','reel.mp4','hs1','p1',4096,'cloudinary','fb-poster/reel')
     returning file_path, storage_kind, storage_ref, file_size`);
  assert.deepEqual(rows[0], {
    file_path: 'https://res.cloudinary.com/x/v1/reel.mp4',
    storage_kind: 'cloudinary',
    storage_ref: 'fb-poster/reel',
    file_size: '4096',
  });
  await db.query('delete from queue where file_hash=$1', ['hs1']);
});

test('a page that never chose a vision model still gets the one that works', async () => {
  // information_schema says the default is there; this says the value a real
  // page_settings row actually carries, because that is what the caption call reads.
  const { rows } = await db.query(
    `insert into page_settings (user_id, page_id) values ('local-user','p-vision-default')
     returning ai_vision_model`);
  assert.equal(rows[0].ai_vision_model, 'qwen/qwen3.8-27b');
  const written = await db.query(
    `update page_settings set ai_vision_model='other/model' where page_id='p-vision-default'
     returning ai_vision_model`);
  assert.equal(written.rows[0].ai_vision_model, 'other/model', 'and a page can still override it');
  await db.query('delete from page_settings where page_id=$1', ['p-vision-default']);
});
