const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  shouldRemoveSourceFile,
  deleteQueuedVideo,
  clearPostedVideos,
} = require('../queueCleanup.cjs');

// A stub pool that records every statement and can be told to fail one, so the
// rollback guarantee is tested without touching the live database.
function makeStubPool({ rows = [], failOn = null } = {}) {
  const statements = [];
  let released = false;
  const client = {
    query(sql, params) {
      const text = String(sql).trim().replace(/\s+/g, ' ');
      statements.push({ text, params });
      if (failOn && text.includes(failOn)) {
        return Promise.reject(new Error(`stub failure on: ${failOn}`));
      }
      if (/^delete from queue/i.test(text)) return Promise.resolve({ rows, rowCount: rows.length });
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release() { released = true; },
  };
  return {
    statements,
    wasReleased: () => released,
    connect: () => Promise.resolve(client),
    has: (frag) => statements.some(s => s.text.includes(frag)),
    order: () => statements.map(s => s.text.split(' ')[0].toLowerCase()),
  };
}

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qcleanup-'));
  const uploadRoot = path.join(root, 'uploads');
  const sourceRoot = path.join(root, 'source');
  fs.mkdirSync(uploadRoot, { recursive: true });
  fs.mkdirSync(sourceRoot, { recursive: true });
  return { root, uploadRoot, sourceRoot };
}

// ---------- shouldRemoveSourceFile ----------

test('shouldRemoveSourceFile: no path means nothing to remove', () => {
  assert.strictEqual(shouldRemoveSourceFile('', 'D:\\app\\uploads', true), false);
  assert.strictEqual(shouldRemoveSourceFile(null, 'D:\\app\\uploads', true), false);
  assert.strictEqual(shouldRemoveSourceFile(undefined, 'D:\\app\\uploads', true), false);
});

test('shouldRemoveSourceFile: files under uploads/ are app copies and always go', () => {
  const uploadRoot = path.join('D:', 'app', 'uploads');
  const inside = path.join(uploadRoot, 'video-1.mp4');
  assert.strictEqual(shouldRemoveSourceFile(inside, uploadRoot, false), true);
});

test('shouldRemoveSourceFile: a source video outside uploads/ survives unless opted in', () => {
  const uploadRoot = path.join('D:', 'app', 'uploads');
  const original = path.join('D:', 'videos', 'batch-1', 'clip.mp4');
  assert.strictEqual(shouldRemoveSourceFile(original, uploadRoot, false), false);
  assert.strictEqual(shouldRemoveSourceFile(original, uploadRoot, true), true);
});

test('shouldRemoveSourceFile: a sibling directory sharing the root prefix is not inside it', () => {
  const uploadRoot = path.join('D:', 'app', 'uploads');
  const lookalike = path.join('D:', 'app', 'uploads-evil', 'clip.mp4');
  assert.strictEqual(shouldRemoveSourceFile(lookalike, uploadRoot, false), false);
});

// ---------- deleteQueuedVideo ----------

test('deleteQueuedVideo: commits the row delete and its deleted_log suppression together', async () => {
  const pool = makeStubPool({ rows: [{ file_path: '', file_hash: 'abc123', file_name: 'a.mp4' }] });
  const res = await deleteQueuedVideo(pool, { id: '1', userId: 'local-user', pageId: '99', deleteSource: false, uploadRoot: 'X' });

  assert.strictEqual(res.deleted, 1);
  assert.ok(pool.has('delete from queue'), 'queue row deleted');
  assert.ok(pool.has('insert into deleted_log'), 'hash suppression recorded');
  assert.ok(pool.has('begin') && pool.has('commit'), 'wrapped in a transaction');
  assert.ok(!pool.has('rollback'), 'no rollback on success');
  assert.strictEqual(pool.wasReleased(), true, 'client returned to the pool');
});

test('deleteQueuedVideo: rolls back and surfaces the error when the suppression write fails', async () => {
  // This is the resurrection bug: the row is gone but the hash was never
  // suppressed, so the next folder load re-imports a video the user deleted.
  const pool = makeStubPool({
    rows: [{ file_path: '', file_hash: 'abc123', file_name: 'a.mp4' }],
    failOn: 'insert into deleted_log',
  });

  await assert.rejects(
    () => deleteQueuedVideo(pool, { id: '1', userId: 'local-user', pageId: '99', deleteSource: false, uploadRoot: 'X' }),
    /stub failure on: insert into deleted_log/,
    'the failure must reach the caller, not be swallowed'
  );
  assert.ok(pool.has('rollback'), 'delete is undone so the row is not lost');
  assert.ok(!pool.has('commit'));
  assert.strictEqual(pool.wasReleased(), true, 'client released even on failure');
});

test('deleteQueuedVideo: a missing row records no suppression and reports zero deleted', async () => {
  const pool = makeStubPool({ rows: [] });
  const res = await deleteQueuedVideo(pool, { id: 'nope', userId: 'local-user', pageId: '99', deleteSource: false, uploadRoot: 'X' });

  assert.strictEqual(res.deleted, 0);
  assert.strictEqual(res.sourceRemoved, 0);
  assert.ok(!pool.has('insert into deleted_log'), 'nothing to suppress');
});

test('deleteQueuedVideo: rows with no hash skip the suppression insert', async () => {
  const pool = makeStubPool({ rows: [{ file_path: '', file_hash: null, file_name: 'a.mp4' }] });
  const res = await deleteQueuedVideo(pool, { id: '1', userId: 'local-user', pageId: '99', deleteSource: false, uploadRoot: 'X' });

  assert.strictEqual(res.deleted, 1);
  assert.ok(!pool.has('insert into deleted_log'), 'a null hash cannot be suppressed');
});

test('deleteQueuedVideo: removes an uploads/ copy but spares the original source file', async () => {
  const { root, uploadRoot, sourceRoot } = makeTempDirs();
  const copy = path.join(uploadRoot, 'video-1.mp4');
  const original = path.join(sourceRoot, 'clip.mp4');
  fs.writeFileSync(copy, 'copy');
  fs.writeFileSync(original, 'original');

  const pool = makeStubPool({
    rows: [
      { file_path: copy, file_hash: 'h1', file_name: 'video-1.mp4' },
      { file_path: original, file_hash: 'h2', file_name: 'clip.mp4' },
    ],
  });
  const res = await deleteQueuedVideo(pool, { id: '1', userId: 'local-user', pageId: '99', deleteSource: false, uploadRoot });

  assert.strictEqual(res.deleted, 2);
  assert.strictEqual(res.sourceRemoved, 1, 'only the uploads/ copy counts');
  assert.strictEqual(fs.existsSync(copy), false, 'app copy removed');
  assert.strictEqual(fs.existsSync(original), true, "user's original untouched");

  fs.rmSync(root, { recursive: true, force: true });
});

test('deleteQueuedVideo: deleteSource removes the original too', async () => {
  const { root, uploadRoot, sourceRoot } = makeTempDirs();
  const original = path.join(sourceRoot, 'clip.mp4');
  fs.writeFileSync(original, 'original');

  const pool = makeStubPool({ rows: [{ file_path: original, file_hash: 'h2', file_name: 'clip.mp4' }] });
  const res = await deleteQueuedVideo(pool, { id: '1', userId: 'local-user', pageId: '99', deleteSource: true, uploadRoot });

  assert.strictEqual(res.sourceRemoved, 1);
  assert.strictEqual(fs.existsSync(original), false);

  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- clearPostedVideos ----------

test('clearPostedVideos: rolls back when the posted_log write fails', async () => {
  const pool = makeStubPool({
    rows: [{ file_path: '', file_hash: 'p1', file_name: 'a.mp4' }],
    failOn: 'insert into posted_log',
  });

  await assert.rejects(
    () => clearPostedVideos(pool, { userId: 'local-user', pageId: '99', deleteAfterPost: false, uploadRoot: 'X' }),
    /stub failure on: insert into posted_log/
  );
  assert.ok(pool.has('rollback'));
  assert.ok(!pool.has('commit'));
  assert.strictEqual(pool.wasReleased(), true);
});

test('clearPostedVideos: only deletes posted rows', async () => {
  const pool = makeStubPool({ rows: [] });
  await clearPostedVideos(pool, { userId: 'local-user', pageId: '99', deleteAfterPost: false, uploadRoot: 'X' });

  const del = pool.statements.find(s => /^delete from queue/i.test(s.text));
  assert.ok(del, 'issued a delete');
  assert.match(del.text, /status = 'posted'/, "must not touch queued or failed rows");
});

test('clearPostedVideos: keeps the source video when delete_after_post is off', async () => {
  const { root, uploadRoot, sourceRoot } = makeTempDirs();
  const original = path.join(sourceRoot, 'clip.mp4');
  fs.writeFileSync(original, 'original');

  const pool = makeStubPool({ rows: [{ file_path: original, file_hash: 'p1', file_name: 'clip.mp4' }] });
  const res = await clearPostedVideos(pool, { userId: 'local-user', pageId: '99', deleteAfterPost: false, uploadRoot });

  assert.strictEqual(res.cleared, 1, 'row still cleared from the queue');
  assert.strictEqual(res.sourceRemoved, 0);
  assert.strictEqual(fs.existsSync(original), true);

  fs.rmSync(root, { recursive: true, force: true });
});

test('clearPostedVideos: honours delete_after_post for source videos', async () => {
  const { root, uploadRoot, sourceRoot } = makeTempDirs();
  const original = path.join(sourceRoot, 'clip.mp4');
  fs.writeFileSync(original, 'original');

  const pool = makeStubPool({ rows: [{ file_path: original, file_hash: 'p1', file_name: 'clip.mp4' }] });
  const res = await clearPostedVideos(pool, { userId: 'local-user', pageId: '99', deleteAfterPost: true, uploadRoot });

  assert.strictEqual(res.sourceRemoved, 1);
  assert.strictEqual(fs.existsSync(original), false);

  fs.rmSync(root, { recursive: true, force: true });
});
