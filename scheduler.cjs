const fs = require('fs');
const { pool } = require('./localdb.cjs');
const { postWithRetry, isRateLimit } = require('./publisher.cjs');
const { notify } = require('./notify.cjs');
const { getUsage24h, getUsage1h } = require('./limits.cjs');
const { mergeSettings, planSchedule } = require('./scheduling.cjs');
const { validateVideo } = require('./validateVideo.cjs');

async function nextDaySlot(userId, now = new Date()) {
  const { rows } = await pool.query('select * from settings where user_id = $1', [userId]);
  const s = mergeSettings(rows[0]);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const times = planSchedule(s, 1, tomorrow);
  return times[0];
}

async function processRow(row) {
  const took = await pool.query(
    `update queue set status = 'processing', started_at = now()
     where id = $1 and status in ('queued','failed') returning id`,
    [row.id]
  );
  if (!took.rows.length) return false;

  const [usage24, usage1h] = await Promise.all([getUsage24h(pool, row.user_id), getUsage1h(pool, row.user_id)]);
  if (usage24.used >= usage24.limit || usage1h.used >= usage1h.limit) {
    const when = await nextDaySlot(row.user_id);
    await pool.query(
      `update queue set status = 'queued', scheduled_for = $2::timestamptz, error = null, started_at = null where id = $1`,
      [row.id, when.toISOString()]
    );
    notify('Easy FB Poster', `Posting limit reached (${usage24.limit}/24h, ${usage1h.limit}/h) — ${row.file_name} rescheduled for ${when.toLocaleString()}`);
    return true;
  }

  const { rows: prof } = await pool.query('select fb_page_token, fb_page_id from fb_profile where user_id = $1', [row.user_id]);
  if (!prof.length || !prof[0].fb_page_token || !prof[0].fb_page_id) {
    await pool.query(`update queue set status = 'failed', error = 'Facebook not connected' where id = $1`, [row.id]);
    notify('Easy FB Poster', `Failed: ${row.file_name} - Facebook not connected`);
    return true;
  }
  if (!fs.existsSync(row.file_path)) {
    await pool.query(`update queue set status = 'failed', error = 'Video file not found - check folder path' where id = $1`, [row.id]);
    notify('Easy FB Poster', `Failed: ${row.file_name} - video file not found`);
    return true;
  }

  let videoWarn = '';
  try {
    const probe = await validateVideo(row.file_path);
    if (probe?.landscape) videoWarn = ' (landscape video — crops to 9:16)';
  } catch (err) {
    await pool.query(`update queue set status = 'failed', error = $2 where id = $1`, [row.id, String(err.message || err).slice(0, 500)]);
    notify('Easy FB Poster', `Failed: ${row.file_name} - ${String(err.message || err).slice(0, 120)}`);
    return true;
  }

  const session = row.upload_video_id ? {
    videoId: row.upload_video_id,
    offset: Number(row.upload_offset || 0),
    sessionAt: row.upload_session_at ? new Date(row.upload_session_at).getTime() : 0,
  } : null;

  let lastSession = session;
  try {
    const { postId } = await postWithRetry({
      pageId: prof[0].fb_page_id,
      pageToken: prof[0].fb_page_token,
      filePath: row.file_path,
      caption: row.caption,
      session,
      onProgress: async (offset, videoId) => {
        lastSession = { videoId: lastSession?.videoId || videoId, offset, sessionAt: Date.now() };
        try {
          await pool.query(
            `update queue set upload_video_id = $2, upload_offset = $3, upload_session_at = $4 where id = $1`,
            [row.id, lastSession.videoId, offset, new Date(lastSession.sessionAt).toISOString()]
          );
        } catch (e) { console.error('[SCHED] progress save failed', row.id, e.message); }
      },
    });
    await pool.query(
      `update queue set status = 'posted', fb_post_id = $2, posted_at = now(),
       upload_video_id = null, upload_offset = 0, upload_session_at = null
       where id = $1`,
      [row.id, postId]
    );
    notify('Easy FB Poster', `Posted: ${row.file_name}${videoWarn}`);
  } catch (err) {
    if (isRateLimit(err)) {
      const when = await nextDaySlot(row.user_id);
      await pool.query(
        `update queue set status = 'queued', scheduled_for = $2::timestamptz, error = $3, started_at = null,
         upload_video_id = null, upload_offset = 0, upload_session_at = null
         where id = $1`,
        [row.id, when.toISOString(), 'Rate limited by Facebook — rescheduled for tomorrow']
      );
      notify('Easy FB Poster', `Rate limited by Facebook — ${row.file_name} rescheduled for ${when.toLocaleString()}`);
      return true;
    }
    const resume = lastSession || (err?.videoId ? { videoId: err.videoId, offset: err.offset || 0, sessionAt: err.sessionAt || Date.now() } : null);
    if (resume) {
      await pool.query(
        `update queue set status = 'failed', error = $2,
         upload_video_id = $3, upload_offset = $4, upload_session_at = $5
         where id = $1`,
        [row.id, String(err.message || err).slice(0, 500), resume.videoId, resume.offset, new Date(resume.sessionAt).toISOString()]
      );
    } else {
      await pool.query(
        `update queue set status = 'failed', error = $2 where id = $1`,
        [row.id, String(err.message || err).slice(0, 500)]
      );
    }
    notify('Easy FB Poster', `Failed: ${row.file_name} - ${String(err.message || err).slice(0, 120)}`);
  }
  return true;
}

async function runDue() {
  // Cleanup stuck 'processing' posts
  await pool.query(
    `update queue set status = 'failed', error = 'Timeout - retry manually'
     where status = 'processing' and started_at < now() - interval '10 minutes'`
  );
  // Post due videos (scheduled_for <= now)
  const { rows: due } = await pool.query(
    `select * from queue where status = 'queued' and scheduled_for <= now()
     order by scheduled_for limit 5`
  );
  for (const row of due) {
    try { await processRow(row); } catch (e) { console.error('[SCHED] row failed', row.id, e.message); }
  }
}

function startScheduler() {
  setInterval(() => { runDue().catch(e => console.error('[SCHED] loop error', e.message)); }, 30_000);
  runDue().catch(e => console.error('[SCHED] first run error', e.message));
  console.log('[SCHED] scheduler started (auto-post scheduled, NO auto-retry on failure)');
}

async function postNow(rowId) {
  const { rows } = await pool.query('select * from queue where id = $1', [rowId]);
  if (!rows.length) throw new Error('Row not found');
  const took = await processRow(rows[0]);
  if (!took) throw new Error('Row is already being processed');
}

module.exports = { startScheduler, runDue, postNow, processRow };