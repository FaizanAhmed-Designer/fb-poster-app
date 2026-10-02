const fs = require('fs');
const { pool } = require('./localdb.cjs');
const { postWithRetry, isRateLimit } = require('./publisher.cjs');
const { notifyChannels } = require('./notify.cjs');
const { getUsage24h, getUsage1h, getLastPostAt, antiBurstWaitMs, ANTI_BURST_MIN_MS, postDecision } = require('./limits.cjs');
const { planSchedule } = require('./scheduling.cjs');
const { validateVideo } = require('./validateVideo.cjs');
const { createSingleFlight } = require('./singleflight.cjs');
const { getUploadStatus, getVideoPermalink } = require('./fb.cjs');
const { getPageSettings, resolvePageAcrossAccounts } = require('./accounts.cjs');
const license = require('./licenseClient.cjs');
const { logInfo, logWarn, logError } = require('./logger.cjs');

async function logPosted(row, permalink = null) {
  try {
    if (!row.file_hash) return;
    await pool.query(
      `insert into posted_log (user_id, page_id, file_hash, file_name, fb_permalink)
       values ($1,$2,$3,$4,$5)
       on conflict (user_id, page_id, file_hash) do update
         set posted_at = now(), file_name = excluded.file_name,
             fb_permalink = coalesce(excluded.fb_permalink, posted_log.fb_permalink)`,
      [row.user_id, row.page_id, row.file_hash, row.file_name || '', permalink]
    );
  } catch (e) { logError('[SCHED] posted_log insert failed', { error: e.message, rowId: row.id }); }
}

async function cleanupAfterPost(row) {
  try {
    const s = await getPageSettings(row.page_id, row.user_id);
    if (!s.delete_after_post) return;
    if (!row.file_path) return;
    if (!fs.existsSync(row.file_path)) {
      logInfo(`[SCHED] source video already gone, nothing to delete`, { file: row.file_name });
      return;
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.unlinkSync(row.file_path);
        logInfo(`[SCHED] deleted posted video after post`, { file: row.file_name });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    if (lastErr) logError('[SCHED] delete after post failed', { error: lastErr.message, file: row.file_name });
  } catch (e) { logError('[SCHED] cleanup error', { error: e.message, rowId: row.id }); }
}

// Next available slot for a specific page, using that page's own schedule.
// MUST NOT throw: callers use it to move a row OUT of 'processing'. If planSchedule
// cannot fit a slot (degenerate pattern) we fall back to tomorrow at noon so the
// row is always rescheduled instead of being left stuck in 'processing'.
async function nextDaySlot(userId, pageId, now = new Date()) {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  try {
    const s = await getPageSettings(pageId, userId);
    const times = planSchedule(s, 1, tomorrow);
    if (times && times[0]) return times[0];
  } catch (e) {
    logError('[SCHED] nextDaySlot planSchedule failed, using fallback slot', { error: e.message, userId, pageId });
  }
  return new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 12, 0, 0);
}

// Global single-flight lock: only ONE video may be uploading/posting at any moment
// across the whole process. This prevents overlapping scheduler ticks or a manual
// "Post Now" from ever running two uploads concurrently (which would burst the account).
const postGate = createSingleFlight();
function isPosting() { return postGate.isBusy(); }

async function processRow(row, opts = {}) {
  return postGate.run(async () => {
    try {
      return await doProcessRow(row, opts);
    } catch (err) {
      try {
        await pool.query(
          `update queue set status = 'queued', started_at = null where id = $1 and status = 'processing'`,
          [row.id]
        );
      } catch (e2) { logError('[SCHED] failed to revert stuck row', { error: e2.message, rowId: row.id }); }
      throw err;
    }
  });
}

async function doProcessRow(row, opts = {}) {
  const enforceAntiBurst = opts.enforceAntiBurst !== false;
  if (enforceAntiBurst) {
    const lastPostAt = await getLastPostAt(pool, row.user_id, Date.now(), row.page_id);
    const wait = antiBurstWaitMs(lastPostAt, Date.now(), ANTI_BURST_MIN_MS);
    if (wait > 0) {
      const mins = Math.ceil(wait / 60000);
      const err = new Error(`Anti-burst protection: last post was too recent. Wait ${mins} more minute(s) to protect your account.`);
      err.antiBurst = true;
      err.waitMs = wait;
      throw err;
    }
  }

  const took = await pool.query(
    `update queue set status = 'processing', started_at = now()
     where id = $1 and status in ('queued','failed') returning id`,
    [row.id]
  );
  if (!took.rows.length) return false;

  // Duplicate shield #1: this exact content (by hash) already went out on this
  // page. Covers rows revived by backup restores or stale retries — never
  // upload the same video to the same page twice.
  try {
    const seen = await pool.query(
      `select 1 from posted_log where user_id = $1 and page_id = $2 and file_hash = $3 limit 1`,
      [row.user_id, row.page_id, row.file_hash]
    );
    if (seen.rows.length && !row.upload_video_id) {
      await pool.query(
        `update queue set status = 'posted', error = null, started_at = null,
         fb_post_id = coalesce(fb_post_id, ''), posted_at = now(),
         upload_video_id = null, upload_offset = 0, upload_session_at = null
         where id = $1`,
        [row.id]
      );
      logInfo('[SCHED] duplicate skipped (already posted earlier)', { file: row.file_name });
      notifyChannels('Easy FB Poster', `Duplicate skipped: ${row.file_name} was already posted on this page`);
      await cleanupAfterPost(row);
      return true;
    }
  } catch (e) { logError('[SCHED] duplicate pre-check failed, continuing', { error: e.message, rowId: row.id }); }

  // Duplicate shield #1b: the same file NAME from the same SOURCE FOLDER was
  // already posted on this page (user choice: "Content + Same folder check").
  // A "day" folder that repeats a name (e.g. video-3.mp4 imported again from a
  // *different* folder) is a fresh file and is allowed, but re-importing the
  // exact same batch folder is treated as a duplicate so it can never repost.
  if (row.file_name && !row.upload_video_id) {
    try {
      const seenName = await pool.query(
        `select 1 from queue p
         where p.status = 'posted' and p.user_id = $1 and p.page_id = $2
           and p.file_name = $3 and p.source_folder = $4 limit 1`,
        [row.user_id, row.page_id, row.file_name, row.source_folder || null]
      );
      if (seenName.rows.length) {
        await pool.query(
          `update queue set status = 'posted', error = null, started_at = null,
           fb_post_id = coalesce(fb_post_id, ''), posted_at = now(),
           upload_video_id = null, upload_offset = 0, upload_session_at = null
           where id = $1`,
          [row.id]
        );
        logInfo('[SCHED] duplicate name+folder skipped (already posted)', { file: row.file_name });
        notifyChannels('Easy FB Poster', `Duplicate skipped: "${row.file_name}" was already posted from the same folder on this page`);
        return true;
      }
    } catch (e) { logError('[SCHED] duplicate-name pre-check failed, continuing', { error: e.message, rowId: row.id }); }
  }

  const [usage24, usage1h] = await Promise.all([
    getUsage24h(pool, row.user_id, Date.now(), row.page_id),
    getUsage1h(pool, row.user_id, Date.now(), row.page_id),
  ]);
  // Stop one below the hard Facebook ceiling (blockAt) to keep an account-safety
  // buffer. This also gates manual "Post All", which reaches here via postNow and
  // bypasses the runDue scheduler gate.
  const cap24 = Number.isFinite(usage24.blockAt) ? Math.min(usage24.blockAt, usage24.limit) : usage24.limit;
  const cap1h = Number.isFinite(usage1h.blockAt) ? Math.min(usage1h.blockAt, usage1h.limit) : usage1h.limit;
  if (usage24.used >= cap24 || usage1h.used >= cap1h) {
    const when = await nextDaySlot(row.user_id, row.page_id);
    await pool.query(
      `update queue set status = 'queued', scheduled_for = $2::timestamptz, error = null, started_at = null where id = $1`,
      [row.id, when.toISOString()]
    );
    notifyChannels('Easy FB Poster', `Posting limit reached (${usage24.limit}/24h, ${usage1h.limit}/h) — ${row.file_name} rescheduled for ${when.toLocaleString()}`);
      return true;
    }

  const serverMode = license.isServerMode();

  let pageToken = null;
  const pageId = row.page_id;
  if (!serverMode) {
    const resolved = await resolvePageAcrossAccounts(row.page_id, row.user_id);
    if (!resolved) {
      await pool.query(`update queue set status = 'failed', error = 'Page not connected — reconnect its account token' where id = $1`, [row.id]);
      notifyChannels('Easy FB Poster', `Failed: ${row.file_name} - page not connected`);
      return true;
    }
    pageToken = resolved.pageToken;
  }
  if (!fs.existsSync(row.file_path)) {
    await pool.query(`update queue set status = 'failed', error = 'Video file not found - check folder path' where id = $1`, [row.id]);
    notifyChannels('Easy FB Poster', `Failed: ${row.file_name} - video file not found`);
    return true;
  }

  let videoWarn = '';
  try {
    const probe = await validateVideo(row.file_path);
    if (probe?.landscape) videoWarn = ' (landscape video — crops to 9:16)';
  } catch (err) {
    await pool.query(`update queue set status = 'failed', error = $2 where id = $1`, [row.id, String(err.message || err).slice(0, 500)]);
    notifyChannels('Easy FB Poster', `Failed: ${row.file_name} - ${String(err.message || err).slice(0, 120)}`);
    return true;
  }

  if (serverMode) {
    return postViaServer(row, pageId, videoWarn);
  }

  const session = row.upload_video_id ? {
    videoId: row.upload_video_id,
    offset: Number(row.upload_offset || 0),
    sessionAt: row.upload_session_at ? new Date(row.upload_session_at).getTime() : 0,
  } : null;

  // Duplicate shield #2: a previous attempt may have actually PUBLISHED this reel
  // on Facebook but died right after (crash, restart, verify timeout). Before
  // resuming or re-finishing that upload session, ask Facebook for its real
  // status — if it is already live, record success instead of posting twice.
  if (session?.videoId) {
    try {
      const st = await getUploadStatus({ videoId: session.videoId, token: pageToken });
      if (st?.publishing_phase?.publish_status === 'published') {
        const permalink = await getVideoPermalink({ videoId: session.videoId, token: pageToken });
        await pool.query(
          `update queue set status = 'posted', fb_post_id = $2, fb_permalink = $3, error = null, posted_at = now(),
           upload_video_id = null, upload_offset = 0, upload_session_at = null
           where id = $1`,
          [row.id, session.videoId, permalink || `https://www.facebook.com/${pageId}/videos/${session.videoId}`]
        );
        logInfo('[SCHED] already published on Facebook — marked posted without re-upload', { file: row.file_name });
      notifyChannels('Easy FB Poster', `Already on Facebook — skipped duplicate of ${row.file_name}`);
      await logPosted(row, permalink);
      await cleanupAfterPost(row);
      return true;
    }
  } catch (e) { logError('[SCHED] FB status probe failed, continuing normal flow', { error: e.message, rowId: row.id }); }
  }

  let lastSession = session;
  try {
    const { postId, videoId, permalink } = await postWithRetry({
      pageId,
      pageToken,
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
        } catch (e) { logError('[SCHED] progress save failed', { error: e.message, rowId: row.id }); }
      },
    });
    const viewUrl = permalink || `https://www.facebook.com/${pageId}/videos/${videoId}`;
    await pool.query(
      `update queue set status = 'posted', fb_post_id = $2, fb_permalink = $3, posted_at = now(),
       upload_video_id = null, upload_offset = 0, upload_session_at = null
       where id = $1`,
      [row.id, postId, viewUrl]
    );
    notifyChannels('Easy FB Poster', `Posted: ${row.file_name}${videoWarn}`);
    await logPosted(row, viewUrl);
    await cleanupAfterPost(row);
  } catch (err) {
    if (isRateLimit(err)) {
      const when = await nextDaySlot(row.user_id, row.page_id);
      await pool.query(
        `update queue set status = 'queued', scheduled_for = $2::timestamptz, error = $3, started_at = null,
         upload_video_id = null, upload_offset = 0, upload_session_at = null
         where id = $1`,
        [row.id, when.toISOString(), 'Rate limited by Facebook — rescheduled for tomorrow']
      );
      notifyChannels('Easy FB Poster', `Rate limited by Facebook — ${row.file_name} rescheduled for ${when.toLocaleString()}`);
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
      await pool.query(`update queue set status = 'failed', error = $2 where id = $1`, [row.id, String(err.message || err).slice(0, 500)]);
    }
    notifyChannels('Easy FB Poster', `Failed: ${row.file_name} - ${String(err.message || err).slice(0, 120)}`);
  }
  return true;
}

// Server mode: upload the file to the license-server /post proxy. The FB page
// token lives ONLY on the server (encrypted), so the client cannot post without
// spending a credit. This upload is non-resumable (unlike the local path).
async function postViaServer(row, pageId, videoWarn) {
  const idempotencyKey = row.file_hash ? `${pageId}:${row.file_hash}` : `row:${row.id}`;
  try {
    const { postId } = await license.postVideo({
      pageId,
      caption: row.caption,
      filePath: row.file_path,
      fileHash: row.file_hash,
      idempotencyKey,
    });
    // Server mode holds the page token remotely, so no graph permalink lookup here.
    const viewUrl = postId ? `https://www.facebook.com/${pageId}/posts/${postId}` : null;
    await pool.query(
      `update queue set status = 'posted', fb_post_id = $2, fb_permalink = $3, posted_at = now(),
       upload_video_id = null, upload_offset = 0, upload_session_at = null
       where id = $1`,
      [row.id, postId || null, viewUrl]
    );
    notifyChannels('Easy FB Poster', `Posted (server): ${row.file_name}${videoWarn}`);
    await logPosted(row, viewUrl);
    await cleanupAfterPost(row);
  } catch (err) {
    const msg = String(err.message || err);
    if (err.insufficientCredits || err.status === 402) {
      await pool.query(
        `update queue set status = 'failed', error = 'Insufficient credits — buy more to keep posting' where id = $1`,
        [row.id]
      );
      notifyChannels('Easy FB Poster', `Out of credits — ${row.file_name} not posted. Buy more credits.`);
      return true;
    }
    if (err.status === 401) {
      await pool.query(
        `update queue set status = 'failed', error = 'Not logged in to license server — log in and retry' where id = $1`,
        [row.id]
      );
      notifyChannels('Easy FB Poster', `Login required — ${row.file_name} not posted.`);
      return true;
    }
    await pool.query(`update queue set status = 'failed', error = $2 where id = $1`, [row.id, msg.slice(0, 500)]);
    notifyChannels('Easy FB Poster', `Failed: ${row.file_name} - ${msg.slice(0, 120)}`);
  }
  return true;
}

async function runDue() {
  // Don't start a new cycle while one post is still uploading.
  if (isPosting()) return;
  // Cleanup stuck 'processing' posts. 30 min is safe for large (2GB) resumable uploads;
  // a shorter window could mark a still-uploading video as failed and cause a re-post.
  await pool.query(
    `update queue set status = 'failed', error = 'Timeout - retry manually'
     where status = 'processing' and started_at < now() - interval '30 minutes'`
  );
  // Find (user, page) pairs that currently have due videos. Limits and anti-burst
  // spacing are enforced PER PAGE so a busy page never starves or bursts another.
  const { rows: groups } = await pool.query(
    `select distinct user_id, page_id from queue
     where status = 'queued' and scheduled_for is not null and scheduled_for <= now()`
  );
  for (const { user_id, page_id } of groups) {
    if (isPosting()) break; // a post is running; wait for the next tick
    try {
      // Single account-safety gate: enforces Facebook's daily(30) + hourly(6) ceilings
      // AND the anti-burst spacing in one place, scoped to this page. Protects the
      // account during normal auto-posting and during catch-up after downtime.
      const [u24, u1h, lastPostAt] = await Promise.all([
        getUsage24h(pool, user_id, Date.now(), page_id),
        getUsage1h(pool, user_id, Date.now(), page_id),
        getLastPostAt(pool, user_id, Date.now(), page_id),
      ]);
      const decision = postDecision({
        used24h: u24.used, limit24h: u24.limit,
        used1h: u1h.used, limit1h: u1h.limit,
        blockAt24h: u24.blockAt, blockAt1h: u1h.blockAt,
        lastPostAt, now: Date.now(), spacingMs: ANTI_BURST_MIN_MS,
      });
      if (!decision.allowed) {
        console.log(`[SCHED] hold ${user_id}/${page_id}: ${decision.reason} (24h ${u24.used}/${u24.limit}, 1h ${u1h.used}/${u1h.limit})`);
        continue;
      }
      const { rows: due } = await pool.query(
        `select * from queue where status = 'queued' and scheduled_for is not null and scheduled_for <= now()
         and user_id = $1 and page_id = $2
         order by scheduled_for limit 1`,
        [user_id, page_id]
      );
      if (!due.length) continue;
      await processRow(due[0]);
    } catch (e) {
      if (e.busy) break;
      console.error('[SCHED] page batch failed', user_id, page_id, e.message);
    }
  }
}

// Windows sleep/resume (or any timer stall) can skip the repeating tick. Node's
// setInterval timers are paused while the OS is asleep and do NOT replay the
// missed callbacks, so a due post would sit unnoticed until the next normal tick.
// We track the wall-clock between ticks and, when we discover the loop was
// "asleep" (a gap far larger than TICK_MS), we fire an immediate catch-up so
// nothing is skipped right after the machine wakes up.
const TICK_MS = 30_000;
let nextTickAt = Date.now() + TICK_MS;
let tickHandle = null;

function startScheduler() {
  if (tickHandle) return;
  runDue().catch(e => logError('[SCHED] first run error', { error: e.message }));
  tickHandle = setInterval(() => {
    nextTickAt = Date.now() + TICK_MS;
    runDue().catch(e => logError('[SCHED] loop error', { error: e.message }));
  }, TICK_MS);
  logInfo('[SCHED] scheduler started (30s tick, sleeps/resumes handled; NO auto-retry on failure)');
}

function stopScheduler() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
    console.log('[SCHED] scheduler stopped');
  }
}

// Wire a Node-level watchdog too: on any long stall (should not happen normally)
// force an immediate runDue. This runs through our own tick timer rather than a
// platform-specific power event, so it works the same on every OS.
setInterval(() => {
  if (Date.now() - nextTickAt > 4 * TICK_MS) {
    logWarn('[SCHED] tick stalled; forcing immediate catch-up');
    nextTickAt = Date.now() + TICK_MS;
    runDue().catch(e => logError('[SCHED] loop error on stall recovery', { error: e.message }));
  }
}, TICK_MS).unref();

async function postNow(rowId) {
  const { rows } = await pool.query('select * from queue where id = $1', [rowId]);
  if (!rows.length) throw new Error('Row not found');
  // Manual posts (including "Post All") still respect the anti-burst spacing AND the
  // global single-flight lock, so the account can never be hit by concurrent uploads.
  const took = await processRow(rows[0]);
  if (!took) throw new Error('Row is already being processed');
}

module.exports = { startScheduler, runDue, postNow, processRow, isPosting };