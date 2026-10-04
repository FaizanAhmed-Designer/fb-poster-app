// Pure decision core of the owner-only data migration. Kept free of I/O so the
// safety rules can be tested without touching any database.
// The CLI that uses it is tools/migrate-data.cjs.
const path = require('path');

// Parents before children: accounts holds the pages and tokens that page_settings
// and queue reference. History tables are last and opt-in - they are diagnostics,
// not the user's work.
const TABLE_ORDER = [
  'accounts', 'fb_profile', 'settings', 'notification_settings', 'license_auth',
  'app_config', 'page_settings', 'queue', 'posted_log', 'deleted_log',
];
const HISTORY_TABLES = ['monitor_events', 'webhook_log'];

// Primary keys used for conflict handling. Everything here is keyed so a re-run can
// be a no-op instead of a duplicate.
const CONFLICT_KEY = {
  accounts: 'id',
  fb_profile: 'user_id',
  settings: 'user_id',
  notification_settings: 'user_id',
  license_auth: 'user_id',
  app_config: 'user_id',
  page_settings: 'user_id, page_id',
  queue: 'id',
  posted_log: 'user_id, page_id, file_hash',
  deleted_log: 'user_id, page_id, file_hash',
  monitor_events: 'id',
  webhook_log: 'id',
};

const REWRITE_PAIR = /^[^=]+=+[^=].*$/;

function stripBom(text) {
  return String(text || '').replace(/^/, '');
}

// Mirrors what dotenv does with a simple KEY=value file, so the tool reads the
// installed app's .env the same way the app does.
function parseEnvFile(text) {
  const out = {};
  for (const rawLine of stripBom(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && /^(".*"|'.*')$/s.test(value)) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

function identityOf(cfg = {}) {
  const host = String(cfg.PG_HOST || cfg.host || '127.0.0.1').toLowerCase();
  const port = String(cfg.PG_PORT || cfg.port || '5433');
  const database = String(cfg.PG_DATABASE || cfg.database || 'fb_poster');
  return `${host}:${port}/${database}`;
}

function isSameDatabase(a, b) {
  return identityOf(a) === identityOf(b);
}

// The one mistake that must be impossible: pointing the tool at itself and
// half-writing one database while reading it as the other.
function assertDistinctDatabases(source, target) {
  if (isSameDatabase(source, target)) {
    throw new Error(`refusing to migrate: source and target are the same database (${identityOf(source)})`);
  }
  return true;
}

// Copy the columns both sides actually have. A target that has not been started
// since an update is missing new columns; dropping those beats failing the whole
// migration, and the app fills them in with defaults on its own.
function planTables({ sourceColumns = {}, targetColumns = {}, includeHistory = false } = {}) {
  const wanted = TABLE_ORDER.concat(includeHistory ? HISTORY_TABLES : []);
  const plan = [];
  for (const table of wanted) {
    const src = sourceColumns[table];
    const tgt = targetColumns[table];
    if (!src) continue;
    if (!tgt) { plan.push({ table, columns: [], skipped: true, reason: 'table does not exist on the target yet' }); continue; }
    const shared = src.filter(c => tgt.includes(c));
    if (!shared.length) { plan.push({ table, columns: [], skipped: true, reason: 'no columns in common' }); continue; }
    plan.push({ table, columns: shared, skipped: false, conflictKey: CONFLICT_KEY[table] || null });
  }
  return plan;
}

// json/jsonb comes back out of pg as a parsed JS value, and a parsed object cannot
// be sent back as a plain parameter (it reaches Postgres as "[object Object]").
// Every json column therefore goes across as its JSON text.
function jsonParam(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { JSON.parse(value); return value; } catch { return JSON.stringify(value); }
  }
  return JSON.stringify(value);
}

function redact(text, secrets = []) {
  let out = String(text == null ? '' : text);
  for (const s of secrets.filter(x => typeof x === 'string' && x.length >= 3)) {
    out = out.split(s).join('*'.repeat(Math.min(12, s.length)));
  }
  return out;
}

function defaultTargetEnvPath(env = {}) {
  const dataDir = env.FBPOSTER_DATA_DIR
    || (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'FBPoster') : null);
  if (!dataDir) throw new Error('cannot find the installed app data folder: set FBPOSTER_DATA_DIR or LOCALAPPDATA');
  return path.join(dataDir, '.env');
}

module.exports = {
  TABLE_ORDER, HISTORY_TABLES, CONFLICT_KEY, REWRITE_PAIR,
  parseEnvFile, stripBom, identityOf, isSameDatabase, assertDistinctDatabases,
  planTables, redact, defaultTargetEnvPath, jsonParam,
};
