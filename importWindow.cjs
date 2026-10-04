// Rolling import window: a page only ever holds `import_batch_size` active queue
// rows. New folder content is admitted just enough to top the window back up as
// posts clear it, so a 500-video folder never becomes a 500-row queue.

const DEFAULT_IMPORT_BATCH = 25;
const MIN_IMPORT_BATCH = 1;
const MAX_IMPORT_BATCH = 200;

function normalizeBatchSize(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < MIN_IMPORT_BATCH) return DEFAULT_IMPORT_BATCH;
  return Math.min(MAX_IMPORT_BATCH, n);
}

// `items` is the folder in display order. `inWindow: true` marks content that
// already owns a queue row (the folder rename moved its path), so it is relinked
// instead of consuming a slot.
function planAdmission({ batch, active, items }) {
  const size = normalizeBatchSize(batch);
  const used = Math.max(0, Math.floor(Number(active) || 0));
  let room = Math.max(0, size - used);
  const admit = [];
  const waiting = [];
  const inWindow = [];
  for (const item of items || []) {
    if (item.inWindow) { inWindow.push(item.name); continue; }
    if (room > 0) { admit.push(item.name); room--; } else waiting.push(item.name);
  }
  return { admit, waiting, inWindow, room };
}

module.exports = { DEFAULT_IMPORT_BATCH, MIN_IMPORT_BATCH, MAX_IMPORT_BATCH, normalizeBatchSize, planAdmission };
