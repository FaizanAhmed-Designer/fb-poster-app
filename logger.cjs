const fs = require('fs');
const path = require('path');
const { pool } = require('./localdb.cjs');

const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'app.log');

function ensureLogDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
}

function writeLog(level, message, meta = {}) {
  try {
    ensureLogDir();
    const entry = {
      ts: new Date().toISOString(),
      level,
      message,
      ...meta,
    };
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (e) {
    console.error('[LOGGER] write failed', e.message);
  }
}

function logInfo(message, meta = {}) {
  console.log(`[INFO] ${message}${Object.keys(meta).length ? ' ' + JSON.stringify(meta) : ''}`);
  writeLog('info', message, meta);
}
function logWarn(message, meta = {}) {
  console.warn(`[WARN] ${message}${Object.keys(meta).length ? ' ' + JSON.stringify(meta) : ''}`);
  writeLog('warn', message, meta);
}
function logError(message, meta = {}) {
  console.error(`[ERROR] ${message}${Object.keys(meta).length ? ' ' + JSON.stringify(meta) : ''}`);
  writeLog('error', message, meta);
}

async function recordMonitorEvent({ kind, severity = 'info', title, message = '', detail = {} }) {
  try {
    await pool.query(
      `insert into monitor_events (kind, severity, title, message, detail)
       values ($1, $2, $3, $4, $5::jsonb)`,
      [kind, severity, title, message, JSON.stringify(detail)]
    );
  } catch (e) {
    logError('monitor event record failed', { error: e.message, kind, title });
  }
}

// Logs are appended one call at a time with no handle held open, so rotating is
// just a rename: the very next write recreates app.log. Generation 1 is the most
// recent, and anything past `generations` is dropped.
function rotateLog(maxBytes, generations = 3) {
  const { shouldRotateLog, rotatedName } = require('./retention.cjs');
  try {
    const size = fs.statSync(LOG_FILE).size;
    if (!shouldRotateLog(size, maxBytes)) return { rotated: false, size };
    for (let g = generations; g >= 1; g--) {
      const from = g === 1 ? LOG_FILE : rotatedName(LOG_FILE, g - 1);
      const to = rotatedName(LOG_FILE, g);
      if (!fs.existsSync(from)) continue;
      if (g === generations && fs.existsSync(to)) fs.rmSync(to, { force: true });
      fs.renameSync(from, to);
    }
    return { rotated: true, size };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[LOGGER] rotation failed', e.message);
    return { rotated: false, error: e.message };
  }
}

module.exports = {
  logInfo,
  logWarn,
  logError,
  recordMonitorEvent,
  rotateLog,
  LOG_FILE,
  LOG_DIR,
};
