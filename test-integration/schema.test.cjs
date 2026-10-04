// v11 columns, checked against the database the app actually migrated - not against
// the source text, because a typo in a column name is invisible until something
// tries to write it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const H = require('./app.cjs');

let app, db;
test.before(async () => { app = await H.start(); db = await app.db(); });
test.after(async () => {
  if (db) await db.end().catch(() => {});
  if (app) {
    await app.stop().catch(() => {});
    await H.dropScratch();
    fs.rmSync(app.tmp, { recursive: true, force: true });
  }
});

const EXPECT = [
  ['queue', 'seen', 'text', ''],
  ['queue', 'caption_source', 'text', ''],
  ['queue', 'caption_grounded', 'boolean', 'false'],
  ['queue', 'caption_reason', 'text', ''],
  ['page_settings', 'ai_vision_model', 'text', 'qwen/qwen3.8-27b'],
];

test('migration v11 adds every grounding column with the right type and default', async () => {
  const { rows } = await db.query(
    `select table_name, column_name, data_type, column_default
       from information_schema.columns
      where table_schema='public' and (table_name='queue' or table_name='page_settings')`);
  for (const [table, column, type, dflt] of EXPECT) {
    const hit = rows.find(r => r.table_name === table && r.column_name === column);
    assert.ok(hit, `${table}.${column} is missing - v11 did not run`);
    assert.equal(hit.data_type, type, `${table}.${column} type`);
    const bare = String(hit.column_default || '').replace(/::.*$/, '').replace(/^'/, '').replace(/'$/, '');
    assert.equal(bare, dflt, `${table}.${column} default`);
  }
});

test('a queue row can be written with grounding fields and read back', async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id, seen, caption_source, caption_grounded, caption_reason)
     values ('local-user','C:\\x\\a.mp4','a.mp4','h1','p1','a dog on a beach','vision',true,'')
     returning seen, caption_source, caption_grounded, caption_reason`);
  assert.equal(rows[0].caption_source, 'vision');
  assert.equal(rows[0].caption_grounded, true);
  assert.equal(rows[0].caption_reason, '');
  await db.query('delete from queue where file_hash=$1', ['h1']);
});

test('new rows default to ungrounded with no caption source', async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
     values ('local-user','C:\\x\\b.mp4','b.mp4','h2','p1') returning caption_source, caption_grounded, seen`);
  assert.deepEqual(rows[0], { caption_source: '', caption_grounded: false, seen: '' });
  await db.query('delete from queue where file_hash=$1', ['h2']);
});
