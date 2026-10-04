const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('server.cjs UPLOAD_ROOT honors UPLOAD_DIR with a __dirname fallback', () => {
  const s = read('server.cjs');
  assert.match(s, /UPLOAD_ROOT\s*=\s*process\.env\.UPLOAD_DIR\s*\|\|\s*path\.join\(__dirname,\s*'uploads'\)/,
    'UPLOAD_ROOT must be process.env.UPLOAD_DIR || path.join(__dirname, \'uploads\')');
});

test('server.cjs BACKUP_ROOT honors BACKUP_DIR with a __dirname fallback', () => {
  const s = read('server.cjs');
  assert.match(s, /BACKUP_ROOT\s*=\s*process\.env\.BACKUP_DIR\s*\|\|\s*path\.join\(__dirname,\s*'backups'\)/,
    'BACKUP_ROOT must be process.env.BACKUP_DIR || path.join(__dirname, \'backups\')');
});

test('localdb.cjs BACKUP_DIR honors BACKUP_DIR env with a __dirname fallback', () => {
  const s = read('localdb.cjs');
  assert.match(s, /BACKUP_DIR\s*=\s*process\.env\.BACKUP_DIR\s*\|\|\s*path\.join\(__dirname,\s*'backups'\)/,
    'localdb BACKUP_DIR must read process.env.BACKUP_DIR first');
});

test('logger.cjs LOG_DIR honors LOG_DIR env with a __dirname fallback', () => {
  const s = read('logger.cjs');
  assert.match(s, /LOG_DIR\s*=\s*process\.env\.LOG_DIR\s*\|\|\s*path\.join\(__dirname,\s*'logs'\)/,
    'LOG_DIR must read process.env.LOG_DIR first');
});

test('server.cjs loads the data-dir .env via DOTENV_CONFIG_PATH', () => {
  const s = read('server.cjs');
  assert.match(s, /require\('dotenv'\)\.config\(\{\s*path:\s*process\.env\.DOTENV_CONFIG_PATH[^)]*\}\)/,
    "server.cjs must pass DOTENV_CONFIG_PATH to dotenv.config({path}) — dotenv 17's plain config() ignores the env var");
});

test('queue content uniqueness is per page, so one clip can post to two pages', () => {
  const ldb = fs.readFileSync(path.join(ROOT, 'localdb.cjs'), 'utf8');
  // The original CREATE TABLE still declares global uniqueness, and migration v3
  // replaces it. Pinning both halves, because reading only the create statement
  // wrongly suggests one clip can only ever be queued once.
  assert.match(ldb, /alter table queue drop constraint if exists queue_user_id_file_hash_key/);
  assert.match(ldb, /create unique index if not exists queue_page_hash_idx on queue \(user_id, page_id, file_hash\)/);
  // Every dedup lookup must therefore carry a page_id, or it can match another
  // page's row and silently skip or relink the wrong video.
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
  const hashLookups = serverSrc.split('\n').filter(l => /file_hash = \$\d/.test(l));
  assert.ok(hashLookups.length >= 1, 'expected page-scoped hash lookups to exist');
  for (const l of hashLookups) {
    assert.match(l, /page_id = \$\d/, `hash lookup is missing its page scope: ${l.trim()}`);
  }
});
