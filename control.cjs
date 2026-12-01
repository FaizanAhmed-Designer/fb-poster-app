'use strict';

// Global automation switch, stored in the database rather than in memory so it
// survives a restart, a redeploy and a watchdog-triggered restart. A kill switch
// that forgets it was engaged is worse than none: the owner pauses after a token
// warning, the watchdog restarts the app an hour later, and posting resumes.
//
// Only automatic posting is gated. Manual "Post now" stays available: the owner
// pressing it is an explicit decision made after seeing the paused banner.

const MAX_REASON = 500;

// Missing row means a database created before v15 (or a rolling upgrade mid-
// migration). That must read as running, not paused - a healthy install should
// never go silent because a SELECT found nothing.
async function getControl(pool) {
  const { rows } = await pool.query('select paused, reason, updated_at from app_control where id = 1');
  if (!rows.length) return { paused: false, reason: '', updatedAt: null };
  return { paused: !!rows[0].paused, reason: rows[0].reason || '', updatedAt: rows[0].updated_at };
}

// Upsert rather than update so the switch still works if the seed row was
// deleted by hand. The reason is cleared on resume so a stale "token warning"
// cannot explain a pause that ended weeks ago.
async function setPaused(pool, paused, reason = '') {
  const on = !!paused;
  const note = on ? String(reason || '').trim().slice(0, MAX_REASON) : '';
  const { rows } = await pool.query(
    `insert into app_control (id, paused, reason, updated_at) values (1, $1, $2, now())
     on conflict (id) do update set paused = excluded.paused, reason = excluded.reason, updated_at = now()
     returning paused, reason, updated_at`,
    [on, note]
  );
  return { paused: !!rows[0].paused, reason: rows[0].reason || '', updatedAt: rows[0].updated_at };
}

module.exports = { getControl, setPaused, MAX_REASON };
