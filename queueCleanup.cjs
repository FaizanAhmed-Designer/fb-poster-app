const fs = require('fs');
const path = require('path');

// Files under uploads/ are copies this app made, so they always go with the row.
// Anything else is the user's original source video and only goes when they
// opted in — deleteSource for an explicit delete, delete_after_post for a
// posted one. The trailing separator matters: without it a sibling directory
// named "uploads-archive" would be treated as inside "uploads".
function shouldRemoveSourceFile(filePath, uploadRoot, optedIn) {
  if (!filePath) return false;
  if (filePath.startsWith(uploadRoot + path.sep)) return true;
  return !!optedIn;
}

// Deleting a queued video used to mean unlinking a file. A hosted row's bytes live in
// someone else's storage and are billed by the gigabyte-month, so "the row is gone" and
// "the space is back" are two different facts - and the second one fails quietly forever
// if nothing counts it. `orphaned` is an asset the row no longer points at; `failed` is
// one we tried to remove and could not. Both are reported, neither is thrown: the row is
// already deleted, and a storage hiccup must not come back as a failed delete.
async function removeSourceFiles(rows, uploadRoot, optedIn, store) {
  let removed = 0; let orphaned = 0; let failed = 0;
  for (const row of rows || []) {
    if (row.storage_kind && row.storage_kind !== 'file') {
      if (!store) { orphaned++; continue; }
      if (!row.storage_ref) { orphaned++; continue; }
      try {
        const r = await store.delete(row.storage_ref);
        if (r && r.deleted) removed++; else failed++;
      } catch { failed++; }
      continue;
    }
    if (!shouldRemoveSourceFile(row.file_path, uploadRoot, optedIn)) continue;
    try { fs.unlinkSync(row.file_path); removed++; } catch { /* already gone */ }
  }
  return { removed, orphaned, failed };
}

// The queue row and its suppression log must change together. Deleting the row
// without recording the hash lets the next folder load re-import a video the
// user explicitly removed, and the previous `.catch(() => {})` hid exactly that
// failure — the delete had already committed by the time the insert failed.
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

async function deleteQueuedVideo(pool, { id, userId, pageId, deleteSource, uploadRoot, store }) {
  const rows = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `delete from queue where id = $1 and user_id = $2 and page_id = $3 and status in ('queued','failed','duplicate') returning file_path, file_hash, file_name, storage_kind, storage_ref`,
      [id, userId, pageId]
    );
    for (const row of rows) {
      if (!row.file_hash) continue;
      await client.query(
        `insert into deleted_log (user_id, page_id, file_hash, file_name)
         values ($1,$2,$3,$4) on conflict (user_id, page_id, file_hash) do nothing`,
        [userId, pageId, row.file_hash, row.file_name || '']
      );
    }
    return rows;
  });

  // Unlinking happens after the commit: the filesystem cannot be rolled back,
  // so doing it inside would risk deleting a file for a row that comes back.
  const cleanup = await removeSourceFiles(rows, uploadRoot, deleteSource, store);
  return { deleted: rows.length, sourceRemoved: cleanup.removed, orphaned: cleanup.orphaned, failed: cleanup.failed };
}

async function clearPostedVideos(pool, { userId, pageId, deleteAfterPost, uploadRoot, store }) {
  const rows = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `delete from queue where user_id = $1 and page_id = $2 and status = 'posted' returning file_path, file_hash, file_name, storage_kind, storage_ref`,
      [userId, pageId]
    );
    for (const row of rows) {
      if (!row.file_hash) continue;
      await client.query(
        `insert into posted_log (user_id, page_id, file_hash, file_name)
         values ($1,$2,$3,$4) on conflict (user_id, page_id, file_hash) do nothing`,
        [userId, pageId, row.file_hash, row.file_name || '']
      );
    }
    return rows;
  });

  const cleanup = await removeSourceFiles(rows, uploadRoot, deleteAfterPost, store);
  return { cleared: rows.length, sourceRemoved: cleanup.removed, orphaned: cleanup.orphaned, failed: cleanup.failed };
}

module.exports = { shouldRemoveSourceFile, removeSourceFiles, deleteQueuedVideo, clearPostedVideos };
