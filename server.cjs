const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
// quiet: dotenv 17 prints a promotional one-liner to stdout on every load. This process
// is supervised, its stdout goes into app.log, and a helper script that reads a child's
// stdout as data would read that line as data.
// PORT in the shell (before dotenv) is what the caller explicitly asked for. On a cloud
// VM the service manager (systemd) supplies the real environment, so a stale .env file
// in the repository must NOT override it — otherwise Windows pg_dump paths and an old
// PORT=8081 silently replace the production configuration on every restart.
// override:false: an explicitly set environment variable always wins; the file only
// fills in what is missing. Development still keeps its own port logic below.
const SHELL_PORT = process.env.PORT;
require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH, override: false, quiet: true });

// Which copy of the app this is: 'production' posts for real on 8081/fb_poster,
// 'development' builds the next feature on 8099/fb_poster_dev. This MUST be decided
// before any module below is required: logger.cjs already pulls in localdb.cjs, which
// snapshots the PG_* env at require time — deciding the database any later means dev
// silently opens prod's queue.
const APP_ENV = require('./config/mode.cjs').appEnv();
if (APP_ENV === 'development' && !process.env.PG_DATABASE) process.env.PG_DATABASE = 'fb_poster_dev';

// An installed bundle keeps uploads/backups/logs in %LOCALAPPDATA%\FBPoster via
// the provisioned .env, which the Start Menu shortcut passes as DOTENV_CONFIG_PATH.
// Running it with `node server.cjs` instead would silently write mutable state
// into Program Files, so refuse rather than scatter data there.
if (!process.env.DOTENV_CONFIG_PATH && fs.existsSync(path.join(__dirname, 'runtime'))) {
  console.error('[FB-POSTER] Refusing to start: this looks like an installed copy but DOTENV_CONFIG_PATH is not set. Launch it via the "FB Poster" Start Menu shortcut (Start-FBPoster.cmd), not by running node directly.');
  process.exit(2);
}

const { logInfo, logWarn, logError } = require('./logger.cjs');
const { bindAddress, isHosted, runtimePort } = require('./config/mode.cjs');
const { storageFor } = require('./storage/index.cjs');
const { quotaBytes, fitsQuota, quotaRefusal } = require('./storage/quota.cjs');
// Read once, after dotenv has loaded: this decides the bind default, the storage, and
// which of the Windows-only helpers are worth starting.
const HOSTED = isHosted();
// The drop folder is a desktop feature. A self-hosted VM can opt back in: the videos are
// already on its persistent volume, and SFTP is the fastest way to move a backlog there.
const ALLOW_FOLDER = /^(1|true|yes)$/i.test(String(process.env.FBPOSTER_ALLOW_FOLDER || '').trim());
const RUNTIME_PORT = APP_ENV === 'development'
  ? (Number(String(SHELL_PORT || '').trim()) || 8099)
  : runtimePort();
// The monitor probes this process over loopback and reads PORT from the environment.
// Keep it in step with the port actually chosen, including the dev default.
process.env.PORT = String(RUNTIME_PORT);
const { pool, init, acquireInstanceLock, releaseInstanceLock, autoBackup, pgDumpArgs, psqlArgs, pgDumpEnv } = require('./localdb.cjs');
const { stopMonitor } = require('./monitor.cjs');
const { stopScheduler } = require('./scheduler.cjs');
const { getControl, setPaused } = require('./control.cjs');

let shuttingDown = false;

// A supervised cloud process must DIE on a fatal error. Logging and carrying on meant
// systemd saw a healthy PID while the process held a stale DB lock and a half-finished
// post; the service could never restart it. We still take the graceful path so the
// instance lock and the DB pool are released before the exit.
process.on('uncaughtException', (err) => {
  logError('Uncaught Exception', { error: err.message, stack: err.stack });
  gracefulShutdown('uncaughtException: ' + err.message, 1).finally(() => process.exit(1));
});
process.on('unhandledRejection', (reason) => {
  logError('Unhandled Rejection', { reason: String(reason) });
  // An unhandled rejection is not always fatal in Node, but on a 24/7 worker it means
  // a promise chain broke silently. Stop so the supervisor can start a clean process.
  gracefulShutdown('unhandledRejection: ' + String(reason), 1).finally(() => process.exit(1));
});

// code is the process exit status: 0 for a requested stop, non-zero for a fatal error.
// The supervisor's whole job is to tell those two apart, so the status must not be the
// same constant on every path (it used to exit 0 even after an uncaught exception).
async function gracefulShutdown(signal, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logWarn(`Received ${signal} — shutting down gracefully`);
  try {
    // A keep-alive socket stuck mid-stream can make server.close() never call
    // back; unref'd, this only fires when shutdown would otherwise wedge.
    const force = setTimeout(() => process.exit(code), 5000); force.unref();
    stopScheduler();
    hashCache.flush();
    await releaseInstanceLock(instanceLock);
    instanceLock = null;
    stopMonitor();
    if (httpServer) {
      if (httpServer.closeIdleConnections) httpServer.closeIdleConnections();
      await new Promise((r) => httpServer.close(r));
    }
    await pool.end();
    logInfo('Shutdown complete');
  } catch (e) {
    logError('Shutdown error', { error: e.message });
  } finally {
    process.exit(code);
  }
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));

const app = express();
app.disable('x-powered-by');
// Behind Caddy every request arrives from the proxy's address. Without this the auth
// limiter sees one client (so one attacker locks out everybody) and every log line
// claims the same IP. TRUST_PROXY=1 trusts the last hop; a number trusts that many.
// Never enabled by default: on a desktop a forged header must not become an identity.
function trustProxySetting(raw) {
  const v = String(raw || '').trim();
  if (!v || v === '0' || /^false$/i.test(v)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  if (/^(true|yes|on)$/i.test(v)) return 1;
  return v;
}
const TRUST_PROXY = trustProxySetting(process.env.TRUST_PROXY);
if (TRUST_PROXY !== false) app.set('trust proxy', TRUST_PROXY);
app.use(express.json({ limit: '2mb' }));

// ---------------------------------------------------------------------------
// Public-binding guard.
//
// This app has no login, deliberately: on a desktop it binds 127.0.0.1, so the
// only thing on the other side of the socket is the owner's own browser. On a
// hosted service that assumption is false - /api/queue, "Post Now", delete and
// settings are all unauthenticated, so anyone who finds the URL can post to the
// owner's Facebook pages or empty the queue. Bound to anything but loopback, the
// app therefore requires a username and password, and refuses to start without
// them rather than coming up open for the few seconds someone spends noticing.
//
// Three paths stay open on purpose: /health and /ready, which the platform's probe
// needs and which reveal nothing, and /privacy and /terms, which Facebook's app
// review fetches anonymously and rejects the app for not serving.
// Declared here, before the guard, because the guard is a decision about this address.
// Only /api/admin/* has its own authentication, so binding every interface would hand the
// whole queue — and the ability to post to Facebook — to anyone on the LAN. An installed
// desktop app therefore binds loopback; a hosted run has to bind the interface the platform
// routes to, and pays for that with the password rule below.
const HOST = bindAddress();
const PUBLIC_BIND = (() => {
  // The same function decides the bind address and whether it is public, so the guard
  // cannot disagree with the socket. A hosted run with no HOST means 0.0.0.0 on purpose.
  const h = HOST.trim().toLowerCase();
  return !(h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]');
})();
const PUBLIC_USER = String(process.env.PUBLIC_USER || 'admin');
const PUBLIC_PASSWORD = String(process.env.PUBLIC_PASSWORD || '');
const PUBLIC_OPEN = PUBLIC_BIND && !PUBLIC_PASSWORD;
const PUBLIC_EXEMPT = new Set(['/health', '/ready', '/privacy', '/terms']);

function sameSecret(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// Basic auth over the public interface is the only gate between the internet and the
// Facebook pages this app can post to. A wrong password is cheap to guess in a loop, so
// count failures per client IP and pause repeated guesses. This is deliberately small
// and in-memory: a restart clears it, and a real reverse proxy can add a stricter rule.
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 15;
const AUTH_PAUSE_MS = 5 * 60_000;
const authFailures = new Map();
function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
}
function authFailureState(ip, now) {
  const s = authFailures.get(ip);
  if (!s || now - s.windowStart > AUTH_WINDOW_MS) return { failures: 0, windowStart: now, pausedUntil: s ? s.pausedUntil : 0 };
  return s;
}
function authPaused(ip, now) {
  const s = authFailures.get(ip);
  if (!s || now >= s.pausedUntil) return false;
  // Keep the map bounded even if a client keeps rotating source ports.
  if (authFailures.size > 5000) authFailures.clear();
  return true;
}
function recordAuthFailure(ip, now) {
  const s = authFailureState(ip, now);
  s.failures += 1;
  if (s.failures >= AUTH_MAX_FAILURES) s.pausedUntil = now + AUTH_PAUSE_MS;
  authFailures.set(ip, s);
}


// A browser that cancels the password dialog renders whatever the 401 carries. A one-line
// JSON error is indistinguishable from a blank page at that size, and the reason is lost -
// so a document request gets a page that names the username, where the password lives, and
// why the first load can look stuck. API clients and probes keep the JSON.
function unauthorizedPage(req) {
  const wantsPage = /text\/html/i.test(String(req.headers.accept || '')) && !req.path.startsWith('/api/');
  if (!wantsPage) return null;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FB Poster - password required</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#15181d}
main{max-width:34rem;margin:24px;padding:26px 28px;background:#fff;border:1px solid #e3e6eb;border-radius:14px}
h1{font-size:19px;margin:0 0 12px}
p{margin:0 0 10px;color:#4a5058}
code{background:#eef1f5;border-radius:5px;padding:1px 6px;font-size:14px}
a{display:inline-block;margin-top:12px;padding:9px 14px;border-radius:8px;background:#15181d;color:#fff;text-decoration:none;font-weight:600}
@media (prefers-color-scheme:dark){body{background:#0f1216;color:#e8eaee}main{background:#171b21;border-color:#262c34}p{color:#a8b0ba}code{background:#232a33}}
</style></head><body><main>
<h1>FB Poster is password protected</h1>
<p>The browser asked for a username and password, and that login did not go through.</p>
<p>Reload the page and use username <code>admin</code> with the <code>PUBLIC_PASSWORD</code> value from the Render dashboard.</p>
<p>On the free plan the first load after a quiet spell can take up to a minute while the service wakes up - wait, then reload.</p>
<a href="/">Try again</a>
</main></body></html>`;
}

app.use((req, res, next) => {
  if (!PUBLIC_BIND || PUBLIC_EXEMPT.has(req.path)) return next();
  const now = Date.now();
  const ip = clientIp(req);
  if (authPaused(ip, now)) {
    logWarn('[AUTH] too many failed password attempts', { ip, path: req.path });
    return res.status(429).json({ error: 'Too many failed attempts. Try again shortly.' });
  }
  const header = String(req.headers.authorization || '');
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (m) {
    let decoded = '';
    try { decoded = Buffer.from(m[1], 'base64').toString('utf8'); } catch { decoded = ''; }
    const split = decoded.indexOf(':');
    const user = split < 0 ? '' : decoded.slice(0, split);
    const pass = split < 0 ? '' : decoded.slice(split + 1);
    if (sameSecret(user, PUBLIC_USER) && sameSecret(pass, PUBLIC_PASSWORD)) {
      authFailures.delete(ip);
      return next();
    }
  }
  recordAuthFailure(ip, now);
  res.set('WWW-Authenticate', 'Basic realm="FB Poster", charset="UTF-8"');
  res.set('Cache-Control', 'no-store');
  const page = unauthorizedPage(req);
  if (page) return res.status(401).type('html').send(page);
  return res.status(401).json({ error: 'This FB Poster is hosted, so it needs the password set in the app settings.' });
});

// A hosted run has no folder to watch. This is not a policy choice: importFolder reads a
// directory and then renames the files inside it, and there is no such directory in a
// container. Answering once is better than the alternative, which is readdirSync throwing
// on every five-minute sync pass forever and a queue that never fills.
const FOLDER_IMPORT_UNAVAILABLE = {
  error: 'Folder import is a desktop feature. In a hosted FB Poster the videos are in storage, not on this machine - upload them from the browser instead.',
  code: 'FOLDER_IMPORT_UNAVAILABLE',
};
function hostedFolderBlocked(req, res) {
  if (!HOSTED || ALLOW_FOLDER) return false;
  res.status(409).json(FOLDER_IMPORT_UNAVAILABLE);
  return true;
}

// Express 4 never forwards a rejected async handler to next(err): an await that
// throws outside a try/catch leaves the response unsent until server.timeout
// destroys the socket. Wrap every async route once, at registration.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const AsyncFunction = (async () => {}).constructor;
for (const verb of ['get', 'post', 'put', 'patch', 'delete']) {
  const register = app[verb].bind(app);
  app[verb] = (...args) => register(...args.map(a => (a instanceof AsyncFunction ? asyncHandler(a) : a)));
}

const LOCAL_USER = 'local-user';

// Centralized route failure responder: logs the error (the app's only forensic
// trail for a desktop user who closes the tab) and returns the SAME { error }
// shape the routes already return, so the frontend is unaffected.
function failRoute(req, res, err, status = 500) {
  logError('HTTP error', {
    status,
    method: req.method,
    path: req.path,
    message: err && err.message,
    stack: process.env.NODE_ENV === 'development' ? (err && err.stack) : undefined,
  });
  if (res.headersSent) return;
  // On a public bind, raw driver / SQL / filesystem messages are an information leak
  // to whoever finds the URL. The log keeps the full message for the operator.
  const message = PUBLIC_BIND && status >= 500
    ? 'Server error. Check the application log.'
    : ((err && err.message) || 'Internal server error');
  res.status(status).json({ error: message });
}

// HTTP server handle, assigned in init().then() so gracefulShutdown can close it.
let httpServer = null;

const UPLOAD_ROOT = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
// Where a queued video's bytes live. Built once, at load: the mode is fixed by the env the
// process started with, and a route discovering at upload time that the container was never
// configured for storage is the worst possible moment to find out.
let STORE = null;
let STORAGE_PROBLEM = '';
try { STORE = storageFor(process.env, { uploadRoot: UPLOAD_ROOT }); }
catch (e) { STORAGE_PROBLEM = e.message; }
// The bucket's free allowance as a refusal point. Read once, like the store itself: an
// upload that only discovers the ceiling at the end has already been billed for it.
const STORAGE_QUOTA_BYTES = (() => {
  if (!STORE) return 0;
  try { return quotaBytes(process.env, STORE.kind); }
  catch (e) { STORAGE_PROBLEM = STORAGE_PROBLEM || e.message; return 0; }
})();
const BACKUP_ROOT = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
fs.mkdirSync(BACKUP_ROOT, { recursive: true });
const MAX_FOLDER_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';

function hashFile(fp) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(fp);
    s.on('data', d => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

// Folder sync used to read every video in the folder from disk on every pass to
// hash it - minutes of I/O for a few hundred clips, which is the "the app lags on
// a big folder" complaint. Hashes are now cached against (size, mtime) plus a
// first-block digest, so a file is fully read once, and a rename in the rolling
// window does not cost a re-read. Set FBPOSTER_HASH_CACHE=0 to turn it off.
const { createHashCache } = require('./hashCache.cjs');
const hashCache = createHashCache({
  file: process.env.HASH_CACHE_FILE || path.join(process.env.FBPOSTER_DATA_DIR || __dirname, 'hash-cache.json'),
  hashFull: hashFile,
  enabled: String(process.env.FBPOSTER_HASH_CACHE || '').toLowerCase() !== '0',
  log: (m) => logWarn(`[HASH] ${m}`),
});

// Returns the digest the queue stores in file_hash.
async function contentHash(fp, stat) {
  const { hash } = await hashCache.get(fp, stat);
  return hash;
}

app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'privacy-policy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'terms.html')));
app.get('/health', (req, res) => res.json({ ok: true, service: 'fb-poster', now: new Date().toISOString() }));
app.get('/ready', async (req, res) => {
  try {
    const snap = getMonitorSnapshot();
    // The system-report UI reads monitor.healthy / last_tick_age_ms off /ready,
    // so derive them here exactly as /api/monitor/status does.
    const ageMs = snap.last_tick_at ? Date.now() - new Date(snap.last_tick_at).getTime() : null;
    const monitor = { ...snap, last_tick_age_ms: ageMs, healthy: snap.started && ageMs != null && ageMs < 5 * 60_000 && snap.last_tick_ok };
    const { rows } = await pool.query('select 1');
    res.json({ ok: rows.length === 1, db: true, monitor });
  } catch (e) {
    logError('Readiness check failed', { error: e.message });
    // /ready is auth-exempt, so its body must not name the host, user or SQL error.
    res.status(503).json({ ok: false, db: false, error: PUBLIC_BIND ? 'database unavailable' : e.message });
  }
});
app.get('/api/health', async (req, res) => {
  const free = diskFreeBytes(UPLOAD_ROOT);
  const out = {
    ok: true,
    service: 'fb-poster',
    version: APP_VERSION,
    channel: APP_CHANNEL,
    env: APP_ENV,
    mode: HOSTED ? 'hosted' : 'local',
    storage: STORE ? STORE.kind : 'unavailable',
    folderImport: ALLOW_FOLDER,
    uptimeSec: Math.round(process.uptime()),
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    diskFreeMb: Number.isFinite(free) ? Math.round(free / 1048576) : null,
    pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    now: new Date().toISOString(),
  };
  try {
    const { rows } = await pool.query(
      "select count(*)::int as videos, count(*) filter (where status='queued')::int as queued, count(*) filter (where status='failed')::int as failed from queue where user_id=$1",
      [LOCAL_USER]
    );
    out.db = true;
    out.queue = rows[0];
  } catch (e) {
    out.db = false;
    logWarn('Health queue query failed', { error: e.message });
  }
  res.json(out);
});

// ---------- Automation kill switch ----------

// The scheduler reads the same row on every tick, so this route is the whole
// implementation: no in-memory flag has to be kept in step with it.
app.get('/api/control', async (req, res) => {
  try {
    res.json(await getControl(pool));
  } catch (e) { failRoute(req, res, e, 500); }
});

app.post('/api/control/pause', async (req, res) => {
  // Strict boolean: "false", 0 and undefined are the ways a pause button accidentally
  // resumes posting, so a string is a client bug worth a 400 rather than a coercion.
  if (typeof req.body?.paused !== 'boolean') {
    return res.status(400).json({ error: 'paused must be true or false' });
  }
  try {
    const out = await setPaused(pool, req.body.paused, req.body.reason);
    logInfo('[CONTROL] automation ' + (out.paused ? 'paused' : 'resumed'), { reason: out.reason || '' });
    notifyChannels(
      'Easy FB Poster',
      out.paused
        ? `Automation paused${out.reason ? ': ' + out.reason : ''} - nothing will post until you resume.`
        : 'Automation resumed - queued videos will post at their scheduled times.'
    );
    res.json({ ok: true, ...out });
  } catch (e) { failRoute(req, res, e, 500); }
});

// ---------- Storage report ----------

// What a hosted store actually holds. The bucket is the honest measure: a row can be
// deleted while its object lingers, and a failed delete is invisible to the queue. When
// the API token is not allowed to list the bucket, the queue's own sum is the fallback -
// a rough ceiling is better than none, and the report says which number it used.
let remoteUsageCache = { at: 0, value: null };
async function remoteUsage({ fresh = false } = {}) {
  if (!STORE || STORE.kind === 'local') return { bytes: 0, objects: 0, measured: 'none' };
  if (!fresh && remoteUsageCache.value && Date.now() - remoteUsageCache.at < 30_000) return remoteUsageCache.value;
  let value = null;
  if (typeof STORE.usage === 'function') {
    try {
      const u = await STORE.usage();
      value = { bytes: Number(u.bytes) || 0, objects: Number(u.objects) || 0, measured: 'bucket' };
    } catch { value = null; }
  }
  if (!value) {
    const { rows } = await pool.query(
      `select coalesce(sum(file_size), 0)::bigint as bytes, count(*)::int as objects
       from queue where user_id = $1 and storage_kind <> 'file'`,
      [LOCAL_USER]
    );
    value = { bytes: Number(rows[0].bytes) || 0, objects: Number(rows[0].objects) || 0, measured: 'queue' };
  }
  remoteUsageCache = { at: Date.now(), value };
  return value;
}

// Answers the two questions the UI cannot: how much room is actually left on the
// volume uploads land on, and which page's backlog is holding it. Bytes are summed
// from the queue rather than by walking the folder, so a posted row that still has
// its file is visible as reclaimable instead of silently inflating the total.
app.get('/api/storage', async (req, res) => {
  const free = diskFreeBytes(UPLOAD_ROOT);
  let total = null;
  try {
    const s = fs.statfsSync(UPLOAD_ROOT);
    total = Number(s.blocks) * Number(s.bsize);
  } catch { /* free is reported as null below when the volume cannot be read */ }
  try {
    const { rows } = await pool.query(
      `select page_id,
              count(*)::int as videos,
              coalesce(sum(file_size), 0)::bigint as bytes,
              coalesce(sum(file_size) filter (where storage_kind = 'file'), 0)::bigint as disk_bytes,
              count(*) filter (where status = 'posted')::int as posted,
              coalesce(sum(file_size) filter (where status = 'posted'), 0)::bigint as posted_bytes
         from queue
        where user_id = $1
        group by page_id
        order by bytes desc`,
      [LOCAL_USER]
    );
    const pages = rows.map(r => ({
      pageId: r.page_id,
      videos: Number(r.videos),
      bytes: Number(r.bytes),
      diskBytes: Number(r.disk_bytes),
      posted: Number(r.posted),
      postedBytes: Number(r.posted_bytes),
    }));
    const totals = pages.reduce((t, p) => ({
      videos: t.videos + p.videos,
      bytes: t.bytes + p.bytes,
      diskBytes: t.diskBytes + p.diskBytes,
      posted: t.posted + p.posted,
      postedBytes: t.postedBytes + p.postedBytes,
    }), { videos: 0, bytes: 0, diskBytes: 0, posted: 0, postedBytes: 0 });
    // A hosted store has its own ceiling, and it is the one that costs money.
    const remote = await remoteUsage();
    res.json({
      ok: true,
      storage: STORE ? STORE.kind : 'unavailable',
      disk: { freeBytes: Number.isFinite(free) ? free : null, totalBytes: total },
      remote: { ...remote, quotaBytes: STORAGE_QUOTA_BYTES },
      limits: {
        maxFiles: MAX_UPLOAD_FILES,
        maxFileMb: Math.round(MAX_UPLOAD_FILE_BYTES / 1048576),
        maxBatchMb: Math.round(MAX_UPLOAD_TOTAL_BYTES / 1048576),
        reserveMb: Math.round(MIN_FREE_DISK_BYTES / 1048576),
      },
      pages,
      totals,
    });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/monitor/status', (req, res) => {
  const snap = getMonitorSnapshot();
  const ageMs = snap.last_tick_at ? Date.now() - new Date(snap.last_tick_at).getTime() : null;
  res.json({
    ...snap,
    last_tick_age_ms: ageMs,
    healthy: snap.started && ageMs != null && ageMs < 5 * 60_000 && snap.last_tick_ok,
  });
});

app.get('/api/monitor/events', async (req, res) => {
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
  const kind = String(req.query.kind || '').trim();
  const severity = String(req.query.severity || '').trim();
  const params = [];
  let where = '';
  if (kind) { params.push(kind); where += ` and kind = $${params.length}`; }
  if (severity) { params.push(severity); where += ` and severity = $${params.length}`; }
  try {
    const { rows } = await pool.query(
      `select id, kind, severity, title, message, detail, occurred_at
         from monitor_events
        where 1=1 ${where}
        order by occurred_at desc
        limit ${limit}`,
      params
    );
    res.json({ events: rows, count: rows.length });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/monitor/summary', async (req, res) => {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { rows: byKind } = await pool.query(
      `select kind, severity, count(*)::int as cnt
         from monitor_events
        where occurred_at >= $1
        group by kind, severity
        order by kind`,
      [since]
    );
    const { rows: bySeverity } = await pool.query(
      `select severity, count(*)::int as cnt
         from monitor_events
        where occurred_at >= $1
        group by severity`,
      [since]
    );
    const { rows: rec } = await pool.query(
      `select count(*)::int as cnt
         from monitor_events
        where kind = 'recovery' and severity in ('warn','error') and occurred_at >= $1`,
      [since]
    );
    const { rows: tok } = await pool.query(
      `select count(*)::int as cnt
         from monitor_events
        where kind = 'token' and severity in ('warn','error') and occurred_at >= $1`,
      [since]
    );
    const { rows: errs } = await pool.query(
      `select count(*)::int as cnt
         from monitor_events
        where severity = 'error' and occurred_at >= $1`,
      [since]
    );
    res.json({
      window: '24h',
      totals: { by_kind: byKind, by_severity: bySeverity },
      recovered_24h: rec[0]?.cnt || 0,
      token_alerts_24h: tok[0]?.cnt || 0,
      errors_24h: errs[0]?.cnt || 0,
      snapshot: getMonitorSnapshot(),
    });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/monitor/events.csv', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `select occurred_at, kind, severity, title, message, detail
         from monitor_events
        order by occurred_at desc
        limit 1000`
    );
    const esc = (v) => {
      if (v == null) return '';
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = ['occurred_at,kind,severity,title,message,detail'];
    for (const r of rows) {
      lines.push([r.occurred_at?.toISOString?.() || '', r.kind, r.severity, esc(r.title), esc(r.message), esc(JSON.stringify(r.detail || {}))].join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="monitor-events.csv"');
    res.send(lines.join('\n'));
  } catch (e) {
    // Keep the CSV error body (this endpoint answers a download link), but log it.
    logError('HTTP error', { status: 500, method: req.method, path: req.path, message: e.message });
    if (!res.headersSent) res.status(500).send(`error: ${e.message}`);
  }
});

// The installed version shown in the header and /api/health. version.json is the one
// place to bump it; package.json stays the npm package's own identity. If the file is
// missing, package.json's version is the honest fallback, not a fabricated number.
function readVersionFile() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
    return { version: String(j.version || readAppVersion()), channel: String(j.channel || 'stable') };
  } catch { return { version: readAppVersion(), channel: 'stable' }; }
}
const { version: APP_VERSION, channel: APP_CHANNEL } = readVersionFile();

function readAppVersion() {
  try { return String(require('./package.json').version || '0.0.0'); } catch { return '0.0.0'; }
}
// Which models may the caption use? The Settings dropdown used to answer that from two
// hardcoded names, and on this machine's account one of them does not exist and the other is not
// a vision model - which is how the wrong default went unnoticed for as long as it did. The
// account is the only thing that knows, so ask it. `GET /v1/models` is free and unmetered, and
// the key never leaves the process: it is used for one outbound header and is not echoed into
// this response, which is why the error text is scrubbed before it is capped.
app.get('/api/ai/models', async (req, res) => {
  const aicaption = require('./aicaption.cjs');
  const s = await getSettings(String(req.query?.pageId || ''));
  if (!s.ai_api_key) {
    return res.json({ ok: false, models: [], vision: aicaption.VISION_MODEL, error: 'no-api-key' });
  }
  try {
    const models = await aicaption.listModels({ apiKey: s.ai_api_key });
    res.json({ ok: true, models, vision: aicaption.VISION_MODEL, text: aicaption.TEXT_MODEL });
  } catch (e) {
    res.json({ ok: false, models: [], vision: aicaption.VISION_MODEL, error: scrubSecret(String(e.message || e)).slice(0, 200) });
  }
});

// The provider's own limits, as last heard from its own answers. Nothing here is measured or
// guessed by this app: every number came back in an `x-ratelimit-*` header or in a 429 body,
// which is the only reason an owner can be told "199,287 of 200,000, resetting at 09:52" instead
// of "the AI service did not answer" and left retrying all day.
app.get('/api/ai/budget', async (req, res) => {
  const { readBudgets } = require('./aiBudget.cjs');
  try {
    res.json({ ok: true, models: await readBudgets((sql, params) => pool.query(sql, params)) });
  } catch (e) { failRoute(req, res, e, 500); }
});

const { startScheduler, postNow, isPosting, setCaptionHook } = require('./scheduler.cjs');
const { startMonitor, getMonitorSnapshot, recordEvent } = require('./monitor.cjs');

const { DEFAULT_SETTINGS, DAY_KEYS, mergeSettings, validatePattern, validateWeeklyPattern, planSchedule, capacityInRange, slotsForDay, formatInZone, zonedDayParts, nextFreeStart } = require('./scheduling.cjs');
const { getUsage24h, getUsage1h } = require('./limits.cjs');
// The reason set itself is no longer named here: `captionOutcome` validates every reason against
// GROUND_REASONS inside captionCompose.cjs, next to the statement that stores it.
const { composeCaptionForRow, runCaptionBatch, writeCaptionOutcome, ownerCaptionResult, captionFramesDir, scrubSecret, captionMode, captionRequestMode, captionsAtImport, needsLocalCaption, freeCaptionTargets, DEFAULT_DEPS: DEFAULT_CAPTION_DEPS } = require('./captionCompose.cjs');
const accounts = require('./accounts.cjs');
const { notifyChannels } = require('./notify.cjs');
const { resolveFileExistence, classifyQueueHealth } = require('./queueHealth.cjs');
const { planAdmission } = require('./importWindow.cjs');
const { captionFromFileName } = require('./nameCaption.cjs');
const { deleteQueuedVideo, clearPostedVideos, removeSourceFiles } = require('./queueCleanup.cjs');

// There is deliberately no power watcher here any more. It used to spawn a hidden
// PowerShell that vetoed a shutdown and popped a box when Windows tried to sleep, and its
// own header admitted the honest limit: "Windows decides when the session ends." A process
// the app keeps alive for the sake of saying "not yet" is exactly what the owner asked to
// be free of, and a lost upload was never actually at risk - the resumable session restarts
// from `upload_offset`. So nothing here watches power state, and nothing here can object.

// Per-page settings resolver (each page keeps its own schedule/pattern).
async function getSettings(pageId) {
  return accounts.getPageSettings(pageId, LOCAL_USER);
}

// ---------- Captions: one behaviour, three triggers ----------
//
// The folder import, the per-row button and "AI captions for all" all used to hand-roll the
// same text call with the same invented-from-a-file-name result. They now share
// composeCaptionForRow for the decision and writeCaptionOutcome for the row, so there is one
// answer to "what does a caption cost this app" and one place that writes it.
//
// The five grounding columns (`caption`, `seen`, `caption_source`, `caption_grounded`,
// `caption_reason`) go out in ONE statement, from captionCompose.cjs, where a stub pool can assert
// the SQL and the values. The precedence that row has to be read with - which Task 6 renders and
// Task 8 audits:
//
//   caption + caption_source + caption_grounded describe the TEXT THAT IS DISPLAYED.
//   caption_reason describes the LAST ATTEMPT, and is only meaningful when `caption` is empty.
//
// So a refused regenerate leaves a non-empty caption next to a non-empty reason ON PURPOSE: this
// attempt failed, and the caption the row already carried - typed by the owner, or vouched for by
// an earlier pass - is still displayed and still labelled by whoever wrote it. Nothing in this path
// deletes a caption it did not write, and nothing stamps `caption_source='vision'` for text the
// gate did not accept. The owner's two doors - the queue's caption box, PATCH
// /api/queue/:id/caption below, and POST /api/queue/:id/caption-owner - run through the SAME
// writer, so a caption the owner typed means the same thing whichever box it was typed into.
//
// Nothing here can stop a post. A caption is written or it is not, and the reel goes either
// way; that is the ruling the design doc records, and it is why the routes answer 200 with a
// reason instead of 5xx when the model refuses to describe the clip.
const captionWarn = (msg, detail) => logWarn(msg, detail);

async function runCaption(row, pageId, deps = DEFAULT_CAPTION_DEPS, opts = {}, engine = '') {
  const saved = await getSettings(pageId);
  // The page's mode is what happens by itself; `engine` is what this press asks for. One rule,
  // in captionCompose, decides which mode this row is composed under.
  const s = { ...saved, ai_caption_mode: captionRequestMode(saved.ai_caption_mode, engine) };
  const page = await validPageId(pageId);
  const r = await composeCaptionForRow(row, { ...s, pageName: (page && page.name) || '' }, deps, opts);
  const o = await writeCaptionOutcome(pool, row, r, { userId: LOCAL_USER, warn: captionWarn });
  // The provider's own numbers, kept as long as the caption that carried them. Recording them on
  // a SUCCESS as well as a refusal is the point: the per-minute figures ride on every 200 too, so
  // Settings can show a budget that is nearly spent before the first clip is refused, rather than
  // only after the folder has hit the wall.
  const { recordBudget } = require('./aiBudget.cjs');
  if (r.budget) await recordBudget((sql, params) => pool.query(sql, params), r.budget, r.modelUsed);
  if (!r.ok) logWarn('caption not grounded', { row: row.id, reason: r.reason, detail: String(r.detail || '').slice(0, 240) });
  // `rowCount` and `writeError` ride along, so a caller can tell "written" from "the reel left the
  // queue while this was composing" from "the statement could not run" without a second query. They
  // change no verdict and block no post: a caption that was not written is still only information
  // about one column set.
  return { ...r, rowCount: o.rowCount, writeError: o.writeError };
}

// The batch body both batch triggers call. Sequential, one per-clip deadline, and a whole-run
// budget so an import of 25 clips cannot caption until tomorrow - the rows past the budget get
// `caption-timeout` on the record rather than silence. A row whose compose THROWS is answered by
// runCaptionBatch's own per-row guard: before it, a database that blinked on clip 2 cost clips 3 to
// 25 their captions and turned this route's per-row outcome list into a 400.
async function captionRows(rows, pageId, batchOpts = {}) {
  return runCaptionBatch(rows, {
    composeOne: (row, opts) => runCaption(row, pageId, DEFAULT_CAPTION_DEPS, opts),
    refuseOne: async (row, r) => { await writeCaptionOutcome(pool, row, r, { userId: LOCAL_USER, warn: captionWarn }); },
    ...batchOpts,
  });
}

// The free mode's last chance before a reel leaves: a row that reached the posting loop with an
// empty caption box gets its caption written here, on this machine, from what ffmpeg measured and
// the page's own words. It runs at post time rather than at import for the same reason the paid
// modes had to stop burning the budget in one click - 18 clips a day is the real workload, and a
// folder of 249 should not pay for captions on clips that may never be posted.
//
// Returns the words it wrote, because the object the scheduler posts is this one and not a fresh
// read; and returns nothing for any row that already has a caption, because nothing on this path
// overwrites text the owner typed.
async function prepareRowCaption(row) {
  if (!row || !row.page_id) return null;
  const s = await getSettings(row.page_id);
  if (!needsLocalCaption(s, row)) return null;
  const r = await runCaption(row, row.page_id);
  return r && r.ok && r.caption ? { caption: r.caption, seen: r.seen || '' } : null;
}

// The browser's two queue routes must answer the same question the same way. `seen_is_measurement`
// tells the row whether its observation is prose a person might want to post ("Use what it saw") or
// a line of numbers from the free writer, which would read as a malfunction if it landed in a
// caption. The rule lives with the code that writes those numbers; both routes map through this,
// because a flag added to only one of them is a flag the UI never sees.
function withEvidenceFlags(rows) {
  const { isMeasurementSeen } = require('./captionLocal.cjs');
  return (rows || []).map((r) => ({ ...r, seen_is_measurement: isMeasurementSeen(r.seen) }));
}

// ---------- Accounts (each account holds one token + its pages) ----------

app.get('/api/accounts', async (req, res) => {
  try {
    const list = await accounts.listAccounts(LOCAL_USER);
    res.json({ accounts: list });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.post('/api/accounts', async (req, res) => {
  try {
    const acc = await accounts.createAccount(req.body?.name, LOCAL_USER);
    res.json({ ok: true, account: acc });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.patch('/api/accounts/:id', async (req, res) => {
  try {
    const ok = await accounts.renameAccount(req.params.id, req.body?.name, LOCAL_USER);
    if (!ok) return res.status(404).json({ error: 'Account not found' });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/accounts/:id', async (req, res) => {
  try {
    const ok = await accounts.deleteAccount(req.params.id, LOCAL_USER);
    if (!ok) return res.status(404).json({ error: 'Account not found' });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Attach/refresh a token to an account. Its pages appear under the account.
app.post('/api/accounts/:id/connect', async (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (!token) return res.status(400).json({ error: 'Token required' });
  try {
    const r = await accounts.connectToken(req.params.id, token, LOCAL_USER);
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Remove the token but KEEP the account, its pages' queue and stats intact.
app.post('/api/accounts/:id/disconnect', async (req, res) => {
  try {
    await accounts.disconnectToken(req.params.id, LOCAL_USER);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Validate stored token and extend expiry by 60 days without changing pages/queue.
app.post('/api/accounts/:id/refresh-token', async (req, res) => {
  try {
    const r = await accounts.refreshToken(req.params.id, LOCAL_USER);
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

async function validPageId(pageId) {
  const resolved = await accounts.resolvePageAcrossAccounts(pageId, LOCAL_USER);
  return resolved ? { id: pageId, name: resolved.pageName } : null;
}

// Plan `count` NEW slots for a page without double-booking: start after the last
// future slot already occupied by queued/processing rows, respecting min_gap_minutes.
// This keeps every upload/import/folder-sync aligned with the per-day pattern the
// user configured, instead of re-planning from "now" and stacking on the same slots.
async function planTimesForPage(s, pageId, count) {
  const { rows } = await pool.query(
    `select scheduled_for from queue
     where user_id = $1 and page_id = $2 and status in ('queued','processing') and scheduled_for is not null`,
    [LOCAL_USER, pageId]
  );
  const start = nextFreeStart(s, rows.map(r => r.scheduled_for), new Date());
  return planSchedule(s, count, new Date(), start ? { startDate: start.toISOString() } : {});
}

function scheduleSignature(s) {
  return JSON.stringify({
    reels_per_day: s.reels_per_day,
    min_gap_minutes: s.min_gap_minutes,
    pattern: [...s.pattern].sort(),
    weekly_enabled: !!s.weekly_enabled,
    weekly_pattern: s.weekly_pattern ? Object.fromEntries(Object.entries(s.weekly_pattern).map(([k, v]) => [k, [...v].sort()])) : null,
    timezone: s.timezone,
  });
}

// ---------- Settings (per-page) ----------

app.get('/api/settings', async (req, res) => {
  const pageId = String(req.query?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  if (!await validPageId(pageId)) return res.status(400).json({ error: 'Invalid page — connect its account first' });
  try {
    const s = await getSettings(pageId);
    res.json({ ...s, ai_api_key: s.ai_api_key ? '••••••••' + s.ai_api_key.slice(-4) : '', ai_api_key_set: !!s.ai_api_key });
  } catch (e) { failRoute(req, res, e, 500); }
});

// Learns the daily posting pattern from real post times. Runs server-side
// because posted_at must be read in the page's audience timezone — doing it in
// the browser used the local clock and shifted every learned time.
app.get('/api/learn-pattern', async (req, res) => {
  const pageId = String(req.query?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  if (!await validPageId(pageId)) return res.status(400).json({ error: 'Invalid page — connect its account first' });
  try {
    const s = await getSettings(pageId);
    const { rows } = await pool.query(
      `select posted_at from posted_log where user_id = $1 and page_id = $2 and posted_at is not null`,
      [LOCAL_USER, pageId]
    );
    if (!rows.length) return res.json({ pattern: [], timezone: s.timezone, count: 0 });
    const times = [...new Set(rows.map(r => formatInZone(new Date(r.posted_at), s.timezone)))];
    times.sort();
    res.json({ pattern: times.slice(0, s.reels_per_day), timezone: s.timezone, count: rows.length });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.post('/api/settings', async (req, res) => {
  const b = req.body || {};
  const pageId = String(b.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  if (!await validPageId(pageId)) return res.status(400).json({ error: 'Invalid page — connect its account first' });
  try {
    const before = await getSettings(pageId);
    const beforeSig = scheduleSignature(before);
    // Auto-pilot is the one setting that keeps posting after the app is closed and
    // nobody is watching, so it may only be switched on with a token Facebook still
    // accepts. Re-saving an already-running auto-pilot is not re-gated.
    let tokenWarning = null;
    if (b.auto_schedule === true && !before.auto_schedule) {
      const v = await accounts.checkPageCanPost(pageId, LOCAL_USER);
      if (!v.ok) return res.status(409).json({ error: v.reason, unverified: v.unverified === true });
      tokenWarning = v.warning || null;
    }
    await accounts.savePageSettings(pageId, b, LOCAL_USER);
    const rawKey = String(b.ai_api_key || '').trim();
    if (rawKey && !rawKey.startsWith('••••')) await accounts.setAppAiKey(rawKey, LOCAL_USER);

    // If a scheduling-relevant setting changed (reels/day, times, gap, weekly
    // pattern, timezone) the new timing is authoritative: re-plan ALL queued
    // videos so posting actually follows what was just saved. Otherwise only
    // give fresh DRAFT rows (queued with no time yet) their slots, continuing
    // after whatever is already scheduled.
    let scheduledDrafts = 0;
    let replannedAll = 0;
    try {
      const s = await getSettings(pageId);
      const scheduleChanged = scheduleSignature(s) !== beforeSig;
      if (scheduleChanged) {
        const { rows } = await pool.query(
          `select id from queue where user_id = $1 and page_id = $2 and status = 'queued'
           order by coalesce(scheduled_for, created_at)`,
          [LOCAL_USER, pageId]
        );
        if (rows.length) {
          const times = planSchedule(s, rows.length, new Date());
          for (let i = 0; i < Math.min(times.length, rows.length); i++) {
            await pool.query(
              `update queue set scheduled_for = $1, status = 'queued', error = null where id = $2`,
              [times[i].toISOString(), rows[i].id]
            );
          }
          replannedAll = Math.min(times.length, rows.length);
        }
      } else {
        const { rows: drafts } = await pool.query(
          `select id from queue where user_id = $1 and page_id = $2 and status = 'queued' and scheduled_for is null
           order by created_at`,
          [LOCAL_USER, pageId]
        );
        if (drafts.length) {
          const times = await planTimesForPage(s, pageId, drafts.length);
          const applied = Math.min(times.length, drafts.length);
          for (let i = 0; i < applied; i++) {
            await pool.query(
              `update queue set scheduled_for = $1, status = 'queued', error = null where id = $2 and scheduled_for is null`,
              [times[i].toISOString(), drafts[i].id]
            );
          }
          scheduledDrafts = applied;
        }
      }
    } catch (schedErr) {
      console.error('[settings] draft scheduling skipped:', schedErr.message);
    }

    res.json({ ok: true, scheduledDrafts, replannedAll, tokenWarning });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Explicit "can this page still post?" check, for the setup guide and the token
// help block. Answers the question instead of letting auto-pilot discover it later.
app.post('/api/pages/:pageId/verify-token', async (req, res) => {
  try {
    const v = await accounts.checkPageCanPost(req.params.pageId, LOCAL_USER);
    res.json({ ok: v.ok, daysLeft: v.daysLeft ?? null, warning: v.warning ?? null, reason: v.reason ?? null, unverified: v.unverified === true });
  } catch (e) { failRoute(req, res, e, 500); }
});

// ---------- Folder load (direct filesystem access) ----------

function parseMetaMap(raw) {
  try {
    const parsed = JSON.parse(String(raw || '').replace(/^\uFEFF/, ''));
    const out = {};
    const add = (k, context, caption) => {
      const key = String(k || '').trim();
      if (!key) return;
      out[key] = { context: String(context || ''), caption: String(caption || '') };
    };
    const pickName = (o) => o.file || o.filename || o.fileName || o.name || o.video || o.key || o.id || '';
    const pickCaption = (o) => o.caption || o.text || o.description || o.desc || '';
    const pickContext = (o) => o.context || o.prompt || o.topic || o.title || o.description || '';

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object') add(pickName(item), pickContext(item), pickCaption(item));
      }
      return out;
    }
    if (parsed && typeof parsed === 'object') {
      const nested = Array.isArray(parsed.videos) ? parsed.videos : (Array.isArray(parsed.items) ? parsed.items : null);
      if (nested) {
        for (const item of nested) {
          if (item && typeof item === 'object') add(pickName(item), pickContext(item), pickCaption(item));
        }
        return out;
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') add(k, v, '');
        else if (v && typeof v === 'object') add(k, pickContext(v), pickCaption(v));
      }
    }
    return out;
  } catch { return {}; }
}

// Normalize a filename/key so metadata matches even when the user typed it with a
// different case, extra spaces, punctuation, or without the .mp4 extension.
function normalizeMetaKey(k) {
  return String(k || '')
    .trim()
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[^a-z0-9]+/g, '');
}

// Build a forgiving lookup from a metaMap keyed by original file names.
function buildMetaLookup(metaMap) {
  const lut = new Map();
  for (const [k, v] of Object.entries(metaMap)) {
    const nk = normalizeMetaKey(k);
    if (!lut.has(nk)) lut.set(nk, { key: k, val: v });
  }
  return lut;
}

// Resolve metadata for a given file name using the forgiving lookup.
function resolveMeta(lut, fileName) {
  const hit = lut.get(normalizeMetaKey(fileName));
  return hit || null;
}

// The folder-import trigger. One query for the rows instead of one per clip, then the shared
// batch: the same deadline, the same budget, the same five columns as the two button triggers.
// It stays fire-and-forget - the import has already answered the user, and a caption is not
// something a folder load should make them watch.
async function autoGenerateCaptions(ids, pageId) {
  const s = await getSettings(pageId);
  // One rule, in captionCompose, for when a mode is allowed to run at import. The free mode is not:
  // its cost is a decode per clip, and a folder of 249 clips that may never post should not pay it.
  if (!captionsAtImport(s)) return { done: 0, grounded: 0, refused: 0, failed: [], ms: 0 };
  const { rows } = await pool.query(
    `select * from queue where id = ANY($1::uuid[]) and user_id = $2 and status = 'queued' and caption = '' order by created_at`,
    [ids, LOCAL_USER]
  );
  const report = await captionRows(rows, pageId);
  for (const f of report.failed) logWarn('[AI] caption not written', { row: f.id, reason: f.reason });
  return report;
}

app.post('/api/folder/verify', async (req, res) => {
  if (hostedFolderBlocked(req, res)) return;
  const folder = String(req.body?.path || '').trim();
  const pageId = String(req.body?.pageId || '');
  if (!folder) return res.status(400).json({ error: 'Folder path required' });
  if (!await validPageId(pageId)) return res.status(400).json({ error: 'Invalid page — connect Facebook first' });
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return res.status(400).json({ error: 'Folder not found or not accessible' }); }

  const files = entries.filter(e => e.isFile() && /\.mp4$/i.test(e.name)).map(e => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const metaEntry = entries.find(e => e.isFile() && /^metadata\.json$/i.test(e.name));

  const { rows: existing } = await pool.query('select file_hash, file_name from queue where user_id = $1 and page_id = $2', [LOCAL_USER, pageId]);
  const existingHashes = new Map(existing.map(r => [r.file_hash, r.file_name]));
  const { rows: postedRows } = await pool.query('select file_hash, file_name from posted_log where user_id = $1 and page_id = $2', [LOCAL_USER, pageId]);
  const postedHashes = new Map(postedRows.map(r => [r.file_hash, r.file_name]));
  const { rows: delRows } = await pool.query('select file_hash from deleted_log where user_id = $1 and page_id = $2', [LOCAL_USER, pageId]);
  const deletedHashes = new Set(delRows.map(r => r.file_hash));
  // Mirrors importFolder: a posted/failed row whose file_name equals the name this
  // file WILL be renamed to counts as a duplicate even when the on-disk hash
  // differs, because the user may have rotated files inside the folder.
  const { rows: postedQueueRows } = await pool.query(
    `select file_name from queue where user_id = $1 and page_id = $2 and status in ('posted','failed')`,
    [LOCAL_USER, pageId]
  );
  const postedNames = new Set(postedQueueRows.map(r => r.file_name));

  const buildVideos = async (metaMap) => {
    const lut = buildMetaLookup(metaMap);
    const usedKeys = new Set();
    const videos = [];
    for (const name of files) {
      const fp = path.join(folder, name);
      const hit = resolveMeta(lut, name);
      const m = hit ? hit.val : null;
      if (hit) usedKeys.add(hit.key);
      let dupOf = null;
      let alreadyPosted = false;
      let previouslyDeleted = false;
      try {
        const hash = await contentHash(fp, fs.statSync(fp));
        if (existingHashes.has(hash)) dupOf = existingHashes.get(hash);
        // importFolder tests these in order and skips the file on the first hit,
        // so the preview must apply the same precedence to stay truthful.
        if (postedHashes.has(hash)) alreadyPosted = true;
        else if (deletedHashes.has(hash)) previouslyDeleted = true;
        else if (!dupOf && postedNames.has(name)) dupOf = name;
      } catch { /* unreadable file */ }
      // The exact expression the import will write into the row, so the review step cannot
      // promise a caption the queue then shows as empty.
      const willCaption = String((m && m.caption) || '').trim() || captionFromFileName(name);
      videos.push({
        file: name,
        matched: !!m,
        context: m ? m.context : '',
        caption: (m && m.caption) || '',
        willCaption,
        duplicateOnPage: dupOf,
        alreadyPosted,
        previouslyDeleted,
      });
    }
    return { videos, unmatchedMeta: Object.keys(metaMap).filter(k => !usedKeys.has(k)) };
  };

  // The preview must show the same rolling window the import will apply, otherwise
  // "100 videos found" promises a queue the app will never build.
  const applyWindow = async (videos) => {
    const s = await getSettings(pageId);
    const { rows } = await pool.query(
      `select count(*)::int as n from queue where user_id = $1 and page_id = $2 and status in ('queued','processing')`,
      [LOCAL_USER, pageId]
    );
    const candidates = videos.filter(v => !v.duplicateOnPage && !v.alreadyPosted && !v.previouslyDeleted);
    const plan = planAdmission({ batch: s.import_batch_size, active: rows[0].n, items: candidates.map(v => ({ name: v.file })) });
    const admit = new Set(plan.admit);
    for (const v of videos) {
      const isNew = !v.duplicateOnPage && !v.alreadyPosted && !v.previouslyDeleted;
      v.willImport = isNew && admit.has(v.file);
      v.willWait = isNew && !v.willImport;
    }
    return { videos, window: { batch: s.import_batch_size, active: rows[0].n, importing: plan.admit.length, waiting: plan.waiting.length } };
  };

  if (!metaEntry) {
    const { videos } = await buildVideos({});
    return res.json({ hasMeta: false, ...(await applyWindow(videos)), unmatchedMeta: [] });
  }
  let metaMap = {};
  try { metaMap = parseMetaMap(fs.readFileSync(path.join(folder, metaEntry.name), 'utf8')); } catch { /* ignore */ }
  const { videos, unmatchedMeta } = await buildVideos(metaMap);
  res.json({ hasMeta: true, ...(await applyWindow(videos)), unmatchedMeta });
});

app.post('/api/folder/load', async (req, res) => {
  if (hostedFolderBlocked(req, res)) return;
  const folder = String(req.body?.path || '').trim();
  const pageId = String(req.body?.pageId || '');
  if (!folder) return res.status(400).json({ error: 'Folder path required' });
  const page = await validPageId(pageId);
  if (!page) return res.status(400).json({ error: 'Invalid page — connect Facebook first' });
  try {
    const result = await importFolder(folder, pageId, page);
    res.json(result);
  } catch (e) {
    failRoute(req, res, e, e.httpStatus || 500);
  }
});

// Core folder import: read the mp4s where they already are, dedup against the queue AND
// the permanent posted_log, admit only enough to refill the page's rolling window, then
// auto-schedule and caption per page settings.
//
// Files are never renamed. A title that carries its own caption
// ("Otto_s Frog Chorus Coronation #OttosBadIdeas.mp4") holds the words the owner wrote to
// be posted, and the pass this replaced renamed every clip to video-N.mp4 - which destroyed
// exactly the text the queue was about to read.
//
// Two overlapping passes would both count the same active rows and admit the same folder
// twice, so passes queue behind each other rather than being rejected — a manual "Load
// folder" during a background sync should wait its turn, not fail.
let importChain = Promise.resolve();
function importFolder(folder, pageId, page) {
  const run = () => runImportFolder(folder, pageId, page);
  const next = importChain.then(run, run);
  // Persist whatever this pass learned about file contents, whether or not it
  // finished: the whole point is that the next pass does not re-read them.
  const withFlush = next.then((r) => { hashCache.flush(); return r; }, (e) => { hashCache.flush(); throw e; });
  importChain = withFlush.then(() => {}, () => {});
  return withFlush;
}

async function runImportFolder(folder, pageId, page) {
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { const err = new Error('Folder not found or not accessible'); err.httpStatus = 400; throw err; }

  const files = entries.filter(e => e.isFile() && /\.mp4$/i.test(e.name)).map(e => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const metaEntry = entries.find(e => e.isFile() && /^metadata\.json$/i.test(e.name));
  let metaMap = {};
  if (metaEntry) {
    try {
      const metaRaw = await fs.promises.readFile(path.join(folder, metaEntry.name), 'utf8');
      metaMap = parseMetaMap(metaRaw);
    } catch { /* ignore */ }
  }

  const loadLut = buildMetaLookup(metaMap);

  const duplicates = [], tooBig = [], alreadyPosted = [], previouslyDeleted = [];
  const s = await getSettings(pageId);
  const { rows: postedRows } = await pool.query('select file_hash from posted_log where user_id = $1 and page_id = $2', [LOCAL_USER, pageId]);
  const postedHashes = new Set(postedRows.map(r => r.file_hash));
  const { rows: deletedRows } = await pool.query('select file_hash from deleted_log where user_id = $1 and page_id = $2', [LOCAL_USER, pageId]);
  const deletedHashes = new Set(deletedRows.map(r => r.file_hash));
  // Also treat any 'posted'/'failed' row in queue itself as "do not re-insert"
  // even when the on-disk file_hash differs (e.g. user rotated files in the
  // folder). This guards against duplicate UI rows after re-imports.
  const { rows: postedQueueRows } = await pool.query(
    `select file_name from queue where user_id = $1 and page_id = $2 and status in ('posted','failed')`,
    [LOCAL_USER, pageId]
  );
  const postedNames = new Set(postedQueueRows.map(r => r.file_name));
  // Only live work occupies the rolling window. A 'failed' row is parked, so it
  // must not permanently shrink how many videos the page will accept.
  const { rows: activeRows } = await pool.query(
    `select count(*)::int as n from queue where user_id = $1 and page_id = $2 and status in ('queued','processing')`,
    [LOCAL_USER, pageId]
  );

  // Pass 1 — classify every file without inserting. Content that already owns a queue
  // row is re-linked here, so it never competes for a window slot.
  const candidates = [];
  let readErrors = 0;
  for (const name of files) {
    const fp = path.join(folder, name);
    let stat, hash;
    try {
      stat = fs.statSync(fp);
      if (stat.size > MAX_FOLDER_VIDEO_BYTES) { tooBig.push(name); continue; }
      hash = await contentHash(fp, stat);
    } catch (e) { readErrors++; logWarn('importFolder: could not read file', { error: (e && e.message) || String(e) }); continue; }
    if (postedHashes.has(hash)) { alreadyPosted.push(name); continue; }
    if (deletedHashes.has(hash)) { previouslyDeleted.push(name); continue; }
    // Same file_name already posted or failed on this page with a *different* on-disk
    // content (the owner replaced the clip under the same title): treat as duplicate
    // so we never get two rows with the same filename in the UI.
    if (postedNames.has(name)) { duplicates.push(name); continue; }
    // Re-sync safety: if this exact content (by hash) is already queued for this
    // page, the file may have been moved underneath us. Refresh the stored path so
    // the scheduler posts the correct physical file instead of a stale one.
    const refreshed = await pool.query(
      `update queue set file_path = $1, file_name = $2
       where user_id = $3 and page_id = $4 and file_hash = $5 and status in ('queued','failed')
       returning id`,
      [fp, name, LOCAL_USER, pageId, hash]
    );
    if (refreshed.rowCount) { duplicates.push(name); continue; }
    const hit = resolveMeta(loadLut, name);
    candidates.push({ name, fp, hash, size: stat.size, meta: hit ? hit.val : null });
  }

  // Pass 2 — admit only enough new content to refill the window. Whatever does not
  // fit stays in the folder and is picked up by a later sync as posts clear slots.
  const plan = planAdmission({ batch: s.import_batch_size, active: activeRows[0].n, items: candidates });
  const byName = new Map(candidates.map(c => [c.name, c]));
  const queued = [];
  let nameCaptions = 0;
  for (const name of plan.admit) {
    const c = byName.get(name);
    const m = c.meta || { context: '', caption: '' };
    // metadata.json still wins: it is a caption written for this clip by name. The file's
    // own title is next, and only the modes that fill an EMPTY box can override it.
    const fromMeta = String(m.caption || '').trim();
    const captionText = fromMeta || captionFromFileName(c.name);
    try {
      const { rows } = await pool.query(
        `insert into queue (user_id, file_path, file_name, file_hash, caption, file_size, meta_context, source_folder, page_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, created_at`,
        [LOCAL_USER, c.fp, c.name, c.hash, captionText.slice(0, 2200), c.size, String(m.context || '').slice(0, 2000), folder, pageId]
      );
      queued.push(rows[0].id);
      if (!fromMeta && captionText) nameCaptions++;
    } catch (e) {
      if (e.code === '23505') duplicates.push(c.name);
      else { const err = new Error(e.message); err.httpStatus = 500; throw err; }
    }
  }
  const waiting = plan.waiting.length;
  let scheduled = 0;
  if (s.auto_schedule && queued.length) {
    const times = planSchedule(s, queued.length, new Date());
    for (let i = 0; i < queued.length; i++) {
      if (times[i]) await pool.query('update queue set scheduled_for = $2 where id = $1', [queued[i], times[i].toISOString()]);
    }
    scheduled = Math.min(queued.length, times.length);
  }
  const nonMp4 = entries.filter(e => e.isFile() && !/\.mp4$/i.test(e.name) && !/^metadata\.json$/i.test(e.name)).length;
  const { rows: noCap } = queued.length
    ? await pool.query(`select id from queue where id = ANY($1::uuid[]) and caption = ''`, [queued])
    : { rows: [] };
  if (s.ai_enabled && s.ai_api_key && noCap.length) {
    autoGenerateCaptions(noCap.map(r => r.id), pageId).catch(e => console.error('[AI] batch failed', e.message));
  }
  return { queued: queued.length, duplicates: duplicates.length, alreadyPosted: alreadyPosted.length, previouslyDeleted: previouslyDeleted.length, scheduled, skipped: nonMp4, tooBig: tooBig.length, errors: readErrors, nameCaptions, waiting, batch: s.import_batch_size, aiCaptions: s.ai_enabled ? noCap.length : 0, page: page.name };
}

// Manual sync trigger: import from the folder linked to this page in settings.
app.post('/api/folder/sync', async (req, res) => {
  if (hostedFolderBlocked(req, res)) return;
  const pageId = String(req.body?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  const page = await validPageId(pageId);
  if (!page) return res.status(400).json({ error: 'Invalid page — connect Facebook first' });
  const s = await getSettings(pageId);
  if (!s.sync_folder) return res.status(400).json({ error: 'No folder linked to this page — set a sync folder first' });
  try {
    const result = await importFolder(s.sync_folder, pageId, page);
    res.json({ ...result, syncFolder: s.sync_folder });
  } catch (e) {
    failRoute(req, res, e, e.httpStatus || 500);
  }
});

// ---------- Queue ----------

app.get('/api/queue', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const { rows } = await pool.query(
      'select * from queue where user_id = $1 and page_id = $2 order by created_at desc limit 500',
      [LOCAL_USER, pageId]
    );
    // Defensive coalesce: if same file_name + status=posted appears twice
    // (e.g. legacy data from before the import-dedup fix), keep the earliest
    // row so the UI never shows duplicate cards.
    const seen = new Map();
    const coalesced = [];
    for (const r of rows) {
      const key = r.status === 'posted' ? `posted:${r.file_name}` : null;
      if (!key) { coalesced.push(r); continue; }
      const prev = seen.get(key);
      if (!prev) { seen.set(key, r); coalesced.push(r); continue; }
      const prevTs = prev.created_at ? new Date(prev.created_at).getTime() : Infinity;
      const curTs = r.created_at ? new Date(r.created_at).getTime() : Infinity;
      if (curTs < prevTs) {
        const idx = coalesced.lastIndexOf(prev);
        if (idx >= 0) coalesced[idx] = r;
        seen.set(key, r);
      }
    }
    res.json({ rows: withEvidenceFlags(coalesced) });
  } catch (e) { failRoute(req, res, e, 500); }
});

// Pre-flight health for one page. Deliberately ignores the queue UI's status /
// search filters and its row cap: a diagnostic that changes with whatever tab
// you happen to be viewing would report "nothing blocked" while videos sit
// unposted.
app.get('/api/queue/health', async (req, res) => {
  const pageId = String(req.query?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const page = await validPageId(pageId);
    const { rows } = await pool.query(
      `select id, status, file_path, scheduled_for from queue
       where user_id = $1 and page_id = $2 and status = 'queued'`,
      [LOCAL_USER, pageId]
    );
    const existing = resolveFileExistence(rows);
    // A disconnected page token can never post, so report it blocked, not 400.
    const health = classifyQueueHealth({ rows, existing, pageConnected: !!page });
    const missingDirs = [...new Set(
      rows.filter(r => r.file_path && !existing.has(r.file_path)).map(r => path.dirname(r.file_path))
    )].sort().slice(0, 5);
    res.json({ ...health, missing_dirs: missingDirs });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/limits', async (req, res) => {
  const pageId = String(req.query?.pageId || '') || null;
  try {
    res.json(await getUsage24h(pool, LOCAL_USER, Date.now(), pageId));
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/schedule/preview', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
  const { postedOnZonedDay, pageDailyCapOf, getPostedTimesOnPage, GLOBAL_SPACING_MS } = require('./limits.cjs');
  const numDays = Math.min(60, Math.max(1, Number(req.query.days) || 7));
  const s = await getSettings(pageId);
  const { rows } = await pool.query(
    `select id, file_name, scheduled_for, status from queue
     where user_id = $1 and page_id = $2 and status in ('queued','processing') and scheduled_for is not null
     order by scheduled_for`,
    [LOCAL_USER, pageId]
  );
  const days = [];
  const tz = s.timezone || null;
  const nowParts = zonedDayParts(new Date(), tz);
  const startBase = new Date(Date.UTC(nowParts.year, nowParts.month, nowParts.date, 12));
  for (let i = 0; i < numDays; i++) {
    const dref = new Date(Date.UTC(startBase.getUTCFullYear(), startBase.getUTCMonth(), startBase.getUTCDate() + i, 12));
    const y = dref.getUTCFullYear(), mo = dref.getUTCMonth(), da = dref.getUTCDate(), dow = dref.getUTCDay();
    const iso = `${y}-${String(mo + 1).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : dref.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    const slots = slotsForDay(s, dow);
    const posts = rows
      .filter(r => {
        const p = zonedDayParts(new Date(r.scheduled_for), tz);
        return p.year === y && p.month === mo && p.date === da;
      })
      .map(r => {
        const rd = new Date(r.scheduled_for);
        return {
          id: r.id,
          time: formatInZone(rd, tz),
          name: r.file_name,
          status: r.status,
        };
      });
    days.push({ date: iso, label, dow, slots, posts });
  }
  // What the owner is really asking the schedule view: "has this page had its three today, and
  // when is the next one?" Both counts come from the same rules the post path enforces - the
  // page's own calendar day in its own timezone, and the same cap function - so the number on
  // the screen and the number that stops a post cannot disagree. That disagreement is what made
  // "3 per day" look like a preference the app ignored.
  const cap = pageDailyCapOf(s);
  const usedToday = postedOnZonedDay(await getPostedTimesOnPage(pool, LOCAL_USER, pageId), Date.now(), tz);
  res.json({
    days,
    weekly_enabled: s.weekly_enabled,
    reels_per_day: s.reels_per_day,
    timezone: s.timezone,
    today: { posted: usedToday, cap, remaining: Math.max(0, cap - usedToday) },
    // The window every time below is actually drawn from, so a card that reads 12:02 is not
    // mistaken for a mistake in the plan.
    jitter: {
      min: s.jitter_min, max: s.jitter_max,
      bigMin: s.jitter_big_min, bigMax: s.jitter_big_max, bigPct: s.jitter_big_pct,
    },
    page_gap_minutes: Math.round(GLOBAL_SPACING_MS / 60000),
    caption_mode: s.ai_caption_mode,
    ai_frames: s.ai_frames,
  });
  } catch (e) { failRoute(req, res, e, 500); }
});

// Move a single queued video to a specific date+time (drag/drop reschedule).
app.post('/api/schedule/reschedule', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const id = req.body?.id;
  const when = String(req.body?.when || '');
  if (!pageId || !id || !when) return res.status(400).json({ error: 'id, when and pageId required' });
  const target = new Date(when);
  if (isNaN(target.getTime())) return res.status(400).json({ error: 'Invalid date/time' });
  if (target.getTime() < Date.now() - 60000) return res.status(400).json({ error: 'Cannot schedule in the past' });
  const row = await getRowForPage(id, pageId);
  if (!row) return res.status(404).json({ error: 'Video not found on this page' });
  if (!['queued', 'failed'].includes(row.status)) return res.status(409).json({ error: `Cannot reschedule a ${row.status} video` });
  try {
    await pool.query(
      `update queue set scheduled_for = $1, status = 'queued', error = null where id = $2`,
      [target.toISOString(), id]
    );
    res.json({ ok: true });
  } catch (e) { failRoute(req, res, e, 500); }
});

// Bulk apply a schedule across all queued videos of a page: evenly spread them
// across the pattern, optionally within a campaign window (startDate..endDate).
app.post('/api/schedule/apply', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
  const s = await getSettings(pageId);
  const startDate = req.body?.startDate ? new Date(req.body.startDate) : null;
  const endDate = req.body?.endDate ? new Date(req.body.endDate) : null;
  if (startDate && isNaN(startDate.getTime())) return res.status(400).json({ error: 'Invalid start date' });
  if (endDate && isNaN(endDate.getTime())) return res.status(400).json({ error: 'Invalid end date' });
  if (startDate && endDate && endDate < startDate) return res.status(400).json({ error: 'End date must be after start date' });

  const { rows } = await pool.query(
    `select id from queue where user_id = $1 and page_id = $2 and status = 'queued'
     order by coalesce(scheduled_for, created_at)`,
    [LOCAL_USER, pageId]
  );
  if (!rows.length) return res.status(400).json({ error: 'No queued videos to schedule on this page' });

  const now = new Date();
  const capacity = capacityInRange(s, now, startDate, endDate);
  const times = planSchedule(s, rows.length, now, { startDate, endDate });
  if (!times.length) return res.status(400).json({ error: 'No available slots in the selected range' });

  const applied = Math.min(times.length, rows.length);
  for (let i = 0; i < applied; i++) {
    await pool.query('update queue set scheduled_for = $1, status = \'queued\', error = null where id = $2', [times[i].toISOString(), rows[i].id]);
  }
  res.json({
    ok: true,
    scheduled: applied,
    total: rows.length,
    overflow: rows.length - applied,
    capacity: Number.isFinite(capacity) ? capacity : null,
    firstAt: times[0].toISOString(),
    lastAt: times[applied - 1].toISOString(),
  });
  } catch (e) { failRoute(req, res, e, 500); }
});

async function budgetBlock(pageId = null) {
  const [u24, u1h] = await Promise.all([
    getUsage24h(pool, LOCAL_USER, Date.now(), pageId),
    getUsage1h(pool, LOCAL_USER, Date.now(), pageId),
  ]);
  if (u24.used >= u24.limit || u1h.used >= u1h.limit) {
    return {
      blocked: true,
      limits: { daily: u24, hourly: u1h },
      message: `Posting limit reached (${u24.limit}/24h, ${u1h.limit}/h) — remaining posts move to tomorrow`,
    };
  }
  return { blocked: false, limits: { daily: u24, hourly: u1h } };
}

async function getRowForPage(rowId, pageId) {
  const { rows } = await pool.query(
    'select * from queue where id = $1 and user_id = $2 and page_id = $3',
    [rowId, LOCAL_USER, pageId]
  );
  return rows[0] || null;
}

// A retry the user asked for is a new lease of life: the automatic budget restarts,
// otherwise a row that already burned its three attempts would park again on the
// very first manual try.
async function grantFreshAttempts(ids) {
  if (!ids.length) return;
  await pool.query(`update queue set attempts = 0, error = null where id = ANY($1::uuid[]) and user_id = $2`, [ids, LOCAL_USER]);
}

// Both manual-posting routes are the same job - "this row, now" - so they share their answer
// shape. A page that has had its own daily count gets 409 with the numbers on it, because the
// client has to be able to offer the override rather than print a wall of text; the account
// ceilings stay 429, because waiting is the only answer to those.
async function postRowNow(req, res, row) {
  const b = await budgetBlock(row.page_id);
  if (b.blocked) return res.status(429).json({ error: b.message, limits: b.limits });
  try {
    await grantFreshAttempts([row.id]);
    await postNow(row.id, { force: req.body?.force === true });
    res.json({ ok: true });
  } catch (e) {
    if (e.pageDailyCap) return res.status(409).json({ error: e.message, pageDailyCap: true, usedToday: e.usedToday, pageCap: e.pageCap });
    if (e.ipSpacing) return res.status(429).json({ error: e.message, ipSpacing: true, waitMs: e.waitMs });
    const code = (e.antiBurst || e.busy) ? 429 : e.message === 'Row is already being processed' ? 409 : 400;
    res.status(code).json({ error: e.message });
  }
}

app.post('/api/queue/:id/now', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const row = await getRowForPage(req.params.id, pageId);
  if (!row) return res.status(404).json({ error: 'Video not found on this page' });
  await postRowNow(req, res, row);
});

app.post('/api/queue/:id/retry', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const row = await getRowForPage(req.params.id, pageId);
  if (!row) return res.status(404).json({ error: 'Video not found on this page' });
  await postRowNow(req, res, row);
});

app.patch('/api/queue/:id/schedule', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const when = new Date(req.body?.scheduled_for);
  if (isNaN(when)) return res.status(400).json({ error: 'Bad time' });
  try {
    const { rowCount } = await pool.query(
      `update queue set scheduled_for = $3 where id = $1 and user_id = $2 and page_id = $4 and status in ('queued','failed')`,
      [req.params.id, LOCAL_USER, when.toISOString(), pageId]
    );
    if (!rowCount) return res.status(404).json({ error: 'Video not found on this page' });
    res.json({ ok: true });
  } catch (e) { failRoute(req, res, e, 500); }
});

// The door an owner actually uses: the caption box on a queue row saves here on blur. It used to
// write `caption` and nothing else, which left a person's own sentence sitting on a row with
// caption_source='', caption_grounded=false and the caption_reason of some earlier failed attempt -
// so the invariant "a caption says only what the model saw or the owner typed" could not be checked
// on the more travelled of the two owner doors. It now runs the same five-column statement as
// The free path to a caption an owner trusts. Everything above this line that writes a caption
// spends something: the provider bills a flat block of words per image, so on a small account
// the honest choice has been between guessing and paying. This route is neither. The app already
// decodes frames locally to ASK the model about them (frameExtract + the ffmpeg bundled in
// tools/bin), so the same frames shown to the owner instead cost nothing at all - no key, no
// network call, no token, no queue lock, and no schema change.
//
// It is deliberately read-only. What the owner types afterwards goes in through
// /caption-owner below, which is the same writer the queue's own box uses, so a caption chosen
// from a frame is stored as the owner's words (`caption_source='owner'`) and is never mistaken
// for something the AI checked.
//
// pageId is required and scoped in the query itself: an id alone must not become a way to read
// a frame from somebody else's page.
app.get('/api/queue/:id/frames', async (req, res) => {
  const pageId = String(req.query?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  const row = await getRowForPage(req.params.id, pageId);
  if (!row) return res.status(404).json({ error: 'Video not found on this page' });

  const { isRemote } = require('./mediaSource.cjs');
  const filePath = String(row.file_path || '');
  const remote = isRemote(filePath);
  if (!filePath) return res.json({ ok: false, reason: 'no-file', frames: [], note: 'This queue row does not say where its video is.' });
  // The 247-rows-without-files problem, made visible at the moment it matters. A row whose
  // bytes are not on this machine cannot be decoded by anything - free or paid - so say which
  // folder it is looking for rather than failing at the ffmpeg layer with a decoder error.
  if (!remote && !fs.existsSync(filePath)) {
    return res.json({
      ok: false, reason: 'missing-file', frames: [],
      note: `No video file at ${filePath}. It has to be back on this computer before anything can be done with it.`,
    });
  }

  const F = require('./frameExtract.cjs');
  const bins = F.locateBinaries({ env: process.env });
  const r = await F.extractFrames({
    ...bins,
    filePath,
    // The same folder the caption pass writes to and the retention pass prunes, keyed the same
    // way: viewing frames twice must not decode the clip twice, and must not start a second
    // pile of JPEGs nobody cleans up.
    dir: captionFramesDir(),
    key: row.file_hash || row.id,
  });
  if (!r.ok || !Array.isArray(r.files) || !r.files.length) {
    return res.json({ ok: false, reason: r.reason || 'no-frames', frames: [], note: r.note || 'No picture could be taken from that video.' });
  }
  const want = Math.max(1, Math.min(r.files.length, Number(req.query?.n) || r.files.length));
  res.json({
    ok: true, reason: '', frames: r.files.slice(0, want).map(f => ({ dataUrl: f.dataUrl, bytes: f.bytes })),
    // Stated because it is the point of the route: a frame viewed here is not a caption bought.
    costTokens: 0, source: remote ? 'storage' : 'local',
  });
});

// /caption-owner, through the same writer, with the same page scoping it has always had.
app.patch('/api/queue/:id/caption', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const caption = String(req.body?.caption || '').slice(0, 2200);
  try {
    const row = await getRowForPage(req.params.id, pageId);
    if (!row || !['queued', 'failed'].includes(row.status)) return res.status(404).json({ error: 'Video not found on this page' });
    const o = await writeCaptionOutcome(pool, row, ownerCaptionResult(caption), { userId: LOCAL_USER, pageId, warn: captionWarn });
    // A statement that could not run is an outage, not a missing row, and the two answers differ.
    if (o.writeError) return res.status(500).json({ error: 'Could not save the caption on this reel.' });
    // The row can still have gone between the read and the write; saying so beats showing a
    // saved- confirmation for a caption that landed nowhere.
    if (!o.rowCount) return res.status(404).json({ error: 'Video not found on this page' });
    res.json({ ok: true, caption: o.caption, caption_source: o.source, caption_grounded: o.grounded, caption_reason: o.reason });
  } catch (e) { failRoute(req, res, e, 500); }
});

// One clip, on request. Answers 200 even when the caption was refused: the reel still posts,
// and the queue shows why the caption is empty. A 4xx/5xx here would read as "the app broke",
// which is the opposite of what happened.
//
// `engine` is the row's own choice, and it is what lets one page have both buttons: `free` writes
// on this machine even on a page whose default is the paid model, and `ai` spends even on a page
// whose default is free. Without it the page's setting would decide what a deliberate press means.
app.post('/api/queue/:id/ai-caption', async (req, res) => {
  try {
    const pageId = String(req.body?.pageId || '');
    const row = await getRowForPage(req.params.id, pageId);
    if (!row || !['queued', 'failed'].includes(row.status)) return res.status(404).json({ error: 'Video not found on this page' });
    const r = await runCaption(row, pageId, DEFAULT_CAPTION_DEPS, {}, req.body?.engine);
    res.json({
      ok: r.ok === true,
      reason: r.ok ? '' : r.reason,
      detail: String(r.detail || ''),
      caption: r.caption || '',
      seen: r.seen || '',
      // Who wrote it, and what it cost. The toast cannot say "nothing was spent" without being
      // told that, and the row is the only place that knows which engine answered.
      source: String(r.source || ''),
      measured: r.measured === true,
      costTokens: r.costTokens === 0 ? 0 : null,
      // Scrubbed and capped where it is set, in captionCompose.cjs - the route is not the guard, so
      // a caller that pastes this into a toast cannot be handed a key a settings box swallowed.
      modelNote: String(r.modelNote || ''),
      // `saved` is the difference between "the gate accepted this caption" and "the row carries it":
      // a reel that left the queue mid-compose is answered truthfully rather than optimistically.
      saved: r.ok === true && r.rowCount > 0 && !r.writeError,
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// The owner's own words are always trusted - that is the point of asking instead of guessing.
// No gate, no provider, no ffmpeg: whoever watched the clip outranks whatever a model inferred
// from three frames of it. Marked 'owner' and grounded so the queue never shows it as a guess.
//
// The whole handler is inside the try, including the row read. It used to sit outside, which left
// this route's failure shape up to whatever the framework decided to do with a rejected read: a
// database that blinked answered the owner with its own message ("invalid input syntax for type
// uuid", "connection timed out") instead of one about their caption. Same answer as the sibling
// PATCH /caption route gets: 404 for a row that is not here, 500 with a sentence for a row the
// database could not be asked about.
app.post('/api/queue/:id/caption-owner', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  try {
    const row = await getRowForPage(req.params.id, pageId);
    if (!row) return res.status(404).json({ error: 'Video not found on this page' });
    const text = String(req.body?.text || '').trim().slice(0, 2200);
    if (!text) return res.status(400).json({ error: 'Type one line about the clip first.' });
    // The same writer the caption box uses, so "the owner typed this" is one fact with one shape and
    // not two statements that can drift apart on the next edit.
    const o = await writeCaptionOutcome(pool, row, ownerCaptionResult(text), { userId: LOCAL_USER, pageId, warn: captionWarn });
    if (o.writeError) return res.status(500).json({ error: 'Could not save the caption on this reel.' });
    // A row that moved out of the queue between the read and the write is not captioned, and the
    // owner is told rather than shown a saved- confirmation for a caption that went nowhere.
    if (!o.rowCount) return res.status(404).json({ error: 'Video not found on this page' });
    res.json({ ok: true, caption: o.caption });
  } catch (e) {
    logError('caption-owner failed', { row: req.params.id, error: e.message });
    if (!res.headersSent) res.status(500).json({ error: 'Could not save the caption on this reel.' });
  }
});

// The free writer across a whole page, as a job rather than a request.
//
// Measured on the owner's own 87-second clip: 0.7s to decode the frames, 4.0s to measure them and
// 0.9s to read the text off them - about 5.6 seconds a row. A folder of 249 is therefore ~23 minutes
// of local work, which is not something anybody can ask their browser to wait on; and it is all CPU
// on a four-core laptop, so running two at once would only make both slower. One job, one page,
// cancellable, writing rows as it goes so the queue visibly fills up.
const freeBatch = {
  running: false, stopping: false, stopped: false, pageId: '',
  total: 0, done: 0, written: 0, refused: 0, lastReason: '', startedAt: 0, finishedAt: 0,
};
const FREE_BATCH_GAP_MS = 200;
const FREE_BATCH_SCAN_CAP = 1000;

async function freeBatchRemaining(pageId) {
  const { rows } = await pool.query(
    `select count(*)::int n from queue where user_id = $1 and page_id = $2 and status in ('queued','failed')
       and btrim(coalesce(caption, '')) = ''`,
    [LOCAL_USER, pageId]).catch(() => ({ rows: [{ n: 0 }] }));
  return Number(rows[0]?.n || 0);
}

async function runFreeBatch(pageId) {
  freeBatch.running = true; freeBatch.stopping = false; freeBatch.stopped = false;
  freeBatch.pageId = pageId; freeBatch.done = 0; freeBatch.written = 0;
  freeBatch.refused = 0; freeBatch.lastReason = ''; freeBatch.startedAt = Date.now();
  try {
    const s = await getSettings(pageId);
    for (let i = 0; i < FREE_BATCH_SCAN_CAP; i++) {
      if (freeBatch.stopping) break;
      // One row at a time, and re-queried each loop: the queue is being edited by a person who is
      // watching this happen, and a snapshot taken at the start would go stale mid-run.
      const { rows } = await pool.query(
        `select * from queue where user_id = $1 and page_id = $2 and status in ('queued','failed')
           and btrim(coalesce(caption, '')) = '' order by created_at limit 1`,
        [LOCAL_USER, pageId]);
      if (!rows.length) break;
      const targets = freeCaptionTargets(rows, s);
      if (!targets.length) break;
      const r = await runCaption(targets[0], pageId, DEFAULT_CAPTION_DEPS, {}, 'free');
      freeBatch.done++;
      if (r.ok && r.caption) freeBatch.written++;
      else { freeBatch.refused++; freeBatch.lastReason = r.reason || 'not-grounded'; }
      await new Promise((res) => setTimeout(res, FREE_BATCH_GAP_MS));
    }
  } catch (e) {
    freeBatch.lastReason = 'job-error';
    logWarn('caption-free-all job failed', { page: pageId, error: String(e && e.message || e).slice(0, 200) });
  } finally {
    freeBatch.stopped = freeBatch.stopping;
    freeBatch.stopping = false;
    freeBatch.running = false;
    freeBatch.finishedAt = Date.now();
  }
}

app.post('/api/queue/caption-free-all', async (req, res) => {
  try {
    const pageId = String(req.body?.pageId || '');
    if (!pageId) return res.status(400).json({ error: 'pageId required' });
    const s = await getSettings(pageId);
    if (captionMode(s) !== 'local') {
      return res.status(400).json({ error: 'This page is not set to "On this PC", so there is nothing free to write. Change the caption mode in Settings, or use the AI button.' });
    }
    if (freeBatch.running) {
      return res.status(409).json({ error: `A free-caption run is already running on ${freeBatch.pageId === pageId ? 'this page' : 'another page'} — ${freeBatch.done} done so far.`, running: true });
    }
    const total = await freeBatchRemaining(pageId);
    freeBatch.total = total;
    // Started and answered before the work: the queue polls the status route, and the rows arrive
    // one by one in front of the owner. Nothing here can stop a post, and nothing waits on this.
    runFreeBatch(pageId).catch(() => {});
    res.status(202).json({ ok: true, started: true, total, source: 'local', costTokens: 0 });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/queue/caption-free-all', async (req, res) => {
  const pageId = String(req.query?.pageId || freeBatch.pageId || '');
  const remaining = pageId && !freeBatch.running ? await freeBatchRemaining(pageId) : null;
  res.json({
    ok: true,
    running: freeBatch.running,
    stopping: freeBatch.stopping,
    stopped: freeBatch.stopped,
    pageId: freeBatch.pageId,
    total: freeBatch.total,
    done: freeBatch.done,
    written: freeBatch.written,
    refused: freeBatch.refused,
    lastReason: freeBatch.lastReason,
    remaining: remaining === null ? await freeBatchRemaining(pageId) : remaining,
    elapsedMs: freeBatch.startedAt ? (freeBatch.finishedAt || Date.now()) - freeBatch.startedAt : 0,
  });
});

app.post('/api/queue/caption-free-all/stop', async (req, res) => {
  // The request asks; the loop notices between rows. It is not abandoned mid-ffmpeg, because a row
  // that was started must finish or be answered, never left half-written.
  const wasRunning = freeBatch.running;
  if (wasRunning) freeBatch.stopping = true;
  res.json({ ok: true, stopping: wasRunning, running: freeBatch.running });
});

// Every caption this page is missing, in order, under one run budget.
app.post('/api/queue/ai-caption-all', async (req, res) => {
  try {
    const pageId = String(req.body?.pageId || '');
    const regenerate = req.body?.regenerate === true;
    if (!pageId) return res.status(400).json({ error: 'pageId required' });
    const s = await getSettings(pageId);
    if (!s.ai_api_key) return res.status(400).json({ error: 'AI API key not set — add your Groq API key in Settings' });
    const { rows } = await pool.query(
      `select * from queue where user_id = $1 and page_id = $2 and status in ('queued','failed')${regenerate ? '' : ` and caption = ''`} order by created_at`,
      [LOCAL_USER, pageId]
    );
    const report = await captionRows(rows, pageId);
    // `generated`/`failed`/`total` are what the toast reads today and they keep their meaning:
    // `failed` stays a COUNT, because `showToast(\`AI: ${r.generated} generated, ${r.failed}
    // failed\`)` would print [object Object] for an array. The per-row detail is new, next to it,
    // so the queue can say WHICH clip and WHY instead of "7 failed".
    if (report.failed.length) logWarn('ai-caption-all finished with refusals', { page: pageId, failed: report.failed.length, refused: report.refused, ms: report.ms });
    res.json({
      ok: true,
      generated: report.grounded,
      failed: report.failed.length,
      total: rows.length,
      grounded: report.grounded,
      refused: report.refused,
      results: report.failed,
      ms: report.ms,
      error: report.failed.length ? `${report.failed.length} refused, first: ${report.failed[0].reason}` : undefined,
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/queue/:id', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  const deleteSource = req.query.deleteSource === '1' || req.query.deleteSource === 'true';
  try {
    const result = await deleteQueuedVideo(pool, {
      id: req.params.id,
      userId: LOCAL_USER,
      pageId,
      deleteSource,
      uploadRoot: UPLOAD_ROOT,
      store: STORE,
    });
    if (!result.deleted) return res.status(404).json({ error: 'Video not found on this page (it may already be posted or was removed)' });
    res.json({ ok: true, ...result });
  } catch (e) { failRoute(req, res, e, 500); }
});

// Undo delete suppression for a page: forget deleted hashes so that folder
// re-load / auto-sync can bring those videos back into the queue.
app.post('/api/queue/clear-deleted', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const { rowCount } = await pool.query(
      `delete from deleted_log where user_id = $1 and page_id = $2`,
      [LOCAL_USER, pageId]
    );
    res.json({ ok: true, cleared: rowCount });
  } catch (e) { failRoute(req, res, e, 500); }
});

// Remove all already-posted rows for a page. Their hash stays in posted_log so
// the same content is never re-imported. Source files only go when the page has
// delete_after_post enabled — files under uploads/ are app copies and always go.
app.post('/api/queue/clear-posted', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const settings = await getSettings(pageId);
    const result = await clearPostedVideos(pool, {
      userId: LOCAL_USER,
      pageId,
      deleteAfterPost: settings.delete_after_post,
      uploadRoot: UPLOAD_ROOT,
      store: STORE,
    });
    res.json({ ok: true, ...result });
  } catch (e) { failRoute(req, res, e, 500); }
});

// ---------- Phase 2: Queue search, filters and stats ----------

app.get('/api/queue/search', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  const status = String(req.query.status || '');
  const search = String(req.query.search || '').trim();
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  const limit = Math.min(500, Number(req.query.limit) || 200);
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const params = [LOCAL_USER, pageId];
    const where = ['user_id = $1', 'page_id = $2'];
    if (status) { const i = params.length + 1; where.push(`status = $${i}`); params.push(status); }
    if (search) { const i = params.length + 1; where.push(`(file_name ilike $${i} or caption ilike $${i})`); params.push(`%${search}%`); }
    if (from) { const i = params.length + 1; where.push(`created_at >= $${i}`); params.push(from.toISOString()); }
    if (to) { const i = params.length + 1; where.push(`created_at <= $${i}`); params.push(to.toISOString()); }
    const { rows } = await pool.query(
      `select * from queue where ${where.join(' and ')} order by created_at desc limit $${params.length + 1}`,
      [...params, limit]
    );
    res.json({ rows: withEvidenceFlags(rows) });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/queue/stats', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const { rows } = await pool.query(
      `select status, count(*) as count, coalesce(sum(file_size),0) as total_size
       from queue where user_id = $1 and page_id = $2 group by status`,
      [LOCAL_USER, pageId]
    );
    const stats = { queued: 0, processing: 0, posted: 0, failed: 0, duplicate: 0, total: 0, totalSize: 0 };
    for (const r of rows) {
      stats[r.status] = Number(r.count);
      stats.total += Number(r.count);
      stats.totalSize += Number(r.total_size || 0);
    }
    res.json(stats);
  } catch (e) { failRoute(req, res, e, 500); }
});

app.post('/api/queue/bulk-action', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const action = String(req.body?.action || '');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  if (!ids.length) return res.status(400).json({ error: 'ids required' });
  try {
    if (action === 'retry') {
      const eligible = await pool.query(`select id from queue where id = ANY($1::uuid[]) and user_id = $2 and page_id = $3 and status in ('failed','queued')`, [ids, LOCAL_USER, pageId]);
      for (const r of eligible.rows) {
        await pool.query(`update queue set status = 'queued', error = null, attempts = 0, started_at = null where id = $1`, [r.id]);
      }
      return res.json({ ok: true, retried: eligible.rowCount });
    }
    if (action === 'cancel') {
      const { rows } = await pool.query(`delete from queue where id = ANY($1::uuid[]) and user_id = $2 and page_id = $3 and status in ('queued','failed','duplicate') returning id, file_path, storage_kind, storage_ref`, [ids, LOCAL_USER, pageId]);
      // A raw delete removed the row but left the Cloudinary asset billed forever.
      // Use the same cleanup as a single delete, including reporting what could not
      // be reclaimed so the failure is visible in the log.
      const cleanup = await removeSourceFiles(rows, UPLOAD_ROOT, false, STORE);
      if (cleanup.orphaned || cleanup.failed) {
        logWarn('[CLEANUP] bulk cancel left assets behind', { orphaned: cleanup.orphaned, failed: cleanup.failed, pageId });
      }
      return res.json({ ok: true, deleted: rows.length, storageRemoved: cleanup.removed, storageFailed: cleanup.failed + cleanup.orphaned });
    }
    if (action === 'reschedule') {
      const when = req.body?.when ? new Date(req.body.when) : null;
      if (!when || isNaN(when.getTime())) return res.status(400).json({ error: 'Invalid date/time' });
      const { rowCount } = await pool.query(`update queue set scheduled_for = $1, status = 'queued', error = null, attempts = 0 where id = ANY($2::uuid[]) and user_id = $3 and page_id = $4 and status in ('queued','failed')`, [when.toISOString(), ids, LOCAL_USER, pageId]);
      return res.json({ ok: true, rescheduled: rowCount });
    }
    res.status(400).json({ error: 'Unsupported bulk action' });
  } catch (e) { failRoute(req, res, e, 500); }
});

// ---------- Phase 2: Reports & analytics ----------

// "When did something last happen to this row." Failed rows never get a
// posted_at, and started_at is nulled on success, so all three are needed.
// Both report endpoints window on this so their success rates describe the
// same set of videos — the Reports page shows the two side by side.
const ACTIVITY_AT = `coalesce(posted_at, started_at, created_at)`;

app.get('/api/reports/summary', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  const range = String(req.query.range || '7d');
  const days = range === '14d' ? 14 : range === '30d' ? 30 : range === '90d' ? 90 : 7;
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const { rows } = await pool.query(
      `select status, count(*) as count, coalesce(sum(file_size),0) as total_size, max(posted_at) as last_posted_at
       from queue where user_id = $1 and page_id = $2 and ${ACTIVITY_AT} >= $3 group by status`,
      [LOCAL_USER, pageId, since]
    );
    const summary = { days, posted: 0, failed: 0, queued: 0, processing: 0, duplicate: 0, totalSize: 0, successRate: 0, lastPostedAt: null };
    for (const r of rows) {
      summary[r.status] = Number(r.count);
      summary.totalSize += Number(r.total_size || 0);
      if (r.status === 'posted' && r.last_posted_at && (!summary.lastPostedAt || new Date(r.last_posted_at) > new Date(summary.lastPostedAt))) summary.lastPostedAt = r.last_posted_at;
    }
    const total = summary.posted + summary.failed;
    summary.successRate = total ? Math.round((summary.posted / total) * 100) : 0;
    res.json(summary);
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/reports/analytics', async (req, res) => {
  const pageId = String(req.query.pageId || '');
  const days = Math.min(90, Math.max(7, Number(req.query.days) || 30));
  if (!pageId) return res.status(400).json({ error: 'pageId required' });
  try {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // Windowing on posted_at alone silently dropped every failed row — failures
    // never set it — so failedCount was always 0, successRate always 100% and
    // the Top Errors panel could never show anything.
    const { rows } = await pool.query(
      `select posted_at, ${ACTIVITY_AT} as activity_at, status, file_name, caption, error
       from queue where user_id = $1 and page_id = $2 and status in ('posted','failed') and ${ACTIVITY_AT} >= $3
       order by ${ACTIVITY_AT} asc`,
      [LOCAL_USER, pageId, since.toISOString()]
    );
    const byHour = new Array(24).fill(0);
    const byDow = new Array(7).fill(0);
    const errors = [];
    let postedCount = 0;
    let failedCount = 0;
    for (const r of rows) {
      if (r.status === 'posted') {
        postedCount++;
        const d = new Date(r.posted_at);
        byHour[d.getHours()] += 1;
        byDow[d.getDay()] += 1;
      } else {
        failedCount++;
        if (r.error) errors.push({ time: r.activity_at, file: r.file_name, error: String(r.error).slice(0, 200) });
      }
    }
    const bestHour = byHour.indexOf(Math.max(...byHour));
    const bestDow = byDow.indexOf(Math.max(...byDow));
    const daysArr = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    res.json({ days, postedCount, failedCount, successRate: postedCount + failedCount ? Math.round((postedCount / (postedCount + failedCount)) * 100) : 0, bestHour, bestDowLabel: daysArr[bestDow], byHour, byDow, topErrors: errors.slice(0, 50) });
  } catch (e) { failRoute(req, res, e, 500); }
});

// ---------- Phase 2: Notifications ----------

app.get('/api/notifications/settings', async (req, res) => {
  try {
    const { rows } = await pool.query('select * from notification_settings where user_id = $1', [LOCAL_USER]);
    const settings = rows[0] || { user_id: LOCAL_USER };
    res.json(settings);
  } catch (e) { failRoute(req, res, e, 500); }
});

app.post('/api/notifications/settings', async (req, res) => {
  const b = req.body || {};
  try {
    await pool.query(
      `insert into notification_settings (user_id, discord_webhook, slack_webhook, telegram_bot_token, telegram_chat_id, notify_on_success, notify_on_failure, notify_on_rate_limit, notify_on_summary)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (user_id) do update set
         discord_webhook = excluded.discord_webhook,
         slack_webhook = excluded.slack_webhook,
         telegram_bot_token = excluded.telegram_bot_token,
         telegram_chat_id = excluded.telegram_chat_id,
         notify_on_success = excluded.notify_on_success,
         notify_on_failure = excluded.notify_on_failure,
         notify_on_rate_limit = excluded.notify_on_rate_limit,
         notify_on_summary = excluded.notify_on_summary,
         updated_at = now()`,
      [LOCAL_USER, String(b.discord_webhook || ''), String(b.slack_webhook || ''), String(b.telegram_bot_token || ''), String(b.telegram_chat_id || ''), !!b.notify_on_success, !!b.notify_on_failure, !!b.notify_on_rate_limit, !!b.notify_on_summary]
    );
    res.json({ ok: true });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.get('/api/notifications/log', async (req, res) => {
  try {
    const { rows } = await pool.query('select * from webhook_log where user_id = $1 order by sent_at desc limit 100', [LOCAL_USER]);
    res.json({ rows });
  } catch (e) { failRoute(req, res, e, 500); }
});

app.post('/api/notifications/send-test', async (req, res) => {
  try {
    await notifyChannels('Easy FB Poster', 'Test notification from FB Poster');
    res.json({ ok: true });
  } catch (e) { failRoute(req, res, e, 500); }
});

// ---------- Manual upload (dropzone fallback) ----------

// A batch upload used to be bounded only by multer's per-file limit: 200 files of 500 MB
// each, straight onto the same volume as the database. On a 100 GB VPS that is a full
// disk, a dead Postgres and a queue of rows pointing at half-written files. These are
// the guard rails, all overridable from the environment.
function intEnv(name, fallback) {
  const n = Number(String(process.env[name] || '').trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const MAX_UPLOAD_FILES = intEnv('MAX_UPLOAD_FILES', 100);
const MAX_UPLOAD_FILE_BYTES = intEnv('MAX_UPLOAD_FILE_MB', 500) * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = intEnv('MAX_UPLOAD_TOTAL_MB', 4096) * 1024 * 1024;
const MIN_FREE_DISK_BYTES = intEnv('MIN_FREE_DISK_MB', 2048) * 1024 * 1024;

function diskFreeBytes(dir) {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); }
  catch { return Infinity; }
}

function uploadRefusal(message, status, code) {
  const e = new Error(message); e.statusCode = status; e.code = code; return e;
}

// `bytes` is the space this request is about to consume. After multer has already written
// the files, pass 0: the bytes are gone from the free count by then, and subtracting them
// twice is how a valid 4 GB batch gets deleted right after it lands.
function requireUploadRoom(bytes = 0) {
  const free = diskFreeBytes(UPLOAD_ROOT);
  if (Number.isFinite(free) && free - bytes < MIN_FREE_DISK_BYTES) {
    const need = bytes > 0 ? `${Math.round(bytes / 1048576)} MB needed, ` : '';
    throw uploadRefusal(`Not enough disk space: ${Math.round(free / 1048576)} MB free, ${need}${Math.round(MIN_FREE_DISK_BYTES / 1048576)} MB kept in reserve.`, 507, 'INSUFFICIENT_STORAGE');
  }
}

// Content-Length is checked before a byte is written, so an oversized batch is refused
// without filling the volume first. The real sizes are checked again after multer.
function preflightUpload(req, res, next) {
  try {
    const declared = Number(req.headers['content-length'] || 0);
    if (!Number.isFinite(declared) || declared < 0) throw uploadRefusal('Invalid Content-Length', 400, 'BAD_UPLOAD');
    if (declared > MAX_UPLOAD_TOTAL_BYTES) {
      throw uploadRefusal(`Upload is ${Math.round(declared / 1048576)} MB; the limit is ${Math.round(MAX_UPLOAD_TOTAL_BYTES / 1048576)} MB.`, 413, 'UPLOAD_TOO_LARGE');
    }
    requireUploadRoom(declared);
    next();
  } catch (e) { res.status(e.statusCode || 500).json({ error: e.message, code: e.code || 'UPLOAD_REFUSED' }); }
}

function discardStaged(files) {
  for (const f of files || []) { try { fs.unlink(f.path, () => {}); } catch { /* already gone */ } }
}


const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_ROOT),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`),
});
const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_FILE_BYTES, files: MAX_UPLOAD_FILES + 1 } });

app.post('/api/upload', preflightUpload, upload.fields([{ name: 'files', maxCount: MAX_UPLOAD_FILES }, { name: 'metadata', maxCount: 1 }]), async (req, res) => {
  const staged = (req.files && req.files.files) || [];
  const totalBytes = staged.reduce((n, f) => n + Number(f.size || 0), 0);
  try {
    if (staged.length > MAX_UPLOAD_FILES) {
      throw uploadRefusal(`Too many files: ${staged.length}. The limit is ${MAX_UPLOAD_FILES} per upload.`, 413, 'TOO_MANY_FILES');
    }
    if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      throw uploadRefusal(`Batch is ${Math.round(totalBytes / 1048576)} MB; the limit is ${Math.round(MAX_UPLOAD_TOTAL_BYTES / 1048576)} MB.`, 413, 'UPLOAD_TOO_LARGE');
    }
    // Already on disk: only the reserve has to survive now.
    requireUploadRoom();
  } catch (e) {
    discardStaged([...staged, ...(req.files?.metadata || [])]);
    return res.status(e.statusCode || 500).json({ error: e.message, code: e.code || 'UPLOAD_REFUSED' });
  }
  const pageId = String(req.body?.pageId || '');
  const page = await validPageId(pageId);
  if (!page) {
    // Multer has already written the bytes; without this they stay forever.
    discardStaged(Object.values(req.files || {}).flat());
    return res.status(400).json({ error: 'Invalid page — connect Facebook first' });
  }
  const uploaded = (req.files?.files || []);
  const files = uploaded.filter(f => /\.mp4$/i.test(f.originalname));
  const skipped = uploaded.filter(f => !/\.mp4$/i.test(f.originalname)).map(f => f.originalname);
  // Non-mp4 files are stored to disk by multer but never queued — remove them so
  // the uploads folder doesn't leak junk. The metadata file is cleaned up below.
  for (const f of uploaded) {
    if (!/\.mp4$/i.test(f.originalname)) fs.unlink(f.path, () => {});
  }
  let captionMap = {};
  let contextMap = {};
  const metaFile = req.files?.metadata?.[0];
  const metaText = metaFile ? fs.readFileSync(metaFile.path, 'utf8') : String(req.body.metadata || '');
  try {
    const parsed = parseMetaMap(metaText);
    for (const [k, v] of Object.entries(parsed)) {
      if (v.caption) captionMap[k] = v.caption;
      if (v.context) contextMap[k] = v.context;
    }
  } catch { /* ignore */ }
  if (metaFile) fs.unlink(metaFile.path, () => {});
  // The bucket's free allowance is a hard ceiling, not a rounding error. Checked while the
  // batch is still staged on local disk, so nothing is billed for a video that would only
  // be deleted again, and the refusal names the number instead of a provider invoice.
  if (STORAGE_QUOTA_BYTES > 0) {
    const used = await remoteUsage({ fresh: true });
    const incoming = files.reduce((n, f) => n + Number(f.size || 0), 0);
    if (!fitsQuota({ used: used.bytes, quota: STORAGE_QUOTA_BYTES, incoming })) {
      discardStaged([...staged, ...(req.files?.metadata || [])]);
      const refusal = quotaRefusal({ used: used.bytes, quota: STORAGE_QUOTA_BYTES, incoming });
      return res.status(507).json({ error: refusal.message, code: refusal.code });
    }
  }
  const queued = [], duplicates = [];
  for (const f of files) {
    const hash = await hashFile(f.path);
    const key = f.originalname;
    const caption = String(captionMap[key] || captionMap[key.toLowerCase()] || '').slice(0, 2200);
    const metaContext = String(contextMap[key] || contextMap[key.toLowerCase()] || '').slice(0, 2000);
    // Where the bytes go from here. On a desktop this is the multer path and nothing else
    // happens; hosted, the same file is pushed to storage and the row points at the URL,
    // because the container's own disk is gone by the next deploy.
    let target = { path: f.path, kind: 'file', ref: '' };
    // Disk storage is the desktop behaviour: multer already wrote the bytes where they
    // live, so the row points at the staged path and nothing is copied or moved.
    if (STORE && STORE.kind !== 'local') {
      try {
        const up = await STORE.upload(f.path, { folder: `fb-poster/${LOCAL_USER}/${pageId}` });
        target = { path: up.url, kind: STORE.kind, ref: up.ref };
      } catch (e) {
        fs.unlink(f.path, () => {});
        return failRoute(req, res, Object.assign(new Error(`The video could not be stored: ${e.message}`), { httpStatus: 502 }), 502);
      }
    }
    try {
      const { rows } = await pool.query(
        `insert into queue (user_id, file_path, file_name, file_hash, caption, file_size, page_id, meta_context, storage_kind, storage_ref)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [LOCAL_USER, target.path, f.originalname, hash, caption, f.size, pageId, metaContext, target.kind, target.ref]
      );
      queued.push(rows[0].id);
    } catch (e) {
      if (e.code === '23505') {
        duplicates.push(f.originalname);
        // A duplicate in this mode means the bytes were just uploaded and are already
        // orphaned. Leaving them is how a storage bill grows one clip at a time.
        if (target.ref) await STORE.delete(target.ref).catch(() => {});
        fs.unlink(f.path, () => {});
      }
      else return failRoute(req, res, e, 500);
    }
    // The staged copy has served its purpose once the asset is stored.
    if (target.ref) fs.unlink(f.path, () => {});
  }
  // The bucket changed: the next report should list it rather than trust a cached total.
  remoteUsageCache = { at: 0, value: null };
  const s = await getSettings(pageId);
  let scheduled = 0;
  if (s.auto_schedule && queued.length) {
    const times = await planTimesForPage(s, pageId, queued.length);
    for (let i = 0; i < queued.length; i++) {
      if (times[i]) await pool.query('update queue set scheduled_for = $2 where id = $1', [queued[i], times[i].toISOString()]);
    }
    scheduled = Math.min(queued.length, times.length);
  }
  res.json({ queued: queued.length, duplicates: duplicates.length, skipped: skipped.length, scheduled });
});

// ---------- Thumbnail (resolve file path from DB only) ----------

app.get('/uploads/:id', async (req, res) => {
  const m = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(req.params.id);
  if (!m) return res.status(400).json({ error: 'Bad id' });
  // Scoped like every other queue query: the id alone would stream any row's
  // file_path, including a source video living outside uploads/.
  const { rows } = await pool.query('select file_path, storage_kind from queue where id = $1 and user_id = $2', [req.params.id, LOCAL_USER]);
  if (!rows.length || !rows[0].file_path) return res.status(404).json({ error: 'Not found' });
  // A stored asset is not on this machine, so sending it would 404 the thumbnail and the
  // modal both. The browser already knows how to range-request a video URL, and the URL
  // came out of our own insert - still checked, because "our own column" is a promise about
  // the writer, not about the data.
  if (rows[0].storage_kind !== 'file') {
    const u = String(rows[0].file_path);
    if (!/^https:\/\//i.test(u)) return res.status(409).json({ error: 'Stored video has no fetchable url', code: 'STORAGE_URL_UNUSABLE' });
    return res.redirect(302, u);
  }
  res.sendFile(rows[0].file_path, err => { if (err && !res.headersSent) res.status(404).json({ error: 'File missing' }); });
});

function adminOnly(req, res, next) {
  // Fail closed: an unset key must never mean "open", and there is no header
  // value that can match an empty string.
  if (!ADMIN_API_KEY) return res.status(503).json({ error: 'Admin routes are disabled — set ADMIN_API_KEY in .env' });
  const key = String(req.headers['x-admin-key'] || '');
  if (key !== ADMIN_API_KEY) return res.status(403).json({ error: 'Forbidden' });
  next();
}

app.post('/api/admin/backup', adminOnly, async (req, res) => {
  try {
    const pgDump = process.env.PG_DUMP || 'pg_dump';
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outFile = path.join(BACKUP_ROOT, `fb_poster-${timestamp}.sql`);
    // pgDumpArgs follows DATABASE_URL when that is how the app is configured. Building
    // the connection from PG_* defaults here is how a hosted backup silently dumped a
    // local database that did not exist.
    const child = require('child_process').spawnSync(pgDump, pgDumpArgs(outFile), {
      env: pgDumpEnv(),
      stdio: 'pipe',
      windowsHide: true,
    });
    if (child.error) {
      return res.status(503).json({ error: `pg_dump could not be started (${child.error.code || child.error.message}). Install the PostgreSQL client or set PG_DUMP.` });
    }
    if (child.status !== 0) {
      const msg = (child.stderr && child.stderr.toString()) || 'pg_dump failed';
      return res.status(500).json({ error: msg.slice(0, 1000) });
    }
    const stat = fs.statSync(outFile);
    res.json({ ok: true, file: path.basename(outFile), size: stat.size, path: outFile });
  } catch (e) {
    failRoute(req, res, e, 500);
  }
});

app.get('/api/admin/backups', adminOnly, (req, res) => {
  try {
    const files = fs.readdirSync(BACKUP_ROOT)
      .filter(f => f.endsWith('.sql'))
      .map(f => {
        const p = path.join(BACKUP_ROOT, f);
        return { file: f, size: fs.statSync(p).size, mtime: fs.statSync(p).mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    res.json({ ok: true, backups: files });
  } catch (e) {
    failRoute(req, res, e, 500);
  }
});

app.post('/api/admin/restore', adminOnly, async (req, res) => {
  try {
    const { file } = req.body || {};
    if (!file) return res.status(400).json({ error: 'file required' });
    // basename only — this path is handed to `psql -f`, so a traversal would
    // execute an arbitrary SQL file against the live database.
    const src = path.join(BACKUP_ROOT, path.basename(String(file)));
    if (!fs.existsSync(src)) return res.status(404).json({ error: 'backup not found' });
    const psql = process.env.PG_PSQL || 'psql';
    const child = require('child_process').spawnSync(psql, psqlArgs(src), {
      env: pgDumpEnv(),
      stdio: 'pipe',
      windowsHide: true,
    });
    if (child.error) {
      return res.status(503).json({ error: `psql could not be started (${child.error.code || child.error.message}). Install the PostgreSQL client or set PG_PSQL.` });
    }
    if (child.status !== 0) {
      const msg = (child.stderr && child.stderr.toString()) || 'psql restore failed';
      return res.status(500).json({ error: msg.slice(0, 1000) });
    }
    res.json({ ok: true, restored: file });
  } catch (e) {
    failRoute(req, res, e, 500);
  }
});

// ---------- Static + start ----------

app.use((req, res, next) => {
  if (/\.(js|css|html)$/i.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// Final error-handling middleware. Catches synchronous throws, multer errors
// (e.g. file too large), and anything forwarded via next(err) so the server
// never leaks a stack trace or hangs a request.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.statusCode || err.httpStatus || err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  const code = err.code || (status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR');
  logError('HTTP error', { status, code, method: req.method, path: req.path, message: err.message, stack: process.env.NODE_ENV === 'development' ? err.stack : undefined });
  // Same rule as failRoute: a public bind never returns a driver, SQL or filesystem
  // message. 4xx messages are the app's own wording and stay useful.
  const message = PUBLIC_BIND && status >= 500
    ? 'Server error. Check the application log.'
    : (err.message || 'Internal server error');
  res.status(status).json({ error: message, code });
});

// APP_ENV picks the default (production 8081, development 8099); an explicit PORT in
// .env or the process environment still wins, so the installed copy is untouched.
const PORT = RUNTIME_PORT;
// One switch stops every loop that acts on its own: scheduling, the token monitor,
// folder auto-sync, retention and the power watcher.
const AUTOMATION_OFF = ['0', 'false', 'off', 'no'].includes(String(process.env.FBPOSTER_AUTOMATION || '1').trim().toLowerCase());
// The scheduler posts one video at a time and the duplicate shields are all
// in-process, so a second instance against the same database could post the same
// reel twice. Port collision used to be the only guard, and it disappears the
// moment someone sets a different PORT.
let instanceLock = null;

init().then(async () => {
  const { rows } = await pool.query('select current_database() as db');
  instanceLock = await acquireInstanceLock(rows[0].db);
  if (!instanceLock.acquired) {
    // A hosted platform overlaps the old and the new container for the length of a
    // deploy, so the old one still holds this lock while the new one boots. Exiting
    // here would fail every rollout - and the health check that would stop the old
    // container can never pass. Desktop installs keep the hard refusal: one PC, one
    // copy, and no way for a second window to post the same reel twice.
    if (!HOSTED) {
      console.error('[FB-POSTER] Another FB Poster is already using this database (' + rows[0].db + ').');
      console.error('[FB-POSTER] Close that one first - running two would post the same video twice.');
      await pool.end().catch(() => {});
      process.exit(3);
    }
    console.warn('[FB-POSTER] Another instance still holds the database lock (' + rows[0].db + '); starting anyway because the host runs one container per service.');
  }
  console.log('[FB-POSTER] DB init OK, starting HTTP server...');
  console.log(`[FB-POSTER] APP_ENV=${APP_ENV}  DB=${rows[0].db}  PORT=${PORT}  v${APP_VERSION} (${APP_CHANNEL})`);
  // Refuse before listening, not after: an instance that comes up open for the few
  // seconds it takes someone to notice is still an instance that was open.
  if (PUBLIC_OPEN) {
    console.error('[FB-POSTER] REFUSING TO START: bound to ' + HOST + ' with no PUBLIC_PASSWORD set.');
    console.error('[FB-POSTER] Every route here posts to Facebook, deletes and edits settings, and none of them');
    console.error('[FB-POSTER] has a login - that is safe on 127.0.0.1 and not safe anywhere else.');
    console.error('[FB-POSTER] Set PUBLIC_PASSWORD (and PUBLIC_USER, default "admin") to run this hosted.');
    await pool.end().catch(() => {});
    process.exit(4);
  }
  // Exit 5, not 4: a missing password and an unusable store are different mistakes.
  // Hosted mode without Cloudinary is a config error caught here, before the socket is
  // bound, so a restart loop never serves uploads that would vanish on the next deploy.
  if (STORAGE_PROBLEM) {
    console.error('[FB-POSTER] REFUSING TO START: ' + STORAGE_PROBLEM);
    console.error('[FB-POSTER] The store cannot be built, and the first upload is the worst moment to discover it.');
    await pool.end().catch(() => {});
    process.exit(5);
  }
  if (HOSTED && ALLOW_FOLDER) {
    console.warn('[FB-POSTER] folder import is ON (FBPOSTER_ALLOW_FOLDER=1): paths are read on this VM, not on your desktop.');
  }
  console.log(`[FB-POSTER] storage=${STORE ? STORE.kind : 'unavailable'}`);
  // After listen, and asynchronous: a dump must never hold the socket closed or the
  // event loop busy. It self-gates to one run per 24 h, so restarts do not spam dumps.
  autoBackup().catch((e) => logWarn('Auto-backup could not start', { error: e.message }));
  httpServer = app.listen(PORT, HOST, () => {
    console.log(`[FB-POSTER] listening on http://127.0.0.1:${PORT}  (bound to ${HOST})`);
    if (PUBLIC_BIND) {
      console.warn(`[FB-POSTER] hosted mode: every route except /health, /ready, /privacy and /terms needs basic auth as "${PUBLIC_USER}".`);
    }
    console.log('[FB-POSTER] Starting scheduler...');
    if (AUTOMATION_OFF) {
      // Route-level tests exercise the HTTP surface without scheduling a reel or
      // nagging over a live token. An operator can use the same switch to open the
      // app and look at things.
      console.warn('[FB-POSTER] FBPOSTER_AUTOMATION=0 — nothing will post, refresh tokens, prune or auto-import on its own.');
    } else {
      setCaptionHook(prepareRowCaption);
      startScheduler();
      console.log('[FB-POSTER] Scheduler started OK');
      reportMissedWhileOffline();
      console.log('[FB-POSTER] Starting monitor...');
      startMonitor();
      console.log('[FB-POSTER] Monitor started OK');
      startFolderSync();
      console.log('[FB-POSTER] Folder auto-sync started OK');
      startRetention();
    }
  });
  httpServer.timeout = 30000;
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;
  httpServer.on('error', (err) => {
    logError('HTTP listen error', { code: err.code, message: err.message });
    if (err.code === 'EADDRINUSE') { console.error(`[FB-POSTER] Port ${PORT} is already in use — is another FB Poster instance already running?`); process.exit(2); }
    process.exit(1);
  });
}).catch(e => {
  // Turn cryptic pg driver errors into a clear, actionable message so a boot
  // failure explains itself instead of silently restart-looping.
  console.error('\n[FB-POSTER] ===== STARTUP FAILED =====');
  console.error('[FB-POSTER] DB init failed:', e.message);
  // Named from the connection the app actually tried, not from PG_* defaults: with
  // DATABASE_URL set, telling the operator to check a host they never configured is
  // worse than saying nothing.
  const { PG } = require('./localdb.cjs');
  const host = PG.host;
  const port = PG.port;
  if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
    console.error(`[FB-POSTER] Cause : PostgreSQL is not reachable at ${host}:${port}.`);
    console.error('[FB-POSTER] Fix   : Start the PostgreSQL service, or check PG_HOST / PG_PORT in your .env.');
  } else if (e.code === '28P01' || e.code === '28000') {
    console.error('[FB-POSTER] Cause : PostgreSQL rejected the username/password.');
    console.error('[FB-POSTER] Fix   : Check PG_USER / PG_PASSWORD in your .env.');
  } else if (e.code === '3D000') {
    console.error('[FB-POSTER] Cause : The database does not exist and could not be auto-created.');
    console.error('[FB-POSTER] Fix   : Ensure the PG_USER has CREATE DATABASE privilege, or create it manually.');
  } else if (e.code === '42501') {
    console.error('[FB-POSTER] Cause : The PostgreSQL user lacks permission to create the database or tables.');
    console.error('[FB-POSTER] Fix   : Grant privileges, or create the database manually and re-run.');
  } else {
    console.error(`[FB-POSTER] Cause : Unexpected error (code ${e.code || 'n/a'}).`);
  }
  console.error('[FB-POSTER] ===========================\n');
  // Config/credential problems will never fix themselves on restart, so signal
  // the launcher to STOP looping (exit 2) instead of spamming every 5 seconds.
  const fatalConfig = ['ECONNREFUSED', 'ETIMEDOUT', '28P01', '28000', '3D000', '42501'].includes(e.code);
  process.exit(fatalConfig ? 2 : 1);
});

// The scheduler posts overdue rows oldest-first, so nothing is lost when the PC was
// off — but the user needs to be told what happened, or it looks like the app
// silently ignored their schedule.
async function reportMissedWhileOffline() {
  try {
    const { rows } = await pool.query(
      `select count(*)::int as n, min(scheduled_for) as earliest
         from queue where status = 'queued' and scheduled_for <= now()`
    );
    const n = rows[0].n;
    if (!n) return;
    const earliest = rows[0].earliest ? new Date(rows[0].earliest).toLocaleString() : 'an earlier time';
    logInfo(`[STARTUP] ${n} video(s) were due while the app was not running`, { n, earliest: rows[0].earliest });
    recordEvent({
      kind: 'recovery', severity: 'warn',
      title: `Caught up ${n} missed post${n === 1 ? '' : 's'}`,
      message: `These were scheduled from ${earliest}. They will post one at a time, oldest first, inside your daily limits.`,
      detail: { missed: n, earliest: rows[0].earliest },
    }).catch(() => {});
    notifyChannels('Easy FB Poster', `FB Poster caught up after being offline: ${n} video(s) were due since ${earliest}. Posting them oldest-first, one at a time.`);
  } catch (e) { logError('[STARTUP] missed-post report failed', { error: e.message }); }
}

// Daily housekeeping. Nothing here is urgent, which is why it runs on its own
// schedule rather than on every tick: monitor_events and webhook_log grow without
// bound, app.log grows with it, every auto-backup leaves a .sql behind forever, and
// since captions read the clips every pass leaves up to three JPEGs per video in the
// frames folder. One pass, one window, one place to look when something is missing.
const retention = require('./retention.cjs');
const { rotateLog } = require('./logger.cjs');
let retentionTimer = null;

async function runRetention() {
  const limits = retention.normalizeLimits({
    retentionDays: process.env.RETENTION_DAYS,
    keepBackups: process.env.KEEP_BACKUPS,
    logMaxBytes: process.env.LOG_MAX_BYTES,
  });
  const now = Date.now();
  let pruned = 0;

  for (const q of retention.retentionSql(now, limits.retentionDays)) {
    try {
      const r = await pool.query(q.text, q.values);
      pruned += r.rowCount || 0;
    } catch (e) {
      // A missing table (an older database) is not a reason to skip the rest.
      logWarn('[RETENTION] prune failed', { error: e.message, query: q.text.slice(0, 40) });
    }
  }

  let backupsDeleted = 0;
  try {
    const files = fs.readdirSync(BACKUP_ROOT)
      .filter((n) => retention.BACKUP_NAME.test(n))
      .map((n) => {
        try { const st = fs.statSync(path.join(BACKUP_ROOT, n)); return { name: n, mtimeMs: st.mtimeMs, size: st.size }; } catch { return null; }
      })
      .filter(Boolean);
    for (const name of retention.selectBackupsToDelete(files, { now, keep: limits.keepBackups, retentionDays: limits.retentionDays })) {
      try { fs.unlinkSync(path.join(BACKUP_ROOT, name)); backupsDeleted++; }
      catch (e) { logWarn('[RETENTION] backup delete failed', { file: name, error: e.message }); }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') logWarn('[RETENTION] backup dir unreadable', { error: e.message });
  }

  // RULING-19: the JPEGs a caption was written from. frameExtract decodes up to three per clip
  // into <data dir>/frames/ and, until this line, nothing anywhere deleted them - so a page that
  // re-runs captions on a busy folder grew by ~20-30 KB per frame per clip forever. This is the
  // app's only daily housekeeping pass, so it is where the prune belongs; a second scheduler
  // would be a second thing that can silently stop running. The window is the same
  // RETENTION_DAYS the rest of the pass already normalised, and unlike backups nothing is
  // spared: a stale frame is a cache, not history, because the clip it came from can always be
  // decoded again. pruneFramesDir never throws, and it says when the folder simply is not there.
  const frames = retention.pruneFramesDir({
    dir: captionFramesDir(),
    now,
    retentionDays: limits.retentionDays,
  });
  if (frames.errors.length) logWarn('[RETENTION] frame prune incomplete', { dir: frames.dir, errors: frames.errors.slice(0, 3) });

  const log = rotateLog(limits.logMaxBytes);
  if (pruned || backupsDeleted || frames.deleted || log.rotated) {
    logInfo('[RETENTION] housekeeping done', {
      pruned, backupsDeleted, framesDeleted: frames.deleted, framesKept: frames.kept,
      logRotated: !!log.rotated, retentionDays: limits.retentionDays, keepBackups: limits.keepBackups,
    });
  }
  return { pruned, backupsDeleted, framesDeleted: frames.deleted, logRotated: !!log.rotated, limits };
}

function startRetention() {
  if (retentionTimer) return;
  // Shortly after boot, then daily. The first pass is deliberately not immediate:
  // a crash-looping app should not spend its few alive seconds deleting history.
  setTimeout(() => { runRetention().catch(e => logWarn('[RETENTION] pass failed', { error: e.message })); }, 60_000).unref();
  retentionTimer = setInterval(() => { runRetention().catch(e => logWarn('[RETENTION] pass failed', { error: e.message })); }, 24 * 60 * 60_000);
  retentionTimer.unref();
}

// Every 5 minutes, scan each page that has a linked sync_folder and import any
// new content automatically (dedup + posted_log keep it idempotent).
function startFolderSync() {
  // The routes above refuse a folder in this mode; the timer must refuse it too, or it retries
  // a directory that will never exist on a schedule and fills the log with the same failure.
  if (HOSTED && !ALLOW_FOLDER) { logWarn('[FB-POSTER] folder auto-sync is off: a hosted run has no folder to watch unless FBPOSTER_ALLOW_FOLDER=1'); return; }
  const tick = async () => {
    try {
      const { rows } = await pool.query(
        `select page_id, sync_folder from page_settings where user_id = $1 and sync_folder is not null and sync_folder <> ''`,
        [LOCAL_USER]
      );
      for (const r of rows) {
        const page = await validPageId(r.page_id);
        if (!page) continue;
        try { await importFolder(r.sync_folder, r.page_id, page); }
        catch (e) { logError('[SYNC] page import failed', { page: r.page_id, error: e.message }); }
      }
    } catch (e) { logError('[SYNC] tick failed', { error: e.message }); }
  };
  setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
}