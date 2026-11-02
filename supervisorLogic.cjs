// The decisions the FB Poster supervisor makes, with no process, no filesystem and no
// network, so they can be tested. `supervisor.cjs` is the thin shell that carries them out.
//
// This is the Node twin of `start-hidden.vbs`, which antivirus kept quarantining: the file
// itself was the target (its MD5 is recorded in the AV's quarantine summary), so the launcher
// had to stop being a .vbs. Every rule here was read out of that script, including the ones
// whose comments name a real incident - those are preserved rather than "improved".

const DEFAULT_PORT = 8081;
const DEFAULT_PG_PORT = 5433;
const DEFAULT_PGDATA = 'D:\\01-Coding-Projects\\outreachpro-data\\pgdata';
const DEFAULT_PG_CTL = 'D:\\01-Coding-Projects\\outreachpro-data\\postgresql\\pgsql\\bin\\pg_ctl.exe';

// The same four keys and the same defaults the .vbs read from .env. A key with an empty name
// (`= 5`) is skipped, and a non-numeric port is ignored rather than trusted - the app itself
// would then be listening somewhere else and the supervisor would poll a dead port forever.
function parseLauncherEnv(text) {
  const out = { port: DEFAULT_PORT, pgPort: DEFAULT_PG_PORT, pgDump: '', pgData: '' };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().toUpperCase();
    const value = line.slice(eq + 1).trim();
    if (key === 'PORT' && /^\d+$/.test(value)) out.port = Number(value);
    if (key === 'PG_PORT' && /^\d+$/.test(value)) out.pgPort = Number(value);
    if (key === 'PG_DUMP') out.pgDump = value;
    if (key === 'PGDATA') out.pgData = value;
  }
  if (!out.pgData) out.pgData = DEFAULT_PGDATA;
  return out;
}

// PG_DUMP names the pgsql build that owns the portable cluster, so pg_ctl must come from the
// same bin folder - a different build's pg_ctl against this data directory is a version mismatch.
function pgCtlPath(pgDump) {
  const d = String(pgDump || '').trim();
  if (!d) return DEFAULT_PG_CTL;
  const m = d.match(/^(.*)[\\/][^\\/]*$/);
  if (!m) return DEFAULT_PG_CTL;
  const sep = d.charAt(m[1].length) === '/' ? '/' : '\\';
  return `${m[1]}${sep}pg_ctl.exe`;
}

// Only the two fields the supervisor needs. Nothing here is a second opinion about whether an
// update is available - tools/update.cjs re-checks the package itself.
//
// The raw scan is kept because the .vbs used one and it survives a half-written file. It returns
// the bytes between the quotes with no unescaping, which is why readUpdateRequest prefers a real
// parse: the app writes this file with JSON.stringify, so a Windows path arrives in it as
// "D:\\FB-Poster-Updates\\update.zip", and the .vbs handed those doubled backslashes straight to
// FileExists. That only ever worked because Windows collapses consecutive separators.
function jsonStringField(text, key) {
  const s = String(text || '');
  const marker = `"${key}":`;
  const at = s.indexOf(marker);
  if (at < 0) return '';
  const after = s.slice(at + marker.length);
  const open = after.indexOf('"');
  if (open < 0) return '';
  const rest = after.slice(open + 1);
  const close = rest.indexOf('"');
  return close < 0 ? '' : rest.slice(0, close);
}

function readUpdateRequest(text) {
  const s = String(text || '');
  try {
    const o = JSON.parse(s);
    if (o && typeof o === 'object') return { zip: String(o.zip || ''), to: String(o.to || '') };
  } catch { /* fall through to the raw scan, as the .vbs always could */ }
  return { zip: jsonStringField(s, 'zip'), to: jsonStringField(s, 'to') };
}

// "Quit FB Poster" must not take PostgreSQL down with it - the cluster is shared with the
// development copy - so stopping it is opt-in, and absent means false.
function wantsDatabaseStop(text) {
  return /"stopDatabase"\s*:\s*true/.test(String(text || ''));
}

// One tick of the supervise loop, as the ordered steps to perform.
//
// `quitRequested` comes FIRST and short-circuits everything: node exits itself a fraction of a
// second after it answers /api/app/quit, so on the very next tick it looks exactly like a crash,
// and relaunching there would restart an app the owner just deliberately stopped. That is the one
// outcome that makes a Quit button a lie.
function tickSteps(state) {
  const s = state || {};
  if (s.quitRequested) return ['quit'];
  const steps = [];
  if (s.updateRequested) steps.push('apply-update');
  if (!s.serverUp) {
    // Not answering but still alive means booting or busy - restarting it would kill an upload
    // that is mid-flight, and the advisory lock makes a second copy impossible anyway.
    steps.push(s.nodeAlive ? 'wait-booting' : 'relaunch');
    return steps;
  }
  // Healthy is the only state where a window question is worth asking, and the only place the
  // probe is affordable. The probe itself is an effect, so this only says WHEN to run it;
  // shouldAskCloseQuestion then judges the answer.
  if (s.windowProbeDue) steps.push('probe-window');
  return steps;
}

// The window probe costs a PowerShell process (~250-770 ms), so the loop asks once a minute and
// only while the server is answering.
const WINDOW_PROBE_TICKS = 12;

function windowProbeDue(ticks) {
  return Number(ticks) >= WINDOW_PROBE_TICKS;
}

// Ask only on the present-to-absent edge, and only once per session. Starting from "absent" would
// make the first probe look like a close and pop the question at an owner who has done nothing.
//
// `everSeenOpen` is the second half of that rule, and it exists because the probe is currently
// blind: Edge's --app window does not surface a MainWindowTitle on any msedge process, so
// Test-AppWindow.ps1 answers "absent" even when the window is up. Without this, the supervisor
// asked "stop FB Poster?" about 60 seconds after every boot - a dialog whose Yes silently ends
// posting. A close we never saw happen is not evidence of one, so the question stays disarmed
// until a probe actually reports the window present.
function shouldAskCloseQuestion({ openNow, wasOpen, alreadyAsked, everSeenOpen } = {}) {
  if (everSeenOpen === false) return false;
  return !openNow && wasOpen === true && alreadyAsked !== true;
}

// What happens before the first health check. A claim left by an interrupted update is reported
// and then STOPS the launcher - the .vbs showed a dialog and exited 1 rather than booting, so the
// owner reads what happened before anything else touches the tree. Preserved, not improved.
function bootPlan({ staleClaim, updateRequested, serverUp } = {}) {
  if (staleClaim) return ['abandon-claim', 'report-and-stop'];
  const steps = [];
  if (updateRequested) steps.push('apply-update');
  // Already serving? Raise its window and leave. Without this a second double-click spawned a
  // node that died on the per-database advisory lock and restart-looped every 5 s forever.
  if (serverUp) return [...steps, 'raise-window-and-exit'];
  return [...steps, 'start-postgres', 'start-server', 'wait-health', 'open-window', 'supervise'];
}

// pg_ctl status exit codes: 0 running, 3 not running, 4 stale postmaster.pid left by a killed or
// crashed cluster. Only 4 clears the lock file, because 4 is itself the proof that no postmaster
// owns it - deleting the lock on a guess would let two postmasters share one data directory.
function shouldClearStalePid(statusCode) {
  return Number(statusCode) === 4;
}

const PG_START_ATTEMPTS = 3;

module.exports = {
  DEFAULT_PORT, DEFAULT_PG_PORT, DEFAULT_PGDATA, DEFAULT_PG_CTL,
  WINDOW_PROBE_TICKS, PG_START_ATTEMPTS,
  parseLauncherEnv, pgCtlPath, jsonStringField, readUpdateRequest, wantsDatabaseStop,
  tickSteps, windowProbeDue, shouldAskCloseQuestion, bootPlan, shouldClearStalePid,
};
