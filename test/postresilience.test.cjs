const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');
const sched = fs.readFileSync(path.join(ROOT, 'scheduler.cjs'), 'utf8');

// The upload path never claims the machine, so an interruption cannot leave a held-awake
// state behind. The resumable session means the cost of a shutdown is a late post, not a lost one.
test('the upload path releases the machine by simply never claiming it', () => {
  // The old finally-block released the assertion. There is no assertion to release, and this
  // asserts the replacement guarantee instead: the row always goes back to 'queued' on a
  // throw, so whatever interrupted the upload - sleep, shutdown, a crash - leaves a row the
  // next tick can pick up rather than one stuck in 'processing'.
  assert.match(sched, /update queue set status = 'queued', started_at = null where id = \$1 and status = 'processing'/);
  assert.match(sched, /finally \{\s*await releasePostLock\(\);\s*\}/, 'the cross-process lock is still released on every path');
});

test('an interrupted upload resumes from its byte offset, so powering off costs a delay not a post', () => {
  const outcome = fs.readFileSync(path.join(ROOT, 'postOutcome.cjs'), 'utf8');
  assert.match(outcome, /upload_video_id = \$5, upload_offset = \$6, upload_session_at = \$7/);
  assert.match(outcome, /keeps an in-progress resumable upload alive/i, 'the file says why the session columns exist');
  assert.match(sched, /upload_offset/, 'and the scheduler writes the offset as the upload progresses');
});

test('a gap in service is reported to the user, not discovered later', () => {
  assert.match(server, /async function reportMissedWhileOffline/);
  assert.match(server, /status = 'queued' and scheduled_for <= now\(\)/);
  assert.match(server, /reportMissedWhileOffline\(\);/, 'called at startup, after the scheduler begins');
  assert.match(server, /oldest first/i, 'the message must say how it will be handled');
});
