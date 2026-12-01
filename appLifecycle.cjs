// The app's own ending, as a file.
//
// The rule this repo already lives by is that the launcher stops the app and the app never
// stops the launcher: the update flow works this way (`POST /api/update/apply` writes a
// request, `start-hidden.vbs` claims it and does the swapping), and a quit has to work the
// same way for a plain reason - node cannot reliably kill the wscript that is supervising it,
// and if it somehow did, the next double-click would find no supervisor at all.
//
// So "Quit FB Poster" writes this request and node exits. The watchdog sees the request,
// stops anything still running, and exits its own loop instead of relaunching node within
// five seconds. Without that second half, a quit button would be a lie: node would come back
// on the next tick and the owner would have no way to actually stop the machine posting.
const fs = require('fs');
const path = require('path');
// The same env-overridable folder the update request lives in. Reusing it is not tidiness:
// the integration suite isolates the update state to a scratch directory, and a quit file that
// ignored that would be written into the live app root by a test.
const { stateDir } = require('./updateFeed.cjs');

const QUIT_FILE = '.quit-request.json';

function quitPath(root) { return path.join(stateDir(root), QUIT_FILE); }

// Written atomically. A half-read request would look like no request, and the watchdog would
// relaunch node on a tick while the owner is watching the app close.
function writeQuitRequest(root, body = {}) {
  const file = quitPath(root);
  const payload = { at: new Date().toISOString(), reason: String(body.reason || 'user').slice(0, 60), stopDatabase: body.stopDatabase === true };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, file);
  return payload;
}

// null when nothing is asked for. A file that cannot be parsed is treated as a request to
// stop, not as silence: the malformed case means someone pressed Quit and the write was
// interrupted, and the failure mode nobody wants is the app quietly carrying on posting.
function readQuitRequest(root) {
  const file = quitPath(root);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : { at: null, reason: 'unreadable-body', stopDatabase: false };
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return { at: null, reason: 'unreadable', stopDatabase: false };
  }
}

function clearQuitRequest(root) {
  try { fs.rmSync(quitPath(root), { force: true }); } catch { /* already gone */ }
}

// What is actually at stake when the owner asks to quit, in the two numbers that mean
// something: how many clips are still waiting, and how soon one of them is due. This is the
// sentence the confirm shows, and it has to be true at the moment it is read - which is why
// it comes from the queue and not from anything cached.
async function quitConsequence(pool, userId, now = Date.now()) {
  const { rows } = await pool.query(
    `select count(*)::int as queued,
            count(*) filter (where scheduled_for is not null and scheduled_for <= $2::timestamptz + interval '24 hours') as next24h,
            count(*) filter (where status = 'processing') as inFlight,
            min(scheduled_for) filter (where status = 'queued' and scheduled_for > now()) as nextDue
       from queue
      where user_id = $1 and status in ('queued','processing')`,
    [userId, new Date(now).toISOString()]
  );
  const r = rows[0] || {};
  return {
    queued: Number(r.queued || 0),
    next24h: Number(r.next24h || 0),
    inFlight: Number(r.inFlight || 0),
    nextDue: r.nextDue || null,
  };
}

// The one sentence the owner reads before committing. It names what stops, because "Quit"
// next to a queue of 272 videos is not obviously "no more posts until you reopen this".
function quitSentence(c) {
  if (c.inFlight > 0) {
    return `A video is uploading right now. Quitting stops it where it stands - it resumes from that point the next time FB Poster is running.`;
  }
  if (!c.queued) return 'Nothing is queued, so quitting costs no posts.';
  if (!c.next24h) return `${c.queued} video(s) are queued but none is scheduled within 24 hours, so quitting now costs nothing today.`;
  return `${c.next24h} of ${c.queued} queued video(s) are scheduled in the next 24 hours. Quitting stops them posting until you open FB Poster again.`;
}

module.exports = { QUIT_FILE, quitPath, writeQuitRequest, readQuitRequest, clearQuitRequest, quitConsequence, quitSentence };
