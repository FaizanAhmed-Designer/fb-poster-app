const fs = require('fs');
const { pool } = require('./localdb.cjs');
const { postWithRetry, isRateLimit } = require('./publisher.cjs');
const { notifyChannels } = require('./notify.cjs');
const { getUsage24h, getUsage1h, getLastPostAt, antiBurstWaitMs, ANTI_BURST_MIN_MS, GLOBAL_SPACING_MS, postDecision, postedOnZonedDay, getPostedTimesOnPage, pageDailyCapOf } = require('./limits.cjs');
const { planSchedule, nextFreeStart } = require('./scheduling.cjs');
const { recordFailure } = require('./postOutcome.cjs');

// The machine is never held awake. An upload that loses to sleep or a shutdown is not lost:
// the resumable session writes `upload_offset`/`upload_video_id` as it goes, and the next tick
// picks the same byte offset back up, so the cost of the owner powering off is a late post -
// not a failed one, and not a dialog every 5 minutes.
const { validateVideo } = require('./validateVideo.cjs');
const { isRemote, sourceFor, rowProblem } = require('./mediaSource.cjs');
const { storageFor } = require('./storage/index.cjs');

// The scheduler only needs storage to reclaim an asset after a successful post, so the
// object is built on first use rather than at require time: importing this module in a
// tool that never posts should not need CLOUDINARY_URL to exist.
let schedulerStore = null;
function storage() {
  if (!schedulerStore) schedulerStore = storageFor(process.env, { uploadRoot: process.env.UPLOAD_DIR || require('path').join(__dirname, 'uploads') });
  return schedulerStore;
}
const { createSingleFlight } = require('./singleflight.cjs');
const { getUploadStatus, getVideoPermalink } = require('./fb.cjs');
const { getPageSettings, resolvePageAcrossAccounts } = require('./accounts.cjs');
const license = require('./licenseClient.cjs');
const { logInfo, logWarn, logError } = require('./logger.cjs');
const { advisoryLockKey } = require('./localdb.cjs');

// Cross-process posting lock. The single-flight gate above only sees this process;
// a dev instance pointed at the same database as prod (operator mistake, restore
// rehearsal, migration dry-run) would otherwise post the same reel twice, since the
// instance lock at boot only stops the second copy from starting at all. The lock is
// session-scoped on a dedicated client, so a crash releases it when the session dies.
let postLockClient = null;
const POST_LOCK_KEY = advisoryLockKey('fb-poster-scheduler-post');
async function acquirePostLock() {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('select pg_try_advisory_lock($1) as got', [POST_LOCK_KEY]);
    if (!rows[0].got) { client.release(); return null; }
    postLockClient = client;
    return client;
  } catch (e) {
    client.release();
    throw e;
  }
}
async function releasePostLock() {
  if (!postLockClient) return;
  const c = postLockClient; postLockClient = null;
  try { await c.query('select pg_advisory_unlock($1)', [POST_LOCK_KEY]); } catch { /* session teardown releases it */ }
  try { c.release(); } catch { /* already gone */ }
}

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
    // A stored asset is reclaimed through storage, not the filesystem. Nothing here throws:
    // the video is already posted, and a failed cleanup must not turn into a failed post.
    if (isRemote(row.file_path)) {
      if (!row.storage_ref) {
        logWarn('[SCHED] posted video has no storage id — its bytes cannot be reclaimed', { file: row.file_name });
        return;
      }
      try {
        const r = await storage().delete(row.storage_ref);
        if (r && r.deleted) logInfo('[SCHED] deleted stored video after post', { file: row.file_name, ref: row.storage_ref });
        else logWarn('[SCHED] storage did not confirm the delete', { file: row.file_name, result: r && r.result });
      } catch (e) { logWarn('[SCHED] storage delete failed, asset still billed', { error: e.message, ref: row.storage_ref }); }
      return;
    }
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

// Where a retried video goes: behind everything this page has already planned, so
// one bad upload cannot jump the queue and burst the account. Overdue slots (a
// missed night because the PC was off) are in the past and do not push the retry
// out — it lands on the next real slot instead, still behind that backlog.
async function tailSlot(userId, pageId, now = new Date()) {
  try {
    const s = await getPageSettings(pageId, userId);
    const { rows } = await pool.query(
      `select scheduled_for from queue
        where user_id = $1 and page_id = $2 and status in ('queued','processing') and scheduled_for is not null`,
      [userId, pageId]
    );
    const start = nextFreeStart(s, rows.map(r => r.scheduled_for), now) || now;
    const times = planSchedule(s, 1, start);
    if (times && times[0]) return times[0];
  } catch (e) {
    logError('[SCHED] tailSlot planning failed, using next day slot', { error: e.message, userId, pageId });
  }
  return nextDaySlot(userId, pageId, now);
}

// One place decides what a failed attempt means, so the queue row always tells the
// truth: 'failed' + why it will never post, or 'queued' + when it will be retried.
// Only a real retry pays for planning a slot. `session` keeps a resumable upload
// alive when there is one.
async function handleFailure(row, err, session) {
  let out;
  try {
    out = await recordFailure({
      pool, row, err, session,
      slotFor: () => tailSlot(row.user_id, row.page_id),
    });
  } catch (e) {
    logError('[SCHED] failure record failed', { error: e.message, rowId: row.id });
    return;
  }
  if (out.retry) {
    logInfo('[SCHED] video moved to end of queue for retry', { file: row.file_name, attempt: out.attempts, when: out.when.toISOString() });
    notifyChannels('Easy FB Poster', `Not posted yet: ${row.file_name} — attempt ${out.attempts} failed (${out.reason}). Retrying at ${out.when.toLocaleString()}.`);
  } else {
    logInfo('[SCHED] video parked, will not post automatically', { file: row.file_name, reason: out.reason });
    notifyChannels('Easy FB Poster', `Will not post: ${row.file_name} — ${out.note}`);
  }
}

// Global single-flight lock: only ONE video may be uploading/posting at any moment
// across the whole process. This prevents overlapping scheduler ticks or a manual
// "Post Now" from ever running two uploads concurrently (which would burst the account).
const postGate = createSingleFlight();
function isPosting() { return postGate.isBusy(); }

// The one thing this file is allowed to be handed from the outside: a last chance to put a caption
// on a row before it goes out. It is a hook rather than a require('./captionCompose.cjs') because
// the caption step owns ffmpeg, the settings read and the row write, and none of those belong in
// the posting loop - but the posting loop is the moment a free-mode row is still editable.
//
// It is optional, and it is wrapped, for the same reason the caption routes answer 200 with a
// reason instead of 5xx: a reel must not fail to post because the sentence about it could not be
// written. Nothing here can stop a post.
let captionHook = null;
function setCaptionHook(fn) { captionHook = typeof fn === 'function' ? fn : null; }

async function prepareCaption(row) {
  if (!captionHook || !row) return;
  try {
    const written = await captionHook(row);
    // The hook writes the row, but the object about to be posted is this one. Without the merge the
    // caption would reach the database and still not be on the reel - a sentence written for a post
    // that already left without it.
    if (written && typeof written === 'object') Object.assign(row, written);
  } catch (e) {
    logWarn('[SCHED] the caption step did not run; the reel posts as it is',
      { rowId: row.id, error: String((e && e.message) || e).slice(0, 160) });
  }
}

async function processRow(row, opts = {}) {
  return postGate.run(async () => {
    // Hold the cross-process lock for the whole upload. If another instance holds it
    // (dev touching prod's database), this tick simply skips: its own scheduler will
    // pick the row up on a later tick once the lock is free.
    const lock = await acquirePostLock();
    if (!lock) {
      logWarn('[SCHED] another instance is posting on this database — skipping this tick');
      return false;
    }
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
    } finally {
      await releasePostLock();
    }
  });
}

// The gate every path to a post goes through - the scheduler tick, "Post Now" and "Post All" -
// which is the whole point of putting it here rather than only in runDue. A per-day ceiling that
// lives in the planner is a preference: pressing the button around it is what turned "3 videos a
// day per page" into "3 a day unless I feel like it", and on 28 pages behind one IP that is the
// shape an abuse detector sees.
//
// `force` is the owner's escape, and it is deliberate rather than silent: the route that sets it
// asks first, in a sentence that names the page and the number, because "Post Now" on a page that
// has had its three today is a thing a person may legitimately want to do and must not be able to
// do by accident.
async function pageGuard(row, { force = false } = {}) {
  const errs = [];
  if (force) return errs;
  let s = null;
  try {
    s = await getPageSettings(row.page_id, row.user_id);
  } catch (e) {
    // Fail OPEN on a settings read that did not work: the account-level ceilings below and in
    // runDue still hold, and a database that blinked must not stop someone's queue in silence.
    logError('[SCHED] page cap check could not read settings, continuing', { error: e.message, rowId: row.id });
    return errs;
  }
  try {
    const times = await getPostedTimesOnPage(pool, row.user_id, row.page_id);
    const usedToday = postedOnZonedDay(times, Date.now(), s.timezone);
    const cap = pageDailyCapOf(s);
    if (usedToday >= cap) {
      const err = new Error(`This page has already had its ${cap} post${cap === 1 ? '' : 's'} today. The next slot is tomorrow.`);
      err.pageDailyCap = true;
      err.usedToday = usedToday;
      err.pageCap = cap;
      errs.push(err);
    }
  } catch (e) {
    logError('[SCHED] page cap check failed, continuing', { error: e.message, rowId: row.id });
  }
  return errs;
}

async function doProcessRow(row, opts = {}) {
  const enforceAntiBurst = opts.enforceAntiBurst !== false;
  if (enforceAntiBurst) {
    const blocked = await pageGuard(row, { force: opts.force === true });
    if (blocked.length) throw blocked[0];

    const [lastPostAt, globalLastPostAt] = await Promise.all([
      getLastPostAt(pool, row.user_id, Date.now(), row.page_id),
      getLastPostAt(pool, row.user_id, Date.now(), null),
    ]);
    const wait = antiBurstWaitMs(lastPostAt, Date.now(), ANTI_BURST_MIN_MS);
    if (wait > 0) {
      const mins = Math.ceil(wait / 60000);
      const err = new Error(`Anti-burst protection: last post was too recent. Wait ${mins} more minute(s) to protect your account.`);
      err.antiBurst = true;
      err.waitMs = wait;
      throw err;
    }
    // The cross-page gap. Without it, "Post All" on 28 pages is 28 uploads from one machine in
    // one session, each one legal under its own page's rules, and the account-level signal
    // Facebook watches is not per page.
    //
    // Deliberately NOT covered by `force`. Forcing past a page's own daily count is the owner
    // choosing to publish one more reel; forcing past the IP gap is choosing to make twenty of
    // them arrive at once, which is the one thing they asked must not happen.
    const gap = antiBurstWaitMs(globalLastPostAt, Date.now(), GLOBAL_SPACING_MS);
    if (gap > 0) {
      const mins = Math.ceil(gap / 60000);
      const err = new Error(`Another page on this account just posted. Wait ${mins} more minute(s) so the pages do not all publish at once from one connection.`);
      err.ipSpacing = true;
      err.waitMs = gap;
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
      const err = new Error('page not connected'); err.pageDisconnected = true;
      await handleFailure(row, err);
      return true;
    }
    pageToken = resolved.pageToken;
  }
  // A remote row has no file to lose. The existsSync rule below is what tells a desktop
  // user their folder moved, and it is also what would park every hosted row forever.
  const remote = isRemote(row.file_path);
  const problem = rowProblem(row, fs.existsSync);
  if (problem) {
    const err = new Error(problem); err.missingFile = true;
    await handleFailure(row, err);
    return true;
  }

  let videoWarn = '';
  try {
    const probe = await validateVideo(row.file_path);
    if (probe?.landscape) videoWarn = ' (landscape video — crops to 9:16)';
  } catch (err) {
    // ffprobe reads a URL only as well as the CDN lets it seek, so a probe failure on a
    // remote clip says nothing about the clip. The desktop behaviour is unchanged: a local
    // file that cannot be read is a broken file and gets parked.
    if (!remote) {
      const e = new Error(String(err.message || err)); e.invalidVideo = true;
      await handleFailure(row, e);
      return true;
    }
    logWarn('[SCHED] could not probe the remote clip, posting anyway', { rowId: row.id, error: String(err.message || err) });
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
      // A desktop row still opens its file exactly as it always did; a hosted row streams
      // Range windows off the CDN. The chunk protocol below is the same for both.
      ...(remote ? { source: sourceFor(row) } : { filePath: row.file_path }),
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
    await handleFailure(row, err, resume);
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
    // classifyFailure already understands 401/402 from the license server.
    await handleFailure(row, err);
  }
  return true;
}

async function runDue() {
  // Don't start a new cycle while one post is still uploading.
  if (isPosting()) return;
  // A crash or a closed app mid-upload leaves the row in 'processing'. 30 minutes is
  // generous for a 2GB resumable upload and also stops a second running instance
  // having its live row taken away. Anything older is a dead attempt: it goes
  // through the same outcome path as any other failure, so it is retried at the end
  // of the schedule instead of being silently parked with "retry manually".
  const { rows: stuck } = await pool.query(
    `select * from queue where status = 'processing' and started_at < now() - interval '30 minutes'`
  );
  for (const row of stuck) {
    const err = new Error('The upload stopped responding — the app may have been closed while posting');
    const session = row.upload_video_id
      ? { videoId: row.upload_video_id, offset: Number(row.upload_offset || 0), sessionAt: row.upload_session_at }
      : null;
    await handleFailure(row, err, session);
  }
  // Find (user, page) pairs that currently have due videos. Limits and anti-burst
  // spacing are enforced PER PAGE so a busy page never starves or bursts another.
  const { rows: groups } = await pool.query(
    `select distinct user_id, page_id from queue
     where status = 'queued' and scheduled_for is not null and scheduled_for <= now()`
  );
  for (const { user_id, page_id } of groups) {
    if (isPosting()) break; // a post is running; wait for the next tick
    try {
      // Single account-safety gate: the page's own per-day ceiling, Facebook's daily(30) +
      // hourly(6) ceilings, the per-page anti-burst spacing and the cross-page IP gap, in one
      // place. Protects the account during normal auto-posting and during catch-up after
      // downtime.
      const s = await getPageSettings(page_id, user_id).catch(() => null);
      const [u24, u1h, lastPostAt, globalLastPostAt, postedTimes] = await Promise.all([
        getUsage24h(pool, user_id, Date.now(), page_id),
        getUsage1h(pool, user_id, Date.now(), page_id),
        getLastPostAt(pool, user_id, Date.now(), page_id),
        // The cross-page gap deliberately has no pageId: it is the only rule here that can see
        // that this account has 28 pages and just published four of them in ninety seconds.
        getLastPostAt(pool, user_id, Date.now(), null),
        getPostedTimesOnPage(pool, user_id, page_id),
      ]);
      const usedToday = s ? postedOnZonedDay(postedTimes, Date.now(), s.timezone) : 0;
      const decision = postDecision({
        used24h: u24.used, limit24h: u24.limit,
        used1h: u1h.used, limit1h: u1h.limit,
        blockAt24h: u24.blockAt, blockAt1h: u1h.blockAt,
        lastPostAt, now: Date.now(), spacingMs: ANTI_BURST_MIN_MS,
        usedToday, pageCap: s ? pageDailyCapOf(s) : undefined,
        globalLastPostAt, globalSpacingMs: GLOBAL_SPACING_MS,
      });
      if (!decision.allowed) {
        const extra = decision.reason === 'page_daily_cap'
          ? ` — this page has had its ${decision.usedToday}/${decision.pageCap} for today`
          : decision.reason === 'ip_spacing'
            ? ` — another page posted ${Math.ceil(decision.waitMs / 60000)} min ago`
            : '';
        console.log(`[SCHED] hold ${user_id}/${page_id}: ${decision.reason}${extra} (24h ${u24.used}/${u24.limit}, 1h ${u1h.used}/${u1h.limit})`);
        continue;
      }
      const { rows: due } = await pool.query(
        `select * from queue where status = 'queued' and scheduled_for is not null and scheduled_for <= now()
         and user_id = $1 and page_id = $2
         order by scheduled_for limit 1`,
        [user_id, page_id]
      );
      if (!due.length) continue;
      await prepareCaption(due[0]);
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
let watchdogHandle = null;

// Wire a Node-level watchdog: on any long stall force an immediate catch-up. It used
// to be installed at require time, so even FBPOSTER_AUTOMATION=0 (route tests, or an
// operator browsing without posting) silently ran due posts every couple of minutes.
// It now lives and dies with the scheduler itself.
function startWatchdog() {
  if (watchdogHandle) return;
  watchdogHandle = setInterval(() => {
    if (Date.now() - nextTickAt > 4 * TICK_MS) {
      logWarn('[SCHED] tick stalled; forcing immediate catch-up');
      nextTickAt = Date.now() + TICK_MS;
      runDue().catch(e => logError('[SCHED] loop error on stall recovery', { error: e.message }));
    }
  }, TICK_MS);
  watchdogHandle.unref();
}

function startScheduler() {
  if (tickHandle) return;
  nextTickAt = Date.now() + TICK_MS;
  runDue().catch(e => logError('[SCHED] first run error', { error: e.message }));
  tickHandle = setInterval(() => {
    nextTickAt = Date.now() + TICK_MS;
    runDue().catch(e => logError('[SCHED] loop error', { error: e.message }));
  }, TICK_MS);
  startWatchdog();
  logInfo('[SCHED] scheduler started (30s tick, sleeps/resumes handled; NO auto-retry on failure)');
}

function stopScheduler() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
  if (watchdogHandle) {
    clearInterval(watchdogHandle);
    watchdogHandle = null;
  }
  nextTickAt = Date.now() + TICK_MS;
  console.log('[SCHED] scheduler stopped');
}

async function postNow(rowId, { force = false } = {}) {
  const { rows } = await pool.query('select * from queue where id = $1', [rowId]);
  if (!rows.length) throw new Error('Row not found');
  // Manual posts (including "Post All") still respect the anti-burst spacing AND the
  // global single-flight lock, so the account can never be hit by concurrent uploads.
  //
  // `force` releases ONE of those: the page's own per-day count. It does not reach the
  // per-page anti-burst wait, the cross-page IP gap or the single-flight lock, because those
  // are the rules that stop a block, and the thing the owner is choosing to override is a
  // number they set for how often they like to post - not whether they can be banned.
  await prepareCaption(rows[0]);
  const took = await processRow(rows[0], { force });
  if (!took) throw new Error('Row is already being processed');
}

module.exports = { startScheduler, stopScheduler, runDue, postNow, processRow, isPosting, setCaptionHook };