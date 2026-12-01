// The one place APP_MODE is parsed.
//
// Two questions get asked of that variable and they are not the same question, so they
// live here as two named functions instead of each caller re-reading the env:
//   isHosted()  - is this a deployment with no local disk and a public bind?
//   licenseMode() - should posting go through the license server (selling mode)?
// A hosted run answers yes to the first and no to the second: it posts with the owner's
// own page tokens, straight to Graph, with no credits involved.
//
// Everything reads the env at call time, through an optional parameter. Freezing
// process.env at require time is the bug that once pointed a "scratch" harness at a real
// database (see localdb.cjs), and a mode is exactly the kind of thing an operator changes
// and restarts with a different env.

function raw(env) {
  return String((env || process.env).APP_MODE || 'local').trim().toLowerCase();
}

// 'local' (the desktop app), 'server' (selling mode, posting via license server), or
// 'hosted'. Anything unrecognised is 'local': the desktop behaviour is the one that is
// known to work and known to be safe, so a typo must not silently put someone's machine
// into cloud behaviour.
function currentMode(env) {
  const m = raw(env);
  if (m === 'hosted') return 'hosted';
  if (m === 'server') return 'server';
  return 'local';
}

function isHosted(env) { return currentMode(env) === 'hosted'; }

// Local covers both desktop flavours. Naming it after what it is for - the app is allowed
// to touch a folder on this machine's disk - keeps callers from testing != 'hosted' and
// wondering why server mode also matched.
function isLocal(env) { return !isHosted(env); }

// licenseClient's long-standing answer: 'server' or 'local', nothing else.
function licenseMode(env) { return currentMode(env) === 'server' ? 'server' : 'local'; }

// Where to bind. An explicit HOST always wins, because that is the knob the desktop app
// already documents and the installed .env writes.
//
// With nothing set, a hosted run listens on every interface: inside a container the
// platform reaches it through eth0, and 127.0.0.1 there is a socket nobody can knock on.
// The reason this is safe to default is the guard it enables, not in spite of it - a public
// bind without PUBLIC_PASSWORD is refused at startup by server.cjs rather than left open.
function bindAddress(env) {
  const explicit = String((env || process.env).HOST || '').trim();
  if (explicit) return explicit;
  return isHosted(env) ? '0.0.0.0' : '127.0.0.1';
}

// APP_ENV splits one machine's two copies of the app: 'production' (the copy that
// posts for real) and 'development' (the copy that builds the next feature). Each
// answers with its own port and database so they can run side by side, and every
// reader asks at call time like the rest of this module — an operator changes this
// env and restarts, exactly like APP_MODE.
//
// Anything unrecognised is 'production': the copy that touches real queue rows and
// real page tokens is the one a typo must not silently reroute.
function appEnv(env) {
  const e = String((env || process.env).APP_ENV || 'production').trim().toLowerCase();
  return e === 'development' ? 'development' : 'production';
}

function isDevelopment(env) { return appEnv(env) === 'development'; }

function devPort(env) {
  const explicit = Number(String((env || process.env).DEV_PORT || '').trim());
  return Number.isFinite(explicit) && explicit > 0 ? explicit : 8099;
}

function runtimePort(env) {
  // An explicit PORT is the operator's override — the installed .env writes it, and
  // the update tooling probes it. The APP_ENV default only fills the gap.
  const explicit = Number(String((env || process.env).PORT || '').trim());
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return isDevelopment(env) ? devPort(env) : 8081;
}

function runtimeDatabase(env) {
  return isDevelopment(env) ? 'fb_poster_dev' : 'fb_poster';
}

module.exports = { currentMode, isHosted, isLocal, licenseMode, bindAddress, appEnv, isDevelopment, devPort, runtimePort, runtimeDatabase };
