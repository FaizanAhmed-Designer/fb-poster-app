// Tools answer the same APP_ENV question server.cjs does, but from the command line.
// update.cjs must know which copy it is about to restart — replacing dev's code while
// prod's PID is on port 8081, or migrating fb_poster_dev's schema into fb_poster, is
// exactly the mistake this module exists to prevent. Like config/mode.cjs, everything
// is read at call time: the update flow sets APP_ENV mid-run when it restarts the app.
//
// The pg client binaries live outside the app (the portable cluster in
// outreachpro-data), so their location is env-driven with the desktop's known path as
// fallback. Never a hard failure at require time — a tool that only wants the port
// number should not die because pg_dump.exe moved.

const path = require('path');

const DATA_ROOT = 'D:\\01-Coding-Projects\\outreachpro-data';

function appEnv(env) {
  const e = String((env || process.env).APP_ENV || 'production').trim().toLowerCase();
  return e === 'development' ? 'development' : 'production';
}

function port(env) {
  const explicit = Number(String((env || process.env).PORT || '').trim());
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return appEnv(env) === 'development' ? 8099 : 8081;
}

function database(env) {
  return appEnv(env) === 'development' ? 'fb_poster_dev' : 'fb_poster';
}

function pgBin(name, env) {
  return String((env || process.env)[`PG_${name.toUpperCase()}`] || '')
    .trim() || path.join(DATA_ROOT, 'postgresql', 'pgsql', 'bin', `${name}.exe`);
}

module.exports = { appEnv, port, database, pgBin, DATA_ROOT };
