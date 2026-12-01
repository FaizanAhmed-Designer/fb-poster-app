const { Pool, Client } = require('pg');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { isHosted } = require('./config/mode.cjs');

// Load the env file BEFORE snapshotting PG below. This module reads process.env once,
// at require time, so any script that requires localdb.cjs before server.cjs (which is
// what normally loads dotenv) silently gets the DEFAULT database instead of the one its
// own DOTENV_CONFIG_PATH names - which is how a "scratch" harness once wiped a real dev
// database. override:false keeps an explicitly set process.env in charge.
try {
  // quiet: dotenv 17 prints an advisory line to stdout on every load. This module is
  // required by tools and harnesses that parse stdout, and an installed app's log has
  // no business carrying a vendor's rotating tagline.
  require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH, override: false, quiet: true });
} catch { /* dotenv is a runtime dependency; if it is missing the env vars must be set */ }

// A hosted PostgreSQL (Kooyeb, Neon, Supabase, Railway) hands the app one
// DATABASE_URL rather than five separate PG_* variables. Parse it when present,
// but let explicit PG_* still win, because the local installer writes those and a
// half-set URL must never silently redirect a desktop install at someone else's
// database.
function pgConfigFromEnv() {
  const url = String(process.env.DATABASE_URL || '').trim();
  const fromUrl = url ? parseDatabaseUrl(url) : null;
  const base = {
    host: '127.0.0.1',
    port: 5433,
    user: 'outreachpro',
    password: 'outreachpro',
    database: 'fb_poster',
  };
  const picked = (key) => process.env[`PG_${key.toUpperCase()}`]
    || (fromUrl && fromUrl[key])
    || base[key];
  // A URL that omits the port means the Postgres standard 5432 - Neon's pooled
  // endpoints, for one, ship no port in the string. Falling back to the desktop's
  // base port (5433) here would send a hosted run's first boot into a ten-second
  // timeout on every connection, so the desktop default applies only when there is
  // no URL at all. An explicit PG_PORT still wins over both.
  const port = process.env.PG_PORT || (fromUrl ? (fromUrl.port ?? 5432) : base.port);
  const cfg = {
    host: picked('host'),
    port: Number(port),
    user: picked('user'),
    password: picked('password'),
    database: picked('database'),
  };
  // Only present when a TLS decision was actually made. The installed desktop app never
  // sees this key, so pg keeps its own default against the portable cluster - this change
  // must not be a behaviour change for local mode.
  const ssl = sslFromUrl(url);
  if (ssl) cfg.ssl = ssl;
  return cfg;
}

// libpq's meanings, so a string copied out of Neon or Supabase does here what it does at
// psql. The reason this is not just "on/off": the database password rides in the first
// packet, so a hosted connection that quietly skipped TLS would ship it across the
// internet in plaintext - and a hosted database is exactly where the Facebook page tokens
// for every page this app posts to now live.
function sslFromUrl(url) {
  const m = /[?&]sslmode=([^&#]*)/i.exec(String(url || ''));
  const mode = m ? decodeURIComponent(m[1]).toLowerCase() : '';
  // The operator's escape hatch wins over the URL, because a proxy or an old pooler can
  // fail verification and the way through must not require editing code at midnight.
  if (String(process.env.DATABASE_SSL_NO_VERIFY || '').trim() === '1') return { rejectUnauthorized: false };
  if (mode === 'disable') return undefined;
  // 'prefer' in libpq falls back to plaintext, which node-postgres cannot do with one
  // option; encrypting without verifying is the nearer and safer reading of it.
  if (mode === 'require' || mode === 'prefer' || mode === 'no-verify') return { rejectUnauthorized: false };
  if (mode === 'verify-ca' || mode === 'verify-full') return { rejectUnauthorized: true };
  if (mode) return { rejectUnauthorized: true };
  // No sslmode at all: a hosted run verifies by default (both Neon and Supabase serve a
  // CA-signed certificate, so this works), and a local run gets nothing.
  return isHosted() ? { rejectUnauthorized: true } : undefined;
}

// postgres://user:pass@host:port/db?sslmode=require  (and postgresql://)
function parseDatabaseUrl(url) {
  const m = /^postgres(?:ql)?:\/\/([^@/]*@)?.+$/i.exec(url);
  if (!m) throw new Error('DATABASE_URL is not a postgres:// connection string');
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('DATABASE_URL could not be parsed'); }
  const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  return {
    host: decode(parsed.hostname) || undefined,
    port: parsed.port ? Number(parsed.port) : undefined,
    user: parsed.username ? decode(parsed.username) : undefined,
    password: parsed.password ? decode(parsed.password) : undefined,
    database: decode(parsed.pathname.replace(/^\//, '')) || undefined,
  };
}

const PG = pgConfigFromEnv();

// Timeouts are the difference between a slow query and a wedged app: without them one
// statement that waits on a lock pins its pool slot forever, and after ten of those the
// UI is dead while the process still reports itself alive. 60 s is generous for this
// schema and still short enough that a supervisor restart fixes the problem.
const DB_POOL_MAX = Math.max(1, Number(process.env.DB_POOL_MAX || 10) || 10);
const DB_STATEMENT_TIMEOUT_MS = Math.max(1000, Number(process.env.DB_STATEMENT_TIMEOUT_MS || 60_000) || 60_000);
const pool = new Pool({
  ...PG,
  max: DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  application_name: 'fb-poster',
  query_timeout: DB_STATEMENT_TIMEOUT_MS,
  statement_timeout: DB_STATEMENT_TIMEOUT_MS,
});
pool.on('error', (err) => {
  console.error('[DB] pool error', err.message);
});
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
const PG_DUMP = process.env.PG_DUMP || 'pg_dump';
const PG_PSQL = process.env.PG_PSQL || 'psql';

// One description of which database a backup or restore talks to. The admin routes used
// to rebuild this from PG_* defaults and silently ignored DATABASE_URL, which on a hosted
// install means dumping the wrong (or a nonexistent) database. These helpers are the only
// place that decision is made.
function pgDumpArgs(outFile) {
  return ['-h', PG.host, '-p', String(PG.port), '-U', PG.user, '-d', PG.database, '-F', 'p', '-f', outFile];
}
function psqlArgs(file) {
  return ['-h', PG.host, '-p', String(PG.port), '-U', PG.user, '-d', PG.database, '-f', file];
}
function pgDumpEnv() {
  return { ...process.env, PGPASSWORD: PG.password };
}

function ensureBackupDir() {
  try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch {}
}

function lastBackupAge() {
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.sql'));
    if (!files.length) return Infinity;
    const newest = files.map(f => fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs).sort((a, b) => b - a)[0];
    return Date.now() - newest;
  } catch { return Infinity; }
}

async function autoBackup() {
  ensureBackupDir();
  const age = lastBackupAge();
  if (age < 24 * 60 * 60 * 1000) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(BACKUP_DIR, `fb_poster-${stamp}.sql`);
  // spawn, not spawnSync: a dump of a large queue table blocks the event loop for
  // seconds, and after boot that means /health stops answering while the app is fine.
  await new Promise((resolve) => {
    let stderr = '';
    const child = spawn(PG_DUMP, pgDumpArgs(outFile), { env: pgDumpEnv(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    child.stderr.on('data', (d) => { if (stderr.length < 2000) stderr += String(d); });
    child.on('error', (e) => { console.warn(`[FB-POSTER] Auto-backup ERROR: ${e && e.message}`); resolve(); });
    child.on('close', (status) => {
      if (status === 0) {
        console.log(`[FB-POSTER] Auto-backup saved: ${path.basename(outFile)}`);
      } else {
        try { fs.unlinkSync(outFile); } catch { /* partial file is just noise */ }
        console.warn(`[FB-POSTER] Auto-backup FAILED (pg_dump exit ${status}): ${stderr.slice(0, 300)}`);
      }
      resolve();
    });
  });
}

async function ensureDatabase() {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(PG.database)) {
    throw new Error(`Unsafe PG_DATABASE name "${PG.database}" (letters, numbers, underscore only)`);
  }
  // The probe carries the same TLS decision as the pool: a hosted URL that requires
  // SSL must not fail the "is the database up" check for the very reason it exists.
  const probe = new Client({ host: PG.host, port: PG.port, user: PG.user, password: PG.password, database: PG.database, ...(PG.ssl ? { ssl: PG.ssl } : {}) });
  try {
    await probe.connect();
    await probe.end();
    return;
  } catch (e) {
    try { await probe.end(); } catch {}
    if (e.code !== '3D000') throw e;
  }
  const admin = new Client({ host: PG.host, port: PG.port, user: PG.user, password: PG.password, database: 'postgres', ...(PG.ssl ? { ssl: PG.ssl } : {}) });
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await admin.connect();
      try {
        await admin.query(`create database "${PG.database}"`);
        console.log(`[FB-POSTER] Created database "${PG.database}" (first-time setup)`);
      } catch (e) {
        if (e.code !== '42P04') throw e;
      }
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      console.warn(`[DB] ensureDatabase attempt ${attempt} failed:`, e.message);
      await new Promise(r => setTimeout(r, 500 * attempt));
    } finally {
      try { await admin.end(); } catch {}
    }
  }
  if (lastErr) throw lastErr;
}

async function getDbVersion(pool) {
  try {
    const { rows } = await pool.query("select coalesce(max(version), 0) as version from schema_version");
    return Number(rows[0]?.version || 0);
  } catch {
    return 0;
  }
}

async function setDbVersion(pool, version) {
  await pool.query(`create table if not exists schema_version (version int not null primary key, applied_at timestamptz not null default now())`);
  await pool.query(`insert into schema_version (version) values ($1) on conflict (version) do update set applied_at = now()`, [version]);
}

const MIGRATIONS = [
  async (p) => {
    await p.query(`create table if not exists queue (
      id            uuid primary key default gen_random_uuid(),
      user_id       text not null,
      file_path     text not null,
      file_name     text not null,
      file_hash     text not null,
      caption       text not null default '',
      scheduled_for timestamptz not null default now(),
      status            text not null default 'queued',
      started_at        timestamptz,
      fb_post_id        text,
      error             text,
      created_at        timestamptz not null default now(),
      posted_at         timestamptz,
      upload_video_id   text,
      upload_offset     bigint not null default 0,
      upload_session_at timestamptz,
      file_size         bigint not null default 0,
      unique (user_id, file_hash)
    )`);
    await p.query(`create index if not exists queue_due_idx on queue (user_id, status, scheduled_for)`);

    await p.query(`create table if not exists settings (
      user_id           text primary key,
      reels_per_day     int not null default 3,
      min_gap_minutes   int not null default 120,
      jitter_min        int not null default 10,
      jitter_max        int not null default 60,
      pattern           jsonb not null default '["12:00","15:00","19:00"]',
      auto_schedule     boolean not null default true,
      updated_at        timestamptz not null default now()
    )`);

    await p.query(`create table if not exists fb_profile (
      user_id           text primary key,
      fb_user_token     text,
      fb_page_token     text,
      fb_page_id        text,
      fb_page_name      text,
      fb_pages          jsonb,
      token_expires_at  timestamptz
    )`);
  },
  async (p) => {
    await p.query(`alter table queue add column if not exists started_at timestamptz`);
    await p.query(`alter table queue drop column if exists retry_count`);
    await p.query(`alter table settings drop column if exists max_gap_minutes`);
    await p.query(`alter table queue add column if not exists upload_video_id text`);
    await p.query(`alter table queue add column if not exists upload_offset bigint not null default 0`);
    await p.query(`alter table queue add column if not exists upload_session_at timestamptz`);
    await p.query(`alter table queue add column if not exists file_size bigint not null default 0`);
    await p.query(`alter table queue add column if not exists meta_context text not null default ''`);
    await p.query(`alter table queue add column if not exists source_folder text`);
    await p.query(`alter table queue add column if not exists page_id text`);
    await p.query(`update queue set page_id = '' where page_id is null`);
    await p.query(`alter table queue alter column page_id set default ''`);
    await p.query(`alter table queue alter column page_id set not null`);
    await p.query(`update queue q set page_id = p.fb_page_id from fb_profile p where p.user_id = q.user_id and q.page_id = '' and p.fb_page_id is not null`);
    await p.query(`alter table queue drop constraint if exists queue_user_id_file_hash_key`);
    await p.query(`create unique index if not exists queue_page_hash_idx on queue (user_id, page_id, file_hash)`);
    await p.query(`alter table settings add column if not exists ai_enabled boolean not null default false`);
    // Fresh installs only. This default used to read 'llama-3.3-70b-versatile', which the
    // owner's Groq account does not offer, so every caption was written by a silent fallback.
    // Changing the text here does NOT reach a database that already has the column - that is
    // what v11 below is for.
    await p.query(`alter table settings add column if not exists ai_model text not null default 'openai/gpt-oss-120b'`);
    await p.query(`alter table settings add column if not exists ai_api_key text not null default ''`);
    await p.query(`alter table settings add column if not exists delete_after_post boolean not null default true`);
    await p.query(`alter table settings add column if not exists weekly_enabled boolean not null default false`);
    await p.query(`alter table settings add column if not exists weekly_pattern jsonb`);
    await p.query(`alter table queue alter column scheduled_for drop not null`);
    await p.query(`alter table queue alter column scheduled_for drop default`);
    await p.query(`alter table fb_profile add column if not exists fb_user_tokens jsonb not null default '[]'`);
  },
  async (p) => {
    await p.query(`create table if not exists accounts (
      id uuid primary key default gen_random_uuid(),
      user_id text not null,
      name text not null,
      fb_user_token text,
      fb_pages jsonb not null default '[]',
      token_expires_at timestamptz,
      created_at timestamptz not null default now()
    )`);
    await p.query(`create index if not exists accounts_user_idx on accounts (user_id)`);

    await p.query(`create table if not exists page_settings (
      user_id text not null,
      page_id text not null,
      reels_per_day int not null default 3,
      min_gap_minutes int not null default 120,
      jitter_min int not null default 10,
      jitter_max int not null default 60,
      pattern jsonb not null default '["12:00","15:00","19:00"]',
      auto_schedule boolean not null default false,
      ai_enabled boolean not null default false,
      ai_model text not null default 'openai/gpt-oss-120b',
      delete_after_post boolean not null default true,
      weekly_enabled boolean not null default false,
      weekly_pattern jsonb,
      updated_at timestamptz not null default now(),
      primary key (user_id, page_id)
    )`);

    await p.query(`create table if not exists posted_log (
      user_id text not null,
      page_id text not null,
      file_hash text not null,
      file_name text not null default '',
      posted_at timestamptz not null default now(),
      primary key (user_id, page_id, file_hash)
    )`);
    await p.query(`create index if not exists posted_log_page_idx on posted_log (user_id, page_id)`);

    await p.query(`create table if not exists deleted_log (
      user_id text not null,
      page_id text not null,
      file_hash text not null,
      file_name text not null default '',
      deleted_at timestamptz not null default now(),
      primary key (user_id, page_id, file_hash)
    )`);
    await p.query(`create index if not exists deleted_log_page_idx on deleted_log (user_id, page_id)`);
  },
  async (p) => {
    await p.query(`alter table queue add column if not exists account_id uuid`);
    await p.query(`alter table page_settings add column if not exists sync_folder text`);
    await p.query(`alter table page_settings add column if not exists timezone text not null default 'Europe/London'`);
    await p.query(`alter table page_settings add column if not exists ai_prompt text not null default ''`);
  },
  async (p) => {
    await p.query(`create table if not exists notification_settings (
      user_id text primary key,
      discord_webhook text not null default '',
      slack_webhook text not null default '',
      telegram_bot_token text not null default '',
      telegram_chat_id text not null default '',
      email_address text not null default '',
      notify_on_success boolean not null default true,
      notify_on_failure boolean not null default true,
      notify_on_rate_limit boolean not null default true,
      notify_on_summary boolean not null default false,
      updated_at timestamptz not null default now()
    )`);

    await p.query(`create table if not exists webhook_log (
      id uuid primary key default gen_random_uuid(),
      user_id text not null,
      channel text not null,
      status text not null default 'sent',
      payload jsonb not null default '{}',
      response text,
      sent_at timestamptz not null default now()
    )`);
    await p.query(`create index if not exists webhook_log_user_idx on webhook_log (user_id, sent_at)`);
  },
  async (p) => {
    await p.query(`create table if not exists app_config (
      user_id text primary key,
      ai_api_key text not null default '',
      updated_at timestamptz not null default now()
    )`);
  },
  async (p) => {
    await p.query(`create table if not exists monitor_events (
      id uuid primary key default gen_random_uuid(),
      kind text not null,
      severity text not null default 'info',
      title text not null,
      message text not null default '',
      detail jsonb not null default '{}'::jsonb,
      occurred_at timestamptz not null default now()
    )`);
    await p.query(`create index if not exists monitor_events_occurred_idx on monitor_events (occurred_at desc)`);
    await p.query(`create index if not exists monitor_events_kind_idx on monitor_events (kind, occurred_at desc)`);
  },
  async (p) => {
    // Canonical Facebook URL for a posted video. Reconstructed as {page_id}_{post_id}.
    await p.query(`alter table queue add column if not exists fb_permalink text`);
    await p.query(`alter table posted_log add column if not exists fb_permalink text`);
  },
  async (p) => {
    // Rolling import window (queue rows per page) + the retry budget the scheduler
    // uses to move a transiently failed video to the end of the schedule.
    await p.query(`alter table page_settings add column if not exists import_batch_size int not null default 25`);
    await p.query(`alter table queue add column if not exists attempts int not null default 0`);
  },
  async (p) => {
    // Captions are generated from decoded frames now, so the row has to carry what
    // the model actually observed alongside what it wrote. `seen` is what makes a
    // fabricated caption detectable; `caption_reason` is what the queue shows in
    // place of a caption; `caption_source` separates a checked AI caption from a
    // line the owner typed, which is always trusted.
    await p.query(`alter table queue add column if not exists seen text not null default ''`);
    await p.query(`alter table queue add column if not exists caption_source text not null default ''`);
    await p.query(`alter table queue add column if not exists caption_grounded boolean not null default false`);
    await p.query(`alter table queue add column if not exists caption_reason text not null default ''`);
    // The model that sees images is a different model from the one that writes text,
    // and it is per page because accounts differ in which models they can reach.
    await p.query(`alter table page_settings add column if not exists ai_vision_model text not null default 'qwen/qwen3.8-27b'`);
  },
  async (p) => {
    // v11 - repair the rows the changed defaults above cannot reach.
    // The old default is not offered by this account, so every row carrying it has
    // been silently falling back. Editing the v2/v3-era default text above only helps fresh
    // installs; existing databases still hold the unusable value, so move them too. v10 is
    // already applied on the owner's database, so this had to be a NEW appended version.
    // Deliberately narrow: only rows that still carry the retired string. A page whose owner
    // picked some other model is left exactly as they left it, and re-running is a no-op.
    await p.query(`update settings set ai_model = 'openai/gpt-oss-120b' where ai_model = 'llama-3.3-70b-versatile'`);
    await p.query(`update page_settings set ai_model = 'openai/gpt-oss-120b' where ai_model = 'llama-3.3-70b-versatile'`);
  },
  async (p) => {
    // v12 - a queued video can live off this machine. `file_path` keeps its meaning for the
    // desktop app and holds the fetch URL for a hosted row, so every reader asks
    // storage_kind before it touches the filesystem rather than guessing from the text.
    // storage_ref is not decoration: without the provider's own id a deleted row leaves its
    // bytes billed forever, which is how hosted storage runs out of space silently.
    await p.query(`alter table queue add column if not exists storage_kind text not null default 'file'`);
    await p.query(`alter table queue add column if not exists storage_ref text not null default ''`);
    // The same clip must not be posted twice just because it was uploaded twice, and the
    // duplicate shield that does this on a desktop reads a hash of local bytes.
    await p.query(`create index if not exists queue_page_hash_idx on queue (user_id, page_id, file_hash)`);
  },
  async (p) => {
    // v13 - the caption and scheduling settings the owner asked for, and the table that makes
    // the provider's own limits visible instead of guessing at them.
    //
    // Additive only, and deliberately not touching `accounts`, `fb_pages` or any token column:
    // 28 connected pages and their access tokens are the thing this database cannot be rebuilt
    // from, so every statement below is `add column if not exists` or `create table if not
    // exists`, each of which is a no-op on a row it should not affect and re-runs clean.
    //
    // `ai_frames` defaults to 1 rather than 3 because the provider bills a flat 2048 tokens per
    // image whoever the picture is: three frames is ~7,400 tokens against an 8,000 token/minute
    // ceiling, which is one caption per minute and a folder import against a 200,000 token/day
    // budget. It is per-page and it is in Settings, so an owner who wants three can have three.
    await p.query(`alter table page_settings add column if not exists ai_frames int not null default 1`);
    // 'vision' | 'custom' | 'off'. The default is what every page does today.
    await p.query(`alter table page_settings add column if not exists ai_caption_mode text not null default 'vision'`);
    // The second, rarer jitter tier: most posts move by a couple of minutes, some by ten to
    // fifteen, so the spread of post times is not itself a pattern.
    await p.query(`alter table page_settings add column if not exists jitter_big_min int not null default 10`);
    await p.query(`alter table page_settings add column if not exists jitter_big_max int not null default 15`);
    // How often the big tier is drawn, out of 100.
    await p.query(`alter table page_settings add column if not exists jitter_big_pct int not null default 15`);
    // A hard per-page daily ceiling. NULL means "whatever reels_per_day says"; the point of the
    // column is that the cap is enforced at post time, not only at planning time, so "Post Now"
    // and "Post All" cannot walk a page past it.
    await p.query(`alter table page_settings add column if not exists daily_page_cap int`);

    // One row per model, holding the last thing the provider said about its own limits. This is
    // what lets Settings answer "why is there no caption" with a number instead of "the AI
    // service did not answer", and it is a NEW table, so the migration cannot disturb a single
    // existing row.
    await p.query(`create table if not exists ai_budget (
      model text primary key,
      kind text not null default 'none',
      http_status int not null default 0,
      message text not null default '',
      limit_tokens int,
      remaining_tokens int,
      daily_limit_tokens int,
      daily_used_tokens int,
      resets_at timestamptz,
      seen_at timestamptz not null default now()
    )`);
  },
  async (p) => {
    // v14 - the AI daily budget figures survive a good answer.
    //
    // The provider only ever states its daily ceiling inside a 429, so a successful caption answer
    // carries no daily numbers. Storing that answer as a complete row replaced the daily columns
    // with nulls and Settings went blank at exactly the moment the owner resumed posting. One new
    // nullable column, on a table this app created for itself: no existing row is touched, no
    // existing column changes meaning, and `accounts`, `fb_pages` and every access token are not
    // named here at all.
    await p.query(`alter table ai_budget add column if not exists daily_seen_at timestamptz`);
  },
  async (p) => {
    // v15 - the kill switch.
    //
    // One row for the whole install, not one per page: "stop posting now" is an emergency
    // lever for a token that is misbehaving, and making the owner visit 28 pages first is
    // the same as not having the lever. The CHECK pins the table to id = 1 so a second
    // row cannot make "is it paused?" ambiguous, and the INSERT keeps getControl() from
    // having to treat a missing row as paused (it would silence a healthy install).
    await p.query(`create table if not exists app_control (
      id int primary key default 1 check (id = 1),
      paused boolean not null default false,
      reason text not null default '',
      updated_at timestamptz not null default now()
    )`);
    await p.query(`insert into app_control (id) values (1) on conflict (id) do nothing`);
  },
];

async function runMigrations(pool) {
  const current = await getDbVersion(pool);
  for (let i = current + 1; i <= MIGRATIONS.length; i++) {
    console.log(`[FB-POSTER] Applying migration v${i}...`);
    await MIGRATIONS[i - 1](pool);
    await setDbVersion(pool, i);
    console.log(`[FB-POSTER] Migration v${i} applied.`);
  }
}

async function init() {
  await ensureDatabase();
  // The backup no longer runs here: it used to hold boot (and therefore the listening
  // socket) behind a synchronous pg_dump. server.cjs starts it after listen instead.
  await runMigrations(pool);
}

// Advisory locks are cluster-wide: two sessions in different databases collide if
// they use the same numbers. Keying the lock on the database name is what lets the
// dev app and an installed app share one Postgres service without either refusing to
// start. FNV-1a over the name, folded into signed int4 so the bind is portable.
function advisoryLockKey(database) {
  let h = 0x811c9dc5;
  for (const ch of String(database || 'fb_poster')) {
    h ^= ch.codePointAt(0) & 0xffff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h | 0) === -2147483648 ? 2147483647 : (h | 0);
}

// Holds a dedicated connection for the process lifetime: the lock is released the
// moment the session goes away, so a crashed or killed app cannot leave the next
// one locked out.
async function acquireInstanceLock(database) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('select pg_try_advisory_lock($1) as got', [advisoryLockKey(database)]);
    if (!rows[0].got) {
      client.release();
      return { acquired: false, client: null, key: advisoryLockKey(database) };
    }
    return { acquired: true, client, key: advisoryLockKey(database) };
  } catch (e) {
    client.release();
    throw e;
  }
}

async function releaseInstanceLock(handle) {
  if (!handle || !handle.client) return;
  try {
    await handle.client.query('select pg_advisory_unlock($1)', [handle.key]);
  } catch { /* the session end releases it anyway */ }
  try { handle.client.release(); } catch { /* already gone */ }
}

module.exports = {
  pool, init, advisoryLockKey, acquireInstanceLock, releaseInstanceLock, parseDatabaseUrl,
  autoBackup, pgDumpArgs, psqlArgs, pgDumpEnv, PG,
};
