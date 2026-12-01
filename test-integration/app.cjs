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
//   6. every other fb_poster* database is fingerprinted by start() - per-table row
//      counts, the max migration version and the column lists of the two tables this
//      plan changes - and compared again by verifyNoRealDamage(), which every test file
//      calls in its teardown through runTeardown(). Counts alone could not see DDL: the
//      owner's fb_poster has had columns added by an app restart, and no row count would
//      have flagged a test doing the same thing;
//   7. `npm run test:integration` runs the files one at a time (--test-concurrency=1).
//      Every file owns the same scratch database name and the same port, so two files
//      booting in parallel would drop each other's database mid-run - which is worse
//      than a failure, because the surviving file is then writing into a database the
//      other one recreated;
//   8. the temp dir that holds the cleartext PG_PASSWORD is removed by cleanup() - by
//      the harness itself on every start() failure path, and by each test file's
//      teardown - so a red run never leaves the owner's database password in %TEMP%.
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

// A fingerprint of every fb_poster database that is NOT the scratch one. Not the
// contents: the point is to notice if the suite wrote anywhere it should not. Row
// counts catch a stray write, and the schema facts (max migration version, the column
// lists of the two tables this plan changes) catch stray DDL, which no count can see.
// Read-only - it never connects to the scratch database and never writes.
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
      try {
        out[`${db}.schema_version_max`] = (await cl.query('select coalesce(max(version), -1)::int v from schema_version')).rows[0].v;
      } catch { out[`${db}.schema_version_max`] = 'n/a'; }
      for (const t of ['queue', 'page_settings']) {
        try {
          const r = await cl.query(
            `select string_agg(column_name, ',' order by column_name) cols
               from information_schema.columns
              where table_schema='public' and table_name=$1`, [t]);
          out[`${db}.${t}_columns`] = r.rows[0].cols || 'n/a';
        } catch { out[`${db}.${t}_columns`] = 'n/a'; }
      }
    } catch { out[`${db}.database`] = 'unreachable'; }
    if (cl) await cl.end().catch(() => {});
  }
  await c.end();
  return out;
}

// The fingerprint start() took, held in the harness rather than in one test file, so the
// comparison covers every file in the suite: adding a test file is enough, it does not
// have to remember to take its own baseline. verifyNoRealDamage() throws when no
// baseline exists, so a teardown cannot pass quietly because start() never ran.
let capturedFingerprint = null;

// Compare the real databases against the fingerprint start() captured. Called from
// every integration test file's teardown; it throws with exactly what moved.
async function verifyNoRealDamage() {
  if (!capturedFingerprint) {
    throw new Error('integration suite: verifyNoRealDamage() has no baseline - start() never captured the fingerprint');
  }
  const after = await fingerprint();
  const keys = [...new Set([...Object.keys(capturedFingerprint), ...Object.keys(after)])];
  const shown = (bag, k) => String(bag[k] === undefined ? 'absent' : bag[k]);
  const touched = keys.filter(k => shown(capturedFingerprint, k) !== shown(after, k));
  if (touched.length) {
    throw new Error(`the suite changed a real database: ${touched.map(k => `${k} ${shown(capturedFingerprint, k)}->${shown(after, k)}`).join(', ')}`);
  }
  return after;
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
// rather than being re-typed in each file's `after`. The name is the hard-coded one and
// this function takes no arguments, so a test file can never point the teardown at the
// owner's real data.
// An absent scratch database is only tolerated before this process created one, because
// that is start() clearing the way and a first run genuinely has nothing to drop.
// Afterwards its absence means something outside the harness dropped the database the
// suite was writing into, and the suite must say so instead of reporting a clean
// teardown for a run it no longer owned.
let scratchCreated = false;

async function dropScratch() {
  const c = admin();
  await c.connect();
  await c.query('select pg_terminate_backend(pid) from pg_stat_activity where datname=$1', [SCRATCH_DB]);
  const present = (await c.query('select 1 from pg_database where datname=$1', [SCRATCH_DB])).rows.length > 0;
  if (!present) {
    await c.end();
    if (scratchCreated) {
      // Reported once, so a later start() in this process is not permanently poisoned:
      // creating the database is what re-arms the expectation.
      scratchCreated = false;
      throw new Error(`integration suite: ${SCRATCH_DB} is gone but this process created it - something outside the harness dropped the scratch database mid-run`);
    }
    return;
  }
  await c.query(`drop database ${SCRATCH_DB}`);
  await c.end();
  scratchCreated = false;
}

// Remove the scratch temp dir. It holds a .env with the REAL database password, plus
// this run's uploads/backups/logs, and on a start() failure the caller never receives
// `app`, so no test teardown can reach it - the harness has to clean up after itself.
// Accepts the app object or the bare path, and refuses to remove anything the harness
// did not create under the OS temp dir.
function cleanup(appOrTmp) {
  const tmp = typeof appOrTmp === 'string' ? appOrTmp : (appOrTmp && appOrTmp.tmp);
  if (!tmp) return;
  const resolved = path.resolve(tmp);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('fbinteg-')) {
    throw new Error(`integration suite: refusing to remove ${resolved} - not a scratch temp dir`);
  }
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { fs.rmSync(resolved, { recursive: true, force: true }); return; }
    catch (e) { last = e; sleepSync(200); }  // the server we just killed may still hold logs/app.log
  }
  throw new Error(`integration suite: the scratch temp dir holding the database password could not be removed (${resolved}): ${last.message}`);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const until = Date.now() + 6000;
  while (Date.now() < until && child.exitCode === null) await new Promise(r => setTimeout(r, 100));
  if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

// The teardown order every integration file uses, kept in one place with one rule:
// a teardown failure may never REPLACE the damage diagnosis. `verifyNoRealDamage()`
// throwing means the suite wrote to the owner's real data - the single thing this
// harness exists to catch - while a scratch drop or temp-dir removal that throws
// afterwards is a leak: louder, far less important. So the damage error is always the
// error that is raised, with any teardown failures appended behind its message instead
// of standing in front of it. With no damage, a teardown failure still goes red,
// because the run did leave the cleartext database password in %TEMP% or a scratch
// database behind, and reporting that as a clean run would be a false green.
// Steps are injectable so this ordering is testable without a database
// (test-integration/teardown.test.cjs).
async function runTeardown(app, steps = {}) {
  const verify = steps.verify || verifyNoRealDamage;
  const drop = steps.drop || dropScratch;
  const clean = steps.clean || cleanup;

  let damageError = null;
  try {
    await verify();
  } catch (err) {
    damageError = err;
  }

  const teardownErrors = [];
  try { await drop(); } catch (err) { teardownErrors.push(err); }
  // awaited, not called: `cleanup` is synchronous today, and a step that rejects must
  // still be recorded here rather than escaping as an unhandled rejection.
  try { await clean(app); } catch (err) { teardownErrors.push(err); }

  const describe = (errs) => errs.map(e => (e && e.message) || String(e)).join(' | ');
  if (damageError) {
    if (teardownErrors.length) {
      damageError.message = `${damageError.message}\n(and the teardown itself failed too, which is a leak rather than damage: ${describe(teardownErrors)})`;
    }
    throw damageError;
  }
  if (teardownErrors.length) {
    const [first, ...rest] = teardownErrors;
    if (rest.length) first.message = `${first.message} (and: ${describe(rest)})`;
    throw first;
  }
}

async function start() {
  if (!PG.password) throw new Error('integration suite: no database password could be resolved');
  if (PORT === 8081) throw new Error('integration suite must not use the app default port 8081');
  if (await portFree(PORT) === false) throw new Error(`integration suite: port ${PORT} is already in use`);

  // The damage baseline, taken before this process writes a byte and held in the
  // harness: every test file's teardown is compared against it, not just the one file
  // that remembered to capture it.
  capturedFingerprint = await fingerprint();

  // From here on everything this function creates holds the real database password in a
  // .env, and every failure below throws before the caller ever receives `app` - so no
  // test teardown could reach the directory. The harness owns the leak, so the harness
  // wraps the whole body and cleans up in its own catch.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbinteg-'));
  // The update check reads two folders (staged package, launcher state). Both live
  // inside this scratch dir, which cleanup() already removes, so a test can stage a
  // package without touching the one the owner put there for prod.
  const updatesDir = path.join(tmp, 'updates');
  const updateStateDir = path.join(tmp, 'update-state');
  fs.mkdirSync(updatesDir, { recursive: true });
  fs.mkdirSync(updateStateDir, { recursive: true });
  let child = null;
  try {
    // Prove this process is on the scratch database before anything is written. The
    // pool cannot connect until the database exists, so this runs right after creating
    // it - and a wrong binding stops the whole suite here rather than corrupting data.
    // start() clears the way with the teardown's own terminate-and-drop, so this file
    // emits that destructive statement in exactly one place.
    await dropScratch();
    const adm = admin();
    await adm.connect();
    await adm.query(`create database ${SCRATCH_DB}`);
    await adm.end();
    scratchCreated = true;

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

    const childEnv = {
      ...process.env,
      DOTENV_CONFIG_PATH: envFile,
      PG_DATABASE: SCRATCH_DB,
      PORT: String(PORT),
      // Same reasoning as UPDATE_FEED_URL above: the update check now also looks at the
      // local package folder, and on the owner's machine that folder can legitimately
      // contain a real update.zip staged for prod. A test must not see it - and must
      // never write its update request into the app root, where the live launcher
      // watches for one and would act on it.
      FBPOSTER_UPDATES_DIR: updatesDir,
      FBPOSTER_UPDATE_STATE_DIR: updateStateDir,
    };
    child = spawn(process.execPath, ['server.cjs'], { cwd: REPO, env: childEnv });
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
    if (!up) throw new Error('integration suite: server did not become healthy in 45s\n' + tail.join('').slice(-3000));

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
    if (who !== SCRATCH_DB) throw new Error(`integration suite: the app is on ${who}, not ${SCRATCH_DB}`);
    if (migrations < 1) throw new Error('integration suite: the scratch database was never migrated');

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

    return { base, api, child, tmp, envFile, port: PORT, adminKey: ADMIN_KEY, childEnv, updatesDir, updateStateDir, beforeFingerprint: capturedFingerprint, tail: () => tail.join(''), stop: () => stop(child), db: dbClient };
  } catch (err) {
    // stop() first: on Windows a log file the server still holds would make the removal
    // below fail, and this is the path that keeps the cleartext password off the disk.
    await stop(child);
    try { cleanup(tmp); } catch (cleanErr) { err.message += ` (and the scratch temp dir holding the database password was left behind: ${cleanErr.message})`; }
    throw err;
  }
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

module.exports = { start, fingerprint, verifyNoRealDamage, spawnSecondInstance, stop, dropScratch, cleanup, runTeardown, SCRATCH_DB, PORT, TABLES };
