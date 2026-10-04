const { classifyFailure, shouldRetry, failureNote } = require('./postFailure.cjs');

// Writes what a failed posting attempt means onto the queue row. Kept separate from
// the scheduler so the branching (park vs requeue, which columns move, whether a
// resumable upload survives) is testable with a stub pool.
//
// `when` is only consulted for a retry; a parked row keeps the time it had. A
// caller that has to plan the slot itself can pass `slotFor` instead, which is only
// awaited when the outcome really is a retry.
// `session` keeps an in-progress resumable upload alive so a 2GB video restarts
// where it stopped instead of re-uploading.
async function recordFailure({ pool, row, err, when = null, slotFor = null, session = null }) {
  const cls = classifyFailure(err);
  const attempts = Math.max(1, Number(row.attempts || 0) + 1);
  const retry = cls.kind === 'retryable' && shouldRetry(cls, attempts);
  if (retry && !when && !slotFor) throw new Error('recordFailure: a retry needs the slot it was rescheduled to');
  if (retry && !when) when = await slotFor();
  const note = failureNote(cls, attempts, retry ? when : null);

  const sessionSet = session
    ? `upload_video_id = $5, upload_offset = $6, upload_session_at = $7`
    : `upload_video_id = null, upload_offset = 0, upload_session_at = null`;
  const sessionVals = session
    ? [session.videoId || null, Number(session.offset || 0), new Date(session.sessionAt || Date.now()).toISOString()]
    : [];

  const sql = retry
    ? `update queue set status = 'queued', scheduled_for = $4::timestamptz, error = $2, attempts = $3,
                            started_at = null, ${sessionSet}
                      where id = $1`
    : `update queue set status = 'failed', error = $2, attempts = $3,
                            started_at = null, ${sessionSet}
                      where id = $1`;
  const params = retry
    ? [row.id, note, attempts, new Date(when).toISOString(), ...sessionVals]
    : [row.id, note, attempts, ...sessionVals];
  await pool.query(sql, params);
  return { kind: cls.kind, reason: cls.reason, retry, attempts, when: retry ? new Date(when) : null, note };
}

module.exports = { recordFailure };
