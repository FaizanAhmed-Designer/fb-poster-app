// The hybrid wiring: which storage a run gets, what cleanup does to a remote asset, and
// the two server rules that keep a hosted run from pretending it has a local folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { storageFor } = require('../storage/index.cjs');
const { removeSourceFiles } = require('../queueCleanup.cjs');
const { resolveApiKey } = require('../aicaption.cjs');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('storageFor picks the storage the mode asks for', () => {
  const local = storageFor({}, { uploadRoot: '/data/uploads' });
  assert.equal(local.kind, 'local', 'no APP_MODE means the desktop app, on disk');
  assert.equal(storageFor({ APP_MODE: 'server' }, { uploadRoot: '/x' }).kind, 'local',
    'selling mode is still a desktop install - it is not a hosted deployment');

  const hosted = storageFor({ APP_MODE: 'hosted', CLOUDINARY_URL: 'cloudinary://k:s@cloud' });
  assert.equal(hosted.kind, 'cloudinary');

  // Cloud storage is optional now: a hosted run with no credentials falls back to the local
  // store instead of throwing. Paid credits were the single point of failure, and once they
  // were spent the run would not start at all - so the answer is a working local store.
  const fell = storageFor({ APP_MODE: 'hosted' });
  assert.equal(fell.kind, 'local', 'hosted with no cloud credentials lands on the local store');
  assert.equal(storageFor({ APP_MODE: 'hosted', CLOUDINARY_CLOUD_NAME: 'half' }).kind, 'local',
    'a partial set of credentials is not a half-configured cloud run - it is a local run');
});

test('cleanup removes a remote asset by its ref, not by its url', async () => {
  const calls = [];
  const store = { delete: async (ref) => { calls.push(ref); return { deleted: true, result: 'ok' }; } };
  const out = await removeSourceFiles([
    { storage_kind: 'cloudinary', storage_ref: 'fba/1/reel', file_path: 'https://cdn/x.mp4' },
    { storage_kind: 'cloudinary', storage_ref: '', file_path: 'https://cdn/y.mp4' },
  ], '/data/uploads', true, store);
  assert.deepEqual(calls, ['fba/1/reel'], 'a row without a public_id cannot be reclaimed - and must be reported, not skipped silently');
  assert.equal(out.removed, 1);
  assert.equal(out.orphaned, 1, 'the asset that could not be deleted is counted: this is how a storage bill starts');
});

test('cleanup still unlinks a local file exactly as it did, and reports both halves', async () => {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fbclean-'));
  try {
    const inside = path.join(tmp, 'a.mp4');
    const outside = path.join(tmp, '..', 'fb-outside-' + path.basename(tmp), 'b.mp4');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(inside, 'x');
    fs.writeFileSync(outside, 'x');
    const r = await removeSourceFiles([
      { storage_kind: 'file', file_path: inside },
      { storage_kind: 'file', file_path: outside },
    ], tmp, false);
    assert.equal(r.removed, 1, 'only the copy this app made is its to delete');
    assert.equal(fs.existsSync(inside), false);
    assert.equal(fs.existsSync(outside), true, 'the user own folder is still governed by the opt-in, unchanged');
    fs.writeFileSync(inside, 'x');
    const again = await removeSourceFiles([{ storage_kind: 'file', file_path: inside }], tmp, true);
    assert.equal(again.removed, 1);
    assert.equal(fs.existsSync(inside), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a remote asset that fails to delete does not fail the row delete', async () => {
  const store = { delete: async () => { throw new Error('Cloudinary is down'); } };
  const out = await removeSourceFiles([{ storage_kind: 'cloudinary', storage_ref: 'r', file_path: 'https://c/x' }], '/u', true, store);
  assert.equal(out.removed, 0);
  assert.equal(out.failed, 1, 'reported, because the queue row is gone and the bytes are still being billed');
});

test('the AI key can come from the environment, and an env key is the one that gets used', () => {
  // A hosted install has no Settings screen until it has a database row, so an operator
  // needs a way to bring a key with the deploy. Env wins because nobody sets GROQ_API_KEY
  // by accident - it is a deliberate act by whoever owns the container.
  assert.equal(resolveApiKey({ GROQ_API_KEY: 'gq_env' }, ''), 'gq_env');
  assert.equal(resolveApiKey({ GROQ_API_KEY: 'gq_env' }, 'gq_db'), 'gq_env');
  assert.equal(resolveApiKey({}, 'gq_db'), 'gq_db');
  assert.equal(resolveApiKey({ GROQ_API_KEY: '  ' }, 'gq_db'), 'gq_db', 'whitespace is not a key');
  assert.equal(resolveApiKey({ GROQ_API_KEY: '  ' }, ''), '', 'and neither is a blank stored value');
});

test('a stored asset is never measured against the local disk by the health check', () => {
  // path.dirname('https://cdn/x.mp4') is a hostname, the listing fails, and every hosted
  // row comes back as "N video files missing" on a page with nothing wrong with it.
  const { resolveFileExistence } = require('../queueHealth.cjs');
  const found = resolveFileExistence([
    { file_path: 'https://res.cloudinary.com/x/reel.mp4' },
    { file_path: 'D:\\videos\\gone.mp4' },
  ], { readdirSync: () => { throw new Error('no such directory'); }, existsSync: () => false });
  assert.equal(found.has('https://res.cloudinary.com/x/reel.mp4'), true);
  assert.equal(found.has('D:\\videos\\gone.mp4'), false, 'a desktop row still reports the missing file it always reported');
});

test('a hosted run refuses the folder features instead of failing them every five minutes', () => {
  const s = read('server.cjs');
  // Folder sync reads a directory on this machine and renames the files in it. There is no
  // such directory hosted, and the background sync would retry the failure forever.
  assert.match(s, /hosted run has no folder to watch[\s\S]{0,400}readdirSync/, 'the refusal names the reason: the import reads and renames a local directory');
  assert.match(s, /FOLDER_IMPORT_UNAVAILABLE|folderImportUnavailable|hosted folder import/i,
    'a single answer the UI can show, not a stack trace from readdirSync');
});

test('/uploads/:id hands a browser to the asset instead of sending a file that is not there', () => {
  const s = read('server.cjs');
  const route = s.slice(s.indexOf("app.get('/uploads/:id'"), s.indexOf("// ---------- License", s.indexOf("app.get('/uploads/:id'")));
  assert.match(route, /redirect\(/, 'a remote row must send the browser to the URL, or the preview is blank');
  assert.match(route, /storage_kind/, 'and the decision comes from the column, not from parsing the path');
  assert.match(route, /res\.sendFile/, 'the desktop path is untouched');
});

test('a hosted start without cloud storage falls back to local before the socket is bound', () => {
  const s = read('server.cjs');
  const decide = s.search(/storageFor\(/);
  const listen = s.indexOf('app.listen(PORT, HOST');
  assert.ok(decide > 0, 'the storage decision is made at boot');
  assert.ok(listen > 0);
  // The local fallback is what a hosted run with no Cloudinary credits gets now. The exit
  // codes that remain are the public-bind guard and the port-in-use guard - a missing
  // storage bucket no longer stops the app from starting.
  assert.ok(decide < listen, 'storage is resolved before the socket is bound, so a fallback is in place before a request can arrive');
  assert.doesNotMatch(s, /STORAGE_PROBLEM[^;]{0,120}CLOUDINARY/i, 'no cloud-credential refusal remains on the boot path');
});
