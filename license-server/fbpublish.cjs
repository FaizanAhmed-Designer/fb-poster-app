const fs = require('fs');

const API = 'v26.0';
const CHUNK_SIZE = 8 * 1024 * 1024;
const TIMEOUTS = { start: 30_000, chunk: 600_000, finish: 30_000, status: 30_000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function safeJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); }
  catch { return { _raw: String(text).slice(0, 200), _status: res.status }; }
}

function toFbError(body, fallback) {
  const e = body?.error?.error || body?.error || {};
  const err = new Error(e.message || fallback);
  err.code = e.code;
  return err;
}

async function getUploadStatus({ videoId, token }) {
  const res = await fetch(`https://graph.facebook.com/${API}/${videoId}?fields=status&access_token=${encodeURIComponent(token)}`, {
    signal: AbortSignal.timeout(TIMEOUTS.status),
  });
  const j = await safeJson(res);
  return j?.status || {};
}

async function uploadChunks({ token, videoId, filePath, fileSize }) {
  let offset = 0;
  const fd = fs.openSync(filePath, 'r');
  const uploadUrl = `https://rupload.facebook.com/video-upload/${API}/${videoId}`;
  try {
    while (offset < fileSize) {
      const len = Math.min(CHUNK_SIZE, fileSize - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);
      let uploaded = false;
      for (let attempt = 0; attempt < 3 && !uploaded; attempt++) {
        let res, body;
        try {
          res = await fetch(uploadUrl, {
            method: 'POST',
            headers: {
              Authorization: `OAuth ${token}`,
              'Content-Type': 'video/mp4',
              'Content-Length': String(len),
              'X-Entity-Length': String(fileSize),
              Offset: String(offset),
              'File-Size': String(fileSize),
            },
            body: buf,
            signal: AbortSignal.timeout(TIMEOUTS.chunk),
          });
          body = await safeJson(res);
        } catch (e) {
          if (attempt === 2) throw new Error(`upload interrupted at ${offset}: ${e.message}`);
          await sleep(3000 * (attempt + 1));
          continue;
        }
        if (res.status >= 200 && res.status < 300 && !body.error) {
          const bt = Number(body.bytes_transferred ?? body.bytes_transfered);
          offset = Number.isFinite(bt) && bt > offset ? bt : offset + len;
          uploaded = true;
        } else if (attempt === 2) {
          throw toFbError(body, `upload failed at ${offset}`);
        } else {
          await sleep(3000 * (attempt + 1));
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return offset;
}

async function verifyPublished({ videoId, token, tries = 4, delay = 8000 }) {
  let last = 'processing';
  for (let i = 0; i < tries; i++) {
    const st = await getUploadStatus({ videoId, token });
    const pub = st?.publishing_phase?.publish_status || 'processing';
    if (pub === 'published') return 'published';
    if (pub === 'draft') return 'draft';
    if (st?.publishing_phase?.status === 'failed') return 'failed';
    last = pub;
    await sleep(delay);
  }
  return last;
}

// Publish a reel from a local file (already uploaded to the server) using the
// server-held page token. Returns { postId }.
async function publishReel({ pageId, pageToken, filePath, caption }) {
  const size = fs.statSync(filePath).size;
  const base = `https://graph.facebook.com/${API}/${pageId}/video_reels`;

  const startRes = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ access_token: pageToken, upload_phase: 'start', video_file_size: size }),
    signal: AbortSignal.timeout(TIMEOUTS.start),
  });
  const start = await safeJson(startRes);
  if (!start.video_id) throw toFbError(start, 'start phase failed');
  const videoId = start.video_id;

  await uploadChunks({ token: pageToken, videoId, filePath, fileSize: size });

  const finRes = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      access_token: pageToken,
      upload_phase: 'finish',
      video_id: videoId,
      video_state: 'PUBLISHED',
      description: caption || '',
    }),
    signal: AbortSignal.timeout(TIMEOUTS.finish),
  });
  const fin = await safeJson(finRes);
  const postId = fin.post_id || (fin.success ? videoId : null);
  if (!postId) throw toFbError(fin, 'finish phase failed');

  const publish = await verifyPublished({ videoId, token: pageToken });
  if (publish === 'draft' || publish === 'failed') {
    throw new Error('Facebook did not publish the reel (draft/failed)');
  }
  return { postId };
}

module.exports = { publishReel };
