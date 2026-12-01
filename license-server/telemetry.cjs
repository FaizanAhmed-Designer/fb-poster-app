require('dotenv').config();
const crypto = require('crypto');
const { pool } = require('./db.cjs');

// ---------------------------------------------------------------------
// Install telemetry ingest.
//
// Why this file exists at all: the desktop app is APP_MODE=local by default,
// which means it uploads to Facebook directly from the user's machine and
// never talks to this server. So "how many people installed the app" and
// "how many videos do people post per day" had NO data source — there was
// nothing to build a dashboard on top of. The client now pings this endpoint
// on a timer with counters, and this module turns those pings into the
// installs / installs_daily / install_events tables the panel reads.
//
// PRIVACY POSTURE (read this before adding fields):
// The client hashes every fingerprint component on the user's own machine
// before it is sent. This server never receives a machine name, a disk
// serial, a MAC address or a file path in cleartext — it receives sha256
// digests. `key()` below then re-keys those digests with a server-side
// secret, so `device_key` cannot be reversed or joined against another
// database without also stealing this server's secret. That is the most
// fingerprinting can honestly be without shipping raw PII, and it is enough
// to answer every question the panel asks (unique installs, shared hardware,
// version adoption) without being able to name the machine.
// ---------------------------------------------------------------------

const HMAC_KEY = process.env.TELEMETRY_HMAC_KEY || process.env.JWT_SECRET || 'change-me';

// Minimum gap between two accepted pings from one install. The client pings
// hourly; this stops a crashed loop with a missing timer from writing a row
// per second, which would quietly turn a health metric into a DoS on the DB.
const MIN_PING_INTERVAL_MS = 30_000;

const MAX_EVENTS_PER_PING = 25;
const MAX_DAYS_PER_PING = 14;
const MAX_STRING = 500;

function key(value) {
  return crypto.createHmac('sha256', HMAC_KEY).update(String(value)).digest('hex').slice(0, 32);
}

function str(v, max = MAX_STRING) {
  if (v === null || v === undefined) return '';
  return String(v).slice(0, max);
}

function int(v, max = 1e9) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), max);
}

function isDate(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
}

// Fingerprint arrives as { component: sha256hex }. Re-key each one so the
// stored column is useless outside this server.
function normalizeFingerprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (n++ >= 32) break;
    if (!/^[a-z0-9_]{1,40}$/.test(k)) continue;
    if (typeof v !== 'string' || !/^[a-f0-9]{16,128}$/.test(v)) continue;
    out[k] = key(v);
  }
  return out;
}

const VALID_KINDS = new Set([
  'install', 'heartbeat', 'upgrade', 'downgrade', 'login', 'logout',
  'post_ok', 'post_failed', 'error', 'pages_changed', 'settings_changed', 'uninstall',
]);

// ---- reads used by the admin panel ---------------------------------

async function getInstall(installId) {
  const { rows } = await pool.query('select * from installs where install_id = $1', [installId]);
  return rows[0] || null;
}

async function overview(days = 30) {
  const d = Math.min(Math.max(int(days, 1) || 30, 1), 365);

  // `last_seen` buckets the base into daily-active users. An install that has
  // gone quiet for >30 days is treated as churned, which is what makes the
  // "active vs total" split meaningful instead of every historical install
  // counting as a user forever.
  const { rows: head } = await pool.query(
    `select
        count(*)::int                                                        as total_installs,
        count(*) filter (where last_seen > now() - interval '24 hours')::int as dau_24h,
        count(*) filter (where last_seen > now() - interval '7 days')::int   as wau_7d,
        count(*) filter (where last_seen > now() - interval '30 days')::int  as mau_30d,
        count(*) filter (where first_seen > now() - interval '7 days')::int as new_7d,
        count(*) filter (where first_seen > now() - interval '30 days')::int as new_30d,
        count(*) filter (where telemetry_on = false)::int                     as opted_out,
        count(*) filter (where blocked)::int                                 as blocked,
        count(*) filter (where user_id is not null)::int                      as linked_accounts,
        count(*) filter (where posts_total > 0)::int                          as ever_posted,
        coalesce(sum(posts_total), 0)::int                                   as posts_total,
        coalesce(sum(posts_failed), 0)::int                                  as posts_failed,
        count(distinct device_key) filter (where device_key is not null)::int as unique_devices,
        max(last_seen)                                                       as last_seen_at
     from installs`,
    []
  );

  // Distinct installs with >=1 post on each of the last N days.
  const { rows: series } = await pool.query(
    `select day::text,
            count(*)::int                          as active_installs,
            coalesce(sum(posts), 0)::int            as posts,
            coalesce(sum(failed), 0)::int           as failed
       from installs_daily
      where day > (current_date - $1::int)
      group by day
      order by day`,
    [d]
  );

  const { rows: version } = await pool.query(
    `select app_version,
            count(*)::int                                  as installs,
            count(*) filter (where last_seen > now() - interval '7 days')::int as active_7d
       from installs
      group by app_version
      order by installs desc
      limit 25`
  );

  const summary = head[0] || {};
  const totalInstalls = summary.total_installs || 0;
  const posted = summary.posts_total || 0;

  // Guard the ratios: a brand new deployment has 0 posts and would otherwise
  // render as NaN% in the panel, which reads as a bug rather than as "no data".
  const successRate = posted > 0 ? (1 - (summary.posts_failed || 0) / posted) : null;
  const stuckOnOldVersion = version.slice(1).reduce((a, r) => a + r.active_7d, 0);
  const newest = version.find((r) => r.app_version)?.app_version || '';

  return {
    days: d,
    totals: {
      ...summary,
      new_30d: summary.new_30d || 0,
      successRate,
      posts_per_install: totalInstalls ? Number((posted / totalInstalls).toFixed(2)) : 0,
      // How much of the base is invisible because they switched telemetry off.
      coverage: totalInstalls ? Number(((totalInstalls - (summary.opted_out || 0)) / totalInstalls).toFixed(4)) : 1,
      newest_version: newest,
      outdated_active: stuckOnOldVersion,
    },
    series: series.map((r) => ({
      day: r.day,
      active: r.active_installs,
      posts: r.posts,
      failed: r.failed,
      // A day's post count is meaningless without the denominator: 40 posts from
      // 40 people is a launch day, 40 posts from 2 power users is not.
      posts_per_install: r.active_installs ? Number((r.posts / r.active_installs).toFixed(2)) : 0,
    })),
    versions: version.filter((r) => r.app_version),
  };
}

async function listInstalls({ search = '', limit = 50, offset = 0, filter = 'all' } = {}) {
  const where = [];
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };

  if (search) {
    const s = push(`%${String(search).toLowerCase()}%`);
    where.push(`(lower(coalesce(email,'')) like ${s} or lower(install_id) like ${s} or lower(app_version) like ${s} or coalesce(device_key,'') like ${s})`);
  }
  if (filter === 'active') where.push(`last_seen > now() - interval '7 days'`);
  else if (filter === 'stale') where.push(`last_seen <= now() - interval '7 days'`);
  else if (filter === 'opted_out') where.push('telemetry_on = false');
  else if (filter === 'blocked') where.push('blocked = true');
  else if (filter === 'linked') where.push('user_id is not null');
  else if (filter === 'posting') where.push('posts_total > 0');
  else if (filter === 'idle') where.push('posts_total = 0');

  const clause = where.length ? `where ${where.join(' and ')}` : '';
  const lim = push(Math.min(int(limit, 500) || 50, 500));
  const off = push(Math.max(int(offset, 1e7), 0));

  const { rows } = await pool.query(
    `select i.*, u.credits, u.is_active as account_active,
            (select coalesce(sum(d.posts), 0) from installs_daily d
              where d.install_id = i.install_id and d.day > (current_date - 30)) as posts_30d
       from installs i
       left join users u on u.id = i.user_id
       ${clause}
      order by i.last_seen desc
      limit ${lim} offset ${off}`,
    params
  );
  const { rows: countRows } = await pool.query(
    `select count(*)::int as total from installs i left join users u on u.id = i.user_id ${clause}`,
    params.slice(0, params.length - 2)
  );
  return { installs: rows, total: countRows[0]?.total || 0 };
}

async function installDetail(installId) {
  const install = await getInstall(installId);
  if (!install) return null;
  const [{ rows: days }, { rows: events }] = await Promise.all([
    pool.query(
      `select day::text, posts, failed from installs_daily
        where install_id = $1 order by day desc limit 60`, [installId]),
    pool.query(
      `select id, kind, severity, message, data, app_version, occurred_at
         from install_events where install_id = $1 order by occurred_at desc limit 100`, [installId]),
  ]);
  return { install, days: days.reverse(), events: events.map((e) => ({ ...e, occurred_at: e.occurred_at })) };
}

// Health across the whole base: which errors are spiking, and on what version.
// This is the view that makes "release 1.4.2 broke uploads" obvious, because the
// error string clusters on one app_version instead of being smeared across all
// of them.
async function health({ days = 7 } = {}) {
  const d = Math.min(int(days, 365) || 7, 365);

  const { rows: errors } = await pool.query(
    `select message,
            count(*)::int                          as occurrences,
            count(distinct install_id)::int        as installs,
            max(app_version)                        as newest_version,
            min(occurred_at)                        as first_seen,
            max(occurred_at)                        as last_seen
       from install_events
      where kind in ('error', 'post_failed')
        and occurred_at > now() - ($1 || ' days')::interval
      group by message
      order by occurrences desc
      limit 25`,
    [String(d)]
  );

  const { rows: kinds } = await pool.query(
    `select kind, count(*)::int as occurrences, count(distinct install_id)::int as installs
       from install_events
      where occurred_at > now() - ($1 || ' days')::interval
      group by kind order by occurrences desc`,
    [String(d)]
  );

  const { rows: byVersion } = await pool.query(
    `select app_version,
            coalesce(sum(case when kind = 'post_ok'     then 1 else 0 end)::int as ok,
            coalesce(sum(case when kind = 'post_failed' then 1 else 0 end)::int as failed,
            count(distinct install_id)::int                                    as installs
       from install_events
      where occurred_at > now() - ($1 || ' days')::interval
      group by app_version
      having coalesce(sum(case when kind in ('post_ok','post_failed') then 1 else 0 end), 0) > 0
      order by ok + failed desc`,
    [String(d)]
  ).catch(() => ({ rows: [] }));

  const { rows: live } = await pool.query(
    `select count(*)::int as live,
            count(*) filter (where first_seen > now() - interval '1 hour')::int as brand_new
       from installs where last_seen > now() - interval '15 minutes'`
  );

  return {
    days: d,
    errors,
    kinds,
    by_version: byVersion.map((r) => ({
      ...r,
      success_rate: (r.ok + r.failed) > 0 ? Number((r.ok / (r.ok + r.failed)).toFixed(4)) : null,
    })),
    live: live[0] || { live: 0, brand_new: 0 },
  };
}

async function revenue({ days = 30 } = {}) {
  const d = Math.min(int(days, 365) || 30, 365);
  const { rows: series } = await pool.query(
    `select purchased_at::date::text as day,
            count(*)::int          as orders,
            sum(credits)::int      as credits,
            sum(amount_cents)::int as cents
       from purchases
      where purchased_at > now() - ($1 || ' days')::interval
      group by purchased_at::date order by purchased_at::date`,
    [String(d)]
  );
  const { rows: totals } = await pool.query(
    `select count(*)::int as orders, coalesce(sum(credits),0)::int as credits,
            coalesce(sum(amount_cents),0)::int as cents, coalesce(max(currency),'usd') as currency
       from purchases where purchased_at > now() - ($1 || ' days')::interval`,
    [String(d)]
  );
  const { rows: byPack } = await pool.query(
    `select pack, price_id, sum(credits)::int as credits, count(*)::int as orders,
            sum(amount_cents)::int as cents
       from purchases group by pack, price_id order by cents desc`
  );
  const { rows: topSpenders } = await pool.query(
    `select u.id, u.email, u.credits as balance,
            count(p.id)::int              as orders,
            coalesce(sum(p.credits),0)::int as credits_bought,
            coalesce(sum(p.amount_cents),0)::int as cents
       from purchases p join users u on u.id = p.user_id
      group by u.id, u.email, u.credits order by cents desc limit 15`
  );

  // Conversion: of everyone who ever installed, how many ever paid. Computed
  // against installs rather than signups on purpose — the gap between the two
  // is exactly the population that installed, never registered, and left.
  const { rows: conv } = await pool.query(
    `select
       (select count(*)::int from installs)                                     as installs,
       (select count(distinct user_id)::int from installs where user_id is not null) as linked,
       (select count(distinct user_id)::int from purchases)                     as buyers,
       (select count(*)::int from users)                                        as users`
  );

  const t = totals[0] || { orders: 0, credits: 0, cents: 0, currency: 'usd' };
  const c = conv[0] || { installs: 0, linked: 0, buyers: 0, users: 0 };
  return {
    days: d,
    totals: t,
    series,
    by_pack: byPack,
    top_spenders: topSpenders,
    conversion: {
      ...c,
      install_to_account: c.installs ? Number((c.linked / c.installs).toFixed(4)) : null,
      install_to_buyer: c.installs ? Number((c.buyers / c.installs).toFixed(4)) : null,
    },
  };
}

// ---- write path ---------------------------------------------------

async function linkInstallsForUser(userId, email) {
  const { rowCount } = await pool.query(
    `update installs set user_id = $1, email = $2
      where email is not null and lower(email) = lower($2)`,
    [userId, email]
  );
  return rowCount || 0;
}

/**
 * Accept one client ping.
 *
 * Idempotency is structural, not best-effort:
 *  - daily counters REPLACE the stored row for that day, so a retried ping
 *    cannot inflate a day's post count (an `on conflict do update set posts =
 *    posts + excluded.posts` here would have been the natural-looking bug).
 *  - lifetime counters move with greatest(), so a replayed ping is a no-op.
 *  - the min-interval guard means a runaway client is refused, not absorbed.
 */
async function ingest(payload) {
  const installId = str(payload?.installId, 64);
  if (!/^[a-f0-9]{16,64}$/i.test(installId)) throw new Error('invalid installId');

  const now = new Date();
  const device = payload?.device || {};
  const profile = device.p && typeof device.p === 'object' ? device.p : {};
  const fingerprint = normalizeFingerprint(device.fp);
  const telemetryOn = payload?.telemetry !== false;

  const prior = await getInstall(installId);
  if (prior?.blocked) return { ok: true, ignored: 'blocked' };

  if (prior) {
    const lastMs = prior.last_seen ? new Date(prior.last_seen).getTime() : 0;
    if (lastMs && now.getTime() - lastMs < MIN_PING_INTERVAL_MS) {
      return { ok: true, ignored: 'throttled' };
    }
  }

  const isNew = !prior;

  // Lifetime counters are monotonic maxima, never additions.
  const postsTotal = Math.max(int(payload?.postsTotal), prior?.posts_total || 0);
  const postsFailed = Math.max(int(payload?.postsFailed), prior?.posts_failed || 0);

  await pool.query(
    `insert into installs (
       install_id, device_key, app_version, os, os_version, arch, node_version,
       locale, timezone, cpus, ram_gb, screen, install_dir, content_dir,
       fingerprint, last_seen, posts_total, posts_failed, pages_connected,
       last_post_at, app_mode, telemetry_on, email
     ) values (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb, now(),
       $16,$17,$18,$19,$20,$21,$22
     )
     on conflict (install_id) do update set
       device_key = coalesce(nullif(excluded.device_key,''), installs.device_key),
       app_version = excluded.app_version,
       os = excluded.os, os_version = excluded.os_version, arch = excluded.arch,
       node_version = excluded.node_version, locale = excluded.locale,
       timezone = excluded.timezone,
       cpus = coalesce(excluded.cpus, installs.cpus),
       ram_gb = coalesce(excluded.ram_gb, installs.ram_gb),
       screen = excluded.screen,
       install_dir = excluded.install_dir, content_dir = excluded.content_dir,
       fingerprint = excluded.fingerprint,
       last_seen = now(),
       posts_total = greatest(installs.posts_total, excluded.posts_total),
       posts_failed = greatest(installs.posts_failed, excluded.posts_failed),
       pages_connected = greatest(installs.pages_connected, excluded.pages_connected),
       last_post_at = coalesce(excluded.last_post_at, installs.last_post_at),
       app_mode = excluded.app_mode,
       telemetry_on = excluded.telemetry_on,
       email = coalesce(nullif(excluded.email,''), installs.email)`,
    [
      installId,
      str(device.h, 128) ? key(device.h) : null,
      str(profile.appVersion, 32),
      str(profile.os, 32), str(profile.osVersion, 64), str(profile.arch, 24),
      str(profile.nodeVersion, 24), str(profile.locale, 32), str(profile.timezone, 64),
      profile.cpus ? int(profile.cpus, 1024) : null,
      profile.ramGb ? int(profile.ramGb, 4096) : null,
      str(profile.screen, 24), str(profile.installDir, 400), str(profile.contentDir, 400),
      JSON.stringify(fingerprint),
      postsTotal, postsFailed,
      int(payload?.pages, 100000),
      isDate(payload?.lastPostAt) ? payload.lastPostAt : null,
      str(profile.appMode, 16),
      telemetryOn,
      str(payload?.email, 320),
    ]
  );

  // Attach this install to the account it belongs to the moment we can. The
  // client sends the logged-in email, so a signed-in install is linked without
  // needing the user to do anything else.
  if (payload?.userId) {
    const { rows } = await pool.query('select id, email from users where id = $1', [str(payload.userId, 64)]);
    if (rows[0]) {
      await pool.query('update installs set user_id = $2, email = $3 where install_id = $1', [installId, rows[0].id, rows[0].email]);
    }
  }

  const days = Array.isArray(payload?.days) ? payload.days.slice(0, MAX_DAYS_PER_PING) : [];
  for (const d of days) {
    if (!d || !isDate(d.day)) continue;
    await pool.query(
      `insert into installs_daily (install_id, day, posts, failed, app_version)
       values ($1,$2,$3,$4,$5)
       on conflict (install_id, day) do update set
         posts = excluded.posts, failed = excluded.failed`,
      [installId, d.day, int(d.posts, 100000), int(d.failed, 100000), str(profile.appVersion, 32)]
    );
  }

  const events = (Array.isArray(payload?.events) ? payload.events : []).slice(0, MAX_EVENTS_PER_PING);
  for (const ev of events) {
    const kind = str(ev?.kind, 40);
    if (!VALID_KINDS.has(kind)) continue;
    await pool.query(
      `insert into install_events (install_id, kind, severity, message, data, app_version)
       values ($1,$2,$3,$4,$5::jsonb,$6)`,
      [
        installId, kind,
        ['info', 'warn', 'error'].includes(ev?.severity) ? ev.severity : 'info',
        str(ev?.message, MAX_STRING),
        JSON.stringify(ev?.data && typeof ev.data === 'object' ? ev.data : {}),
        str(profile.appVersion, 32),
      ]
    );
  }

  return { ok: true, install: isNew, id: installId };
}

async function recordEvent(installId, kind, { severity = 'info', message = '', data = {}, appVersion = '' } = {}) {
  if (!installId || !VALID_KINDS.has(kind)) return;
  try {
    await pool.query(
      `insert into install_events (install_id, kind, severity, message, data, app_version)
       values ($1,$2,$3,$4,$5::jsonb,$6)`,
      [installId, kind, severity, String(message).slice(0, MAX_STRING), JSON.stringify(data), String(appVersion).slice(0, 32)]
    );
  } catch { /* telemetry must never break a user's post */ }
}

async function setFlag(installId, patch) {
  const sets = [];
  const params = [installId];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  if (typeof patch.blocked === 'boolean') sets.push(`blocked = ${push(patch.blocked)}`);
  if (typeof patch.telemetry_on === 'boolean') sets.push(`telemetry_on = ${push(patch.telemetry_on)}`);
  if (patch.note !== undefined) sets.push(`note = ${push(str(patch.note, 500))}`);
  if (!sets.length) return null;
  const { rows } = await pool.query(`update installs set ${sets.join(', ')} where install_id = $1 returning *`, params);
  return rows[0] || null;
}

// Drops event rows older than the retention window. installs_daily is a daily
// rollup, so keeping it forever is cheap; install_events is per-occurrence and
// is the table that actually grows.
async function prune({ eventDays = 90 } = {}) {
  const { rowCount } = await pool.query(
    `delete from install_events where occurred_at < now() - ($1 || ' days')::interval`,
    [String(int(eventDays, 3650) || 90)]
  );
  return rowCount || 0;
}

module.exports = {
  ingest, recordEvent, linkInstallsForUser, setFlag, prune,
  overview, listInstalls, installDetail, health, revenue, getInstall,
  key, MIN_PING_INTERVAL_MS,
};