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

function removeSourceFiles(rows, uploadRoot, optedIn) {
  let sourceRemoved = 0;
  for (const row of rows) {
    if (!shouldRemoveSourceFile(row.file_path, uploadRoot, optedIn)) continue;
    try { fs.unlinkSync(row.file_path); sourceRemoved++; } catch { /* already gone */ }
  }
  return sourceRemoved;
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

async function deleteQueuedVideo(pool, { id, userId, pageId, deleteSource, uploadRoot }) {
  const rows = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `delete from queue where id = $1 and user_id = $2 and page_id = $3 and status in ('queued','failed','duplicate') returning file_path, file_hash, file_name`,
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
  const sourceRemoved = removeSourceFiles(rows, uploadRoot, deleteSource);
  return { deleted: rows.length, sourceRemoved };
}

async function clearPostedVideos(pool, { userId, pageId, deleteAfterPost, uploadRoot }) {
  const rows = await withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `delete from queue where user_id = $1 and page_id = $2 and status = 'posted' returning file_path, file_hash, file_name`,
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

  const sourceRemoved = removeSourceFiles(rows, uploadRoot, deleteAfterPost);
  return { cleared: rows.length, sourceRemoved };
}

module.exports = { shouldRemoveSourceFile, deleteQueuedVideo, clearPostedVideos };
