// Boots the REAL server, over HTTP, against a throwaway database, so route
// behaviour can be checked end to end. This is `npm run test:integration`;
// `npm test` stays DB-free and never loads this file.
//
// Guard rails, in the order they are checked, because this suite runs on the same
// PostgreSQL cluster as the owner's real data:
//   1. the scratch database name is hard-coded and allow-listed;
//   2. PG_DATABASE is set to it BEFORE localdb is loaded - this app has lost the
//      owner's dev data to exactly that require-order trap, so the suite reads its
//      credentials from localdb (one source of truth) and then refuses to continue
//      unless current_database() says the scratch name;
//   3. the port is not the app's 8081 and must be free;
//   4. FBPOSTER_AUTOMATION=0, so nothing can schedule a post, refresh a token,
//      auto-import, prune data or spawn the power watcher;
//   5. UPDATE_FEED_URL points at a closed localhost port, so an update check can only
//      fail fast - the suite never reaches the internet;
//   6. every other fb_poster* database is row-count fingerprinted before the first
//      request and compared again at the end;
//   7. `npm run test:integration` runs the files one at a time (--test-concurrency=1).
//      Every file owns the same scratch database name and the same port, so two files
//      booting in parallel would drop each other's database mid-run - which is worse
//      than a failure, because the surviving file is then writing into a database the
//      other one recreated.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const net = require('net');
const { Client } = require('pg');

const REPO = path.join(__dirname, '..');
const SCRATCH_DB = 'fb_poster_itest';
const PORT = Number(process.env.ITEST_PORT || 8097);
const PGBIN = 'D:\\01-Coding-Projects\\outreachpro-data\\postgresql\\pgsql\\bin';
const ADMIN_KEY = 'itest-admin-key';
const TABLES = ['accounts', 'queue', 'settings', 'page_settings', 'posted_log', 'deleted_log', 'fb_profile'];

if (SCRATCH_DB !== 'fb_poster_itest') throw new Error('integration suite: the scratch database name must never change');

// Set before localdb snapshots the environment, and asserted below, never guessed.
process.env.PG_DATABASE = SCRATCH_DB;
const { pool } = require(path.join(REPO, 'localdb.cjs'));
const OPT = pool.options || {};
const PG = {
  host: OPT.host || process.env.PG_HOST || '127.0.0.1',
  port: Number(OPT.port || process.env.PG_PORT || 5433),
  user: OPT.user || process.env.PG_USER,
  password: OPT.password,
  database: SCRATCH_DB,
};

function admin() {
  return new Client({ ...PG, database: 'postgres' });
}

// A row-count fingerprint of every fb_poster database that is NOT the scratch one.
// Not the contents: the point is to notice if the suite wrote anywhere it should not.
async function fingerprint() {
  const c = admin();
  await c.connect();
  const dbs = (await c.query(
    `select datname from pg_database where datname like 'fb_poster%' and datname <> $1 order by 1`, [SCRATCH_DB]))
    .rows.map(r => r.datname);
  const out = {};
  for (const db of dbs) {
    let cl;
    try {
      cl = new Client({ ...PG, database: db });
      await cl.connect();
      for (const t of TABLES) {
        try { out[`${db}.${t}`] = (await cl.query(`select count(*)::int n from ${t}`)).rows[0].n; } catch { out[`${db}.${t}`] = 'n/a'; }
      }
    } catch { out[`${db}.database`] = 'unreachable'; }
    if (cl) await cl.end().catch(() => {});
  }
  await c.end();
  return out;
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

// Tear the scratch database down: kick out whatever is still connected, then drop it.
// Every integration test file owns a server and a scratch database, so this lives here
// rather than being re-typed in each file's `after`. The name is the hard-coded one, so
// a test file can never point the teardown at the owner's real data.
async function dropScratch() {
  const c = admin();
  await c.connect();
  await c.query('select pg_terminate_backend(pid) from pg_stat_activity where datname=$1', [SCRATCH_DB]);
  await c.query(`drop database if exists ${SCRATCH_DB}`);
  await c.end();
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const until = Date.now() + 6000;
  while (Date.now() < until && child.exitCode === null) await new Promise(r => setTimeout(r, 100));
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

async function start() {
  if (!PG.password) throw new Error('integration suite: no database password could be resolved');
  if (PORT === 8081) throw new Error('integration suite must not use the app default port 8081');
  if (await portFree(PORT) === false) throw new Error(`integration suite: port ${PORT} is already in use`);

  // Prove this process is on the scratch database before anything is written. The
  // pool cannot connect until the database exists, so this runs right after creating
  // it - and a wrong binding stops the whole suite here rather than corrupting data.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbinteg-'));
  const adm = admin();
  await adm.connect();
  await adm.query('select pg_terminate_backend(pid) from pg_stat_activity where datname=$1', [SCRATCH_DB]);
  if ((await adm.query('select 1 from pg_database where datname=$1', [SCRATCH_DB])).rows.length) {
    await adm.query(`drop database ${SCRATCH_DB}`);
  }
  await adm.query(`create database ${SCRATCH_DB}`);
  await adm.end();

  const probe = await pool.query('select current_database() as db');
  const mine = probe.rows[0].db;
  await pool.end();
  if (mine !== SCRATCH_DB) throw new Error(`integration suite: refusing to run, localdb bound ${mine} instead of ${SCRATCH_DB}`);

  // server.cjs loads its env file with override:true, so the file - not the spawned
  // environment - is what actually wins. It lives in the OS temp dir and is removed
  // with it; the repo .env is never touched.
  const envFile = path.join(tmp, '.env');
  const lines = [
    `PG_HOST=${PG.host}`, `PG_PORT=${PG.port}`, `PG_USER=${PG.user}`, `PG_PASSWORD=${PG.password}`,
    `PG_DATABASE=${SCRATCH_DB}`, `PORT=${PORT}`, 'HOST=127.0.0.1', 'FBPOSTER_AUTOMATION=0',
    `ADMIN_API_KEY=${ADMIN_KEY}`, 'UPDATE_FEED_URL=https://127.0.0.1:9/latest.json',
    `FBPOSTER_DATA_DIR=${tmp}`, `LOG_DIR=${path.join(tmp, 'logs')}`, `UPLOAD_DIR=${path.join(tmp, 'uploads')}`,
    `BACKUP_DIR=${path.join(tmp, 'backups')}`, `HASH_CACHE_FILE=${path.join(tmp, 'hash-cache.json')}`,
    `PG_DUMP=${process.env.PG_DUMP || path.join(PGBIN, 'pg_dump.exe')}`,
    `PG_PSQL=${process.env.PG_PSQL || path.join(PGBIN, 'psql.exe')}`, '',
  ];
  fs.writeFileSync(envFile, lines.join('\r\n'), 'utf8');

  const childEnv = { ...process.env, DOTENV_CONFIG_PATH: envFile, PG_DATABASE: SCRATCH_DB, PORT: String(PORT) };
  const child = spawn(process.execPath, ['server.cjs'], { cwd: REPO, env: childEnv });
  const tail = [];
  child.stdout.on('data', d => tail.push(String(d)));
  child.stderr.on('data', d => tail.push(String(d)));
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const base = `http://127.0.0.1:${PORT}`;
  const deadline = Date.now() + 45000;
  let up = false;
  while (Date.now() < deadline && !up) {
    if (exited) throw new Error(`integration suite: server exited during boot (${JSON.stringify(exited)})\n${tail.join('').slice(-3000)}`);
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) up = true;
    } catch { /* not listening yet */ }
    if (!up) await new Promise(r => setTimeout(r, 250));
  }
  if (!up) { await stop(child); throw new Error('integration suite: server did not become healthy in 45s\n' + tail.join('').slice(-3000)); }

  async function dbClient() {
    const c = new Client(PG);
    await c.connect();
    return c;
  }

  // The app must have migrated the scratch schema itself, on the scratch database.
  const boot = await dbClient();
  const who = (await boot.query('select current_database() as db')).rows[0].db;
  const migrations = (await boot.query('select count(*)::int n from schema_version')).rows[0].n;
  await boot.end();
  if (who !== SCRATCH_DB) { await stop(child); throw new Error(`integration suite: the app is on ${who}, not ${SCRATCH_DB}`); }
  if (migrations < 1) { await stop(child); throw new Error('integration suite: the scratch database was never migrated'); }

  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  };

  return { base, api, child, tmp, envFile, port: PORT, adminKey: ADMIN_KEY, childEnv, tail: () => tail.join(''), stop: () => stop(child), db: dbClient };
}

// A second instance against the same database must refuse to run: the duplicate
// shields that stop a reel posting twice are all in-process.
async function spawnSecondInstance(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['server.cjs'], { cwd: REPO, env });
    const out = [];
    child.stdout.on('data', d => out.push(String(d)));
    child.stderr.on('data', d => out.push(String(d)));
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: null, text: out.join(''), timedOut: true }); }, 25000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, text: out.join('') }); });
  });
}

module.exports = { start, fingerprint, spawnSecondInstance, stop, dropScratch, SCRATCH_DB, PORT, TABLES, PG };
