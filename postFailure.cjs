// Posting failures split in two, because the user's recovery is different:
//   permanent — the video can never post as it stands (file gone, unreadable,
//               page disconnected, no credits). It stays 'failed' with a reason
//               and is never retried, so it cannot silently block the window.
//   retryable — the attempt failed for a transient reason. It goes back to the
//               END of that page's schedule and gets retried until the budget runs out.
// Call sites tag the error with a flag; the flags are the contract, not the text.

const MAX_POST_ATTEMPTS = 3;

const REASONS = {
  missingFile: 'Video file is missing from the folder, so it will not be posted. Put the file back at that path or delete the row.',
  invalidVideo: 'Video could not be read — it is corrupt or not a valid MP4, so it will not be posted.',
  pageDisconnected: 'Page is not connected to an account token. Reconnect it, then retry this video.',
  insufficientCredits: 'Not enough credits to post. Top up, then retry this video.',
  loginRequired: 'Not logged in to the posting server. Sign in, then retry this video.',
};

function clip(text) {
  return String(text || '').slice(0, 500);
}

function classifyFailure(err) {
  const e = err || {};
  if (e.missingFile) return { kind: 'permanent', reason: REASONS.missingFile };
  if (e.invalidVideo) return { kind: 'permanent', reason: REASONS.invalidVideo };
  if (e.pageDisconnected) return { kind: 'permanent', reason: REASONS.pageDisconnected };
  if (e.insufficientCredits || e.status === 402) return { kind: 'permanent', reason: REASONS.insufficientCredits };
  if (e.status === 401) return { kind: 'permanent', reason: REASONS.loginRequired };
  return { kind: 'retryable', reason: clip(e.message || e) || 'Unknown posting error' };
}

// `attempts` is how many times this row has already been tried, counting this one.
function shouldRetry(classification, attempts) {
  if (!classification || classification.kind !== 'retryable') return false;
  return Math.max(0, Number(attempts) || 0) < MAX_POST_ATTEMPTS;
}

// The single string the user reads in the queue row. Permanent failures show only
// the reason; a retry says which attempt just failed and when the next one is.
function failureNote(classification, attempts, when) {
  const used = Math.max(1, Math.floor(Number(attempts) || 1));
  if (classification && classification.kind === 'permanent') return classification.reason;
  const reason = (classification && classification.reason) || 'Unknown posting error';
  if (!when) return `No more attempts (${used} tried, limit ${MAX_POST_ATTEMPTS}): ${reason}. Fix the cause, then press Retry.`;
  return `Attempt ${used} of ${MAX_POST_ATTEMPTS} failed (${reason}) — moved to the end of the queue for ${when.toLocaleString()}.`;
}

module.exports = { MAX_POST_ATTEMPTS, REASONS, classifyFailure, shouldRetry, failureNote };
