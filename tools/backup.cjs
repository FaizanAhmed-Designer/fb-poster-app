// Pre-migration backup. Anything that touches the schema runs this first: a migration
// that goes wrong is recoverable from a file, and unrecoverable from regret.
//
// Two artefacts per run, both timestamped into backups/:
//   fb_poster_YYYYMMDD_HHMM.sql    - pg_dump of the whole database
//   fb_poster_queue_YYYYMMDD_HHMM.json - the queue table as JSON rows
//
// The queue dump is not decoration: the .sql restore needs a fresh empty database and
// psql in front of it, while the JSON is readable by hand and by tools/restore-queue.cjs
// if a recovery ever has to happen on a machine where the cluster will not come up.
// Never deletes anything — pruning backups/ is retention.cjs's job and it knows its own
// keep floor.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pool } = require('../localdb.cjs');
const runtime = require('../config/runtime.cjs');

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function backupDir() {
  const dir = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The PG connection settings live in the same env localdb.cjs reads, so a tool run
// sees the database the app would see. DOTENV_CONFIG_PATH must already be set (the
// desktop .env) or the PG_* defaults must apply — same contract as server.cjs.
function pgConnectArgs(env = process.env) {
  const base = {
    PGHOST: '127.0.0.1',
    PGPORT: '5433',
    PGUSER: 'outreachpro',
    PGPASSWORD: 'outreachpro',
  };
  const out = { ...base };
  if (env.PG_HOST) out.PGHOST = env.PG_HOST;
  if (env.PG_PORT) out.PGPORT = String(env.PG_PORT);
  if (env.PG_USER) out.PGUSER = env.PG_USER;
  if (env.PG_PASSWORD) out.PGPASSWORD = env.PG_PASSWORD;
  if (env.DATABASE_URL) out.PGHOST = out.PGPORT = out.PGUSER = out.PGPASSWORD = '';
  return out;
}

// Returns { ok, sqlFile, jsonFile, error } on failure; throws only on nothing-written.
async function backup({ outDir } = {}) {
  const env = process.env;
  const dir = outDir || backupDir();
  const s = stamp();
  const sqlFile = path.join(dir, `fb_poster_${s}.sql`);
  const jsonFile = path.join(dir, `fb_poster_queue_${s}.json`);

  const dumpBin = runtime.pgBin('pg_dump', env);
  const conn = pgConnectArgs(env);
  const args = [];
  if (env.DATABASE_URL) args.push(env.DATABASE_URL);
  else {
    args.push('-h', conn.PGHOST, '-p', conn.PGPORT, '-U', conn.PGUSER, '-d', runtime.database(env));
  }
  args.push('-F', 'p', '-f', sqlFile);
  const child = spawnSync(dumpBin, args, {
    env: { ...env, ...conn },
    stdio: 'pipe',
    windowsHide: true,
  });
  if (child.status !== 0 || !fs.existsSync(sqlFile) || fs.statSync(sqlFile).size === 0) {
    const detail = String(child.stderr || child.stdout || '').slice(0, 400);
    throw new Error(`pg_dump failed (exit ${child.status}): ${detail}`);
  }

  const db = runtime.database(env);
  const { rows } = await pool.query('select * from queue order by created_at');
  fs.writeFileSync(jsonFile, JSON.stringify({ database: db, taken_at: new Date().toISOString(), rows }, null, 2), 'utf8');

  return { sqlFile, jsonFile, rows: rows.length };
}

module.exports = { backup, stamp };

if (require.main === module) {
  backup()
    .then((r) => {
      console.log(`[BACKUP] OK  ${path.basename(r.sqlFile)}  queue rows: ${r.rows}`);
      console.log(`[BACKUP] OK  ${path.basename(r.jsonFile)}`);
    })
    .catch((e) => {
      console.error('[BACKUP] FAILED:', e.message);
      process.exit(1);
    });
}
