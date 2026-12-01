const { pool } = require('./localdb.cjs');
const { getPageSettings, resolvePageAcrossAccounts, refreshToken } = require('./accounts.cjs');
const { planSchedule } = require('./scheduling.cjs');
const { notifyChannels } = require('./notify.cjs');
const { logInfo, logWarn, logError, recordMonitorEvent } = require('./logger.cjs');
const { TOKEN_WARN_DAYS, daysUntil, dayKey, shouldWarnToday, warningText } = require('./tokenWatch.cjs');
const { runtimePort } = require('./config/mode.cjs');

// The self-probe used to be hard-coded to 8081. On a cloud VM the service listens on
// whatever PORT systemd gave it, so the monitor cried "scheduler down" every minute
// and spammed webhooks while the app was perfectly healthy.
const SELF_READY_URL = String(process.env.FBPOSTER_SELF_URL || `http://127.0.0.1:${runtimePort()}/ready`);

const MONITOR_TICK_MS = 60_000;
// The recovery checks still run every minute. The *history row* does not: 1,440 identical
// "tick OK" rows a day buries the one event that matters in every report and costs 43k
// rows a month for nothing. A failure is always recorded.
const TICK_EVENT_EVERY_MS = Math.max(MONITOR_TICK_MS, Number(process.env.MONITOR_TICK_LOG_MIN || 15) * 60_000);
let lastTickEventAt = 0;
const MISSED_THRESHOLD_MS = 30 * 60_000;
const TOKEN_CHECK_INTERVAL_MS = 6 * 60 * 60_000;

let monitorHandle = null;
let lastTokenCheck = 0;
// accountId -> local day it was last reported. In-memory: a restart may repeat one
// day's nag, which is cheap next to nagging four times a day while it is unfixable.
const lastTokenWarning = new Map();
let lastTickAt = null;
let lastTickOk = true;
let tickCount = 0;

async function recordEvent({ kind, severity = 'info', title, message = '', detail = {} }, db = pool) {
  try {
    await db.query(
      `insert into monitor_events (kind, severity, title, message, detail)
       values ($1, $2, $3, $4, $5::jsonb)`,
      [kind, severity, title, message, JSON.stringify(detail)]
    );
    if (severity === 'warn' || severity === 'error') {
      logWarn(`[MONITOR] ${title}${message ? ' — ' + message : ''}`, { kind, severity });
    } else {
      logInfo(`[MONITOR] ${title}${message ? ' — ' + message : ''}`, { kind, severity });
    }
  } catch (e) {
    logError('[MONITOR] recordEvent failed', { error: e.message, kind, title });
  }
}

async function getNextAvailableSlot(userId, pageId, now = new Date()) {
  try {
    const s = await getPageSettings(pageId, userId);
    const times = planSchedule(s, 1, now);
    if (times && times[0]) return times[0];
  } catch (e) {
    logError('[MONITOR] next slot plan failed, using fallback', { error: e.message, userId, pageId });
  }
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 12, 0, 0);
}

// `deps` exists so the recovery statements can be driven in a test without a database,
// a page-settings read, or a webhook: every one of those has a production default, and a
// caller that passes nothing (the monitor tick) behaves exactly as it did before.
async function recoverMissedPosts(deps = {}) {
  const db = deps.pool || pool;
  const nextSlot = deps.nextSlot || getNextAvailableSlot;
  const notify = deps.notify || notifyChannels;
  const record = deps.recordEvent || ((event) => recordEvent(event, db));
  const recovered = [];
  try {
    const { rows } = await db.query(
      `select distinct user_id, page_id from queue
       where status = 'queued' and scheduled_for is not null and scheduled_for <= now() - interval '30 minutes'`
    );
    for (const { user_id, page_id } of rows) {
      try {
        const { rows: missed } = await db.query(
          `select * from queue where status = 'queued' and scheduled_for is not null and scheduled_for <= now() - interval '30 minutes'
           and user_id = $1 and page_id = $2 order by scheduled_for limit 1`,
          [user_id, page_id]
        );
        if (!missed.length) continue;

        const row = missed[0];
        const missedMinutes = Math.round((Date.now() - new Date(row.scheduled_for).getTime()) / 60000);
        const next = await nextSlot(user_id, page_id);
        await db.query(
          `update queue set scheduled_for = $2, error = $3, started_at = null where id = $1 and status = 'queued' and scheduled_for <= now() - interval '30 minutes'`,
          [row.id, next.toISOString(), 'Missed post recovered by monitor']
        );
        recovered.push({
          file_name: row.file_name,
          user_id, page_id,
          missed_minutes: missedMinutes,
          rescheduled_for: next.toISOString(),
        });
        notify('Easy FB Poster', `Missed post recovered: ${row.file_name} rescheduled to ${next.toLocaleString()}`);
      } catch (e) {
        logError('[MONITOR] missed post recovery failed', { error: e.message, user_id, page_id });
        await record({
          kind: 'recovery_error',
          severity: 'error',
          title: `Recovery failed for ${user_id}/${page_id}`,
          message: e.message,
          detail: { user_id, page_id },
        });
      }
    }
    if (recovered.length) {
      await record({
        kind: 'recovery',
        severity: 'warn',
        title: `Recovered ${recovered.length} missed post${recovered.length === 1 ? '' : 's'}`,
        message: recovered.map(r => `${r.file_name} (+${r.missed_minutes}m)`).join(', '),
        detail: { recovered },
      });
    }
  } catch (e) {
    logError('[MONITOR] recoverMissedPosts failed', { error: e.message });
    await record({
      kind: 'recovery',
      severity: 'error',
      title: 'Missed post scan failed',
      message: e.message,
    });
  }
}

async function tryAutoRefreshToken(accountId) {
  try {
    const result = await refreshToken(accountId);
    if (result?.ok) {
      logInfo('Token auto-refreshed by monitor', { accountId, detail: result.message });
      await recordMonitorEvent({
        kind: 'token',
        severity: 'info',
        title: 'Token auto-refreshed',
        message: result.message || 'Page tokens renewed',
        detail: { accountId, expiresAt: result.expiresAt },
      });
      return true;
    }
    await recordMonitorEvent({
      kind: 'token',
      severity: 'warn',
      title: 'Token auto-refresh incomplete',
      message: result?.message || 'Some page tokens could not be renewed',
      detail: { accountId },
    });
  } catch (e) {
    logWarn('Token auto-refresh failed', { accountId, error: e.message });
    await recordMonitorEvent({
      kind: 'token',
      severity: 'warn',
      title: 'Token auto-refresh failed',
      message: e.message,
      detail: { accountId },
    });
  }
  return false;
}

async function checkTokenExpiry() {
  const now = Date.now();
  if (now - lastTokenCheck < TOKEN_CHECK_INTERVAL_MS) return;
  lastTokenCheck = now;

  try {
    const { rows } = await pool.query(
      `select id, name, token_expires_at, jsonb_array_length(coalesce(fb_pages,'[]'::jsonb)) as pages
         from accounts
        where fb_user_token is not null and fb_user_token <> ''`
    );
    let expiringSoon = 0;
    let expired = 0;
    const affected = [];
    for (const a of rows) {
      const daysLeft = daysUntil(a.token_expires_at, now);
      if (daysLeft === null) {
        // No recorded expiry is not the same as a token that never expires: it
        // usually means a connect happened before expiry capture worked. Say so once
        // a day instead of leaving auto-pilot to discover it when posting fails.
        if (!(a.pages > 0)) continue;
        if (lastTokenWarning.get(a.id) === dayKey(now)) continue;
        lastTokenWarning.set(a.id, dayKey(now));
        notifyChannels('Easy FB Poster', warningText(a.name, null));
        continue;
      }
      if (daysLeft > TOKEN_WARN_DAYS) continue;
      if (daysLeft <= 0) {
        expired++;
        affected.push({ id: a.id, name: a.name, daysLeft, status: 'expired' });
      } else {
        expiringSoon++;
        affected.push({ id: a.id, name: a.name, daysLeft, status: 'expiring' });
      }
      // One action set per calendar day: renewal attempts are real Graph calls, and
      // so the warning does not become four toasts a day for one problem.
      if (!shouldWarnToday({ expiresAt: a.token_expires_at, lastWarnedOn: lastTokenWarning.get(a.id), now })) continue;
      lastTokenWarning.set(a.id, dayKey(now));
      // A dead user token cannot renew itself — reconnecting is the only fix, so
      // do not spend a Graph call discovering that again every day.
      if (daysLeft > 0) await tryAutoRefreshToken(a.id);
      notifyChannels('Easy FB Poster', warningText(a.name, daysLeft));
    }
    if (expiringSoon + expired > 0) {
      await recordMonitorEvent({
        kind: 'token',
        severity: expired > 0 ? 'error' : 'warn',
        title: `Token health: ${expiringSoon} expiring, ${expired} expired`,
        message: affected.map(a => `${a.name} (${a.daysLeft}d)`).join(', '),
        detail: { expiringSoon, expired, affected },
      });
    }
  } catch (e) {
    logError('Token expiry check failed', { error: e.message });
  }
}

async function checkSchedulerHealth() {
  try {
    const res = await fetch(SELF_READY_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      logWarn('[MONITOR] scheduler health check failed', { status: res.status });
      notifyChannels('Easy FB Poster', 'Scheduler health check failed — please verify server');
      await recordEvent({
        kind: 'health',
        severity: 'warn',
        title: 'Scheduler responded with non-OK',
        message: `HTTP ${res.status}`,
      });
    }
  } catch (e) {
    logWarn('[MONITOR] scheduler not reachable', { error: e.message });
    notifyChannels('Easy FB Poster', 'Scheduler not reachable — server may be down');
    await recordEvent({
      kind: 'health',
      severity: 'error',
      title: 'Scheduler not reachable',
      message: e.message,
    });
  }
}

async function monitorTick() {
  const tickStart = Date.now();
  tickCount++;
  lastTickOk = true;
  try {
    await recoverMissedPosts();
    await checkTokenExpiry();
    await checkSchedulerHealth();
    if (tickCount === 1 || Date.now() - lastTickEventAt >= TICK_EVENT_EVERY_MS) {
      lastTickEventAt = Date.now();
      await recordEvent({
        kind: 'tick',
        severity: 'info',
        title: `Monitor tick #${tickCount} OK`,
        message: `${MONITOR_TICK_MS / 1000}s checks · heartbeat every ${TICK_EVENT_EVERY_MS / 60_000}min · ${Date.now() - tickStart}ms`,
      });
    }
  } catch (e) {
    lastTickOk = false;
    logError('[MONITOR] tick failed', { error: e.message, tick: tickCount });
    await recordEvent({
      kind: 'tick',
      severity: 'error',
      title: `Monitor tick #${tickCount} failed`,
      message: e.message,
    });
  } finally {
    lastTickAt = new Date();
  }
}

function startMonitor() {
  if (monitorHandle) return;
  recordEvent({ kind: 'lifecycle', severity: 'info', title: 'Monitor started', message: `tick every ${MONITOR_TICK_MS / 1000}s` }).catch(() => {});
  monitorTick().catch(e => logError('[MONITOR] first run error', { error: e.message }));
  monitorHandle = setInterval(() => {
    monitorTick().catch(e => logError('[MONITOR] loop error', { error: e.message }));
  }, MONITOR_TICK_MS);
  logInfo(`[MONITOR] monitor started (${MONITOR_TICK_MS / 1000}s tick)`);
}

function stopMonitor() {
  if (monitorHandle) {
    clearInterval(monitorHandle);
    monitorHandle = null;
    recordEvent({ kind: 'lifecycle', severity: 'info', title: 'Monitor stopped' }).catch(() => {});
    logInfo('[MONITOR] monitor stopped');
  }
}

function getMonitorSnapshot() {
  return {
    started: monitorHandle != null,
    last_tick_at: lastTickAt ? lastTickAt.toISOString() : null,
    last_tick_ok: lastTickOk,
    tick_count: tickCount,
    tick_ms: MONITOR_TICK_MS,
  };
}

module.exports = {
  startMonitor,
  stopMonitor,
  recoverMissedPosts,
  checkTokenExpiry,
  checkSchedulerHealth,
  getMonitorSnapshot,
  recordEvent,
};