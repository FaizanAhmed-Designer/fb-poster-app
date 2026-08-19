const fs = require('fs');
const { pool } = require('./localdb.cjs');
const { postWithRetry } = require('./publisher.cjs');
const { notify } = require('./notify.cjs');

async function processRow(row) {
  const took = await pool.query(
    `update queue set status = 'processing', started_at = now()
     where id = $1 and status in ('queued','failed') returning id`,
    [row.id]
  );
  if (!took.rows.length) return false;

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
  try {
    const { postId } = await postWithRetry({ pageId: prof[0].fb_page_id, pageToken: prof[0].fb_page_token, filePath: row.file_path, caption: row.caption });
    await pool.query(
      `update queue set status = 'posted', fb_post_id = $2, posted_at = now() where id = $1`,
      [row.id, postId]
    );
    notify('Easy FB Poster', `Posted: ${row.file_name}`);
  } catch (err) {
    await pool.query(
      `update queue set status = 'failed', error = $2 where id = $1`,
      [row.id, String(err.message || err).slice(0, 500)]
    );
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