const fs = require('fs');

const API = 'v26.0';
const CHUNK_SIZE = 8 * 1024 * 1024;
const SESSION_TTL = 60 * 60 * 1000;
const TIMEOUTS = { start: 30_000, chunk: 600_000, finish: 30_000, status: 30_000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fbGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  return res.json();
}

async function safeJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); }
  catch { return { _raw: String(text).slice(0, 200), _status: res.status }; }
}

function toFbError(body, fallback) {
  const e = body?.error?.error || body?.error || {};
  const err = new Error(e.message || fallback);
  err.code = e.code;
  err.type = e.type;
  err.isTransient = e.is_transient === true;
  return err;
}

function classifyError(err) {
  const msg = String(err?.message || '');
  const code = err?.code;
  const transient = !code
    || code === 368
    || err?.isTransient === true
    || /rate limit|temporarily|timeout|aborted|fetch failed|socket hang/i.test(msg);
  return { code, transient, message: msg, offset: err?.offset };
}

function isRateLimit(err) {
  return err?.code === 368 ||
    /\(#368\)|rate limit|temporarily blocked|temporarily unavailable/i.test(String(err?.message || ''));
}

async function checkTokenScopes(token) {
  const dbg = await fbGet(`https://graph.facebook.com/${API}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`);
  const scopes = dbg?.data?.scopes || [];
  const hasPost = scopes.includes('pages_manage_posts') || scopes.includes('publish_video');
  return { hasPost, scopes };
}

async function validateToken(token) {
  try {
    const me = await fbGet(`https://graph.facebook.com/${API}/me?fields=id&access_token=${encodeURIComponent(token)}`);
    return !!(me && !me.error && me.id);
  } catch {
    return false;
  }
}

async function resolvePageToken(token) {
  const me = await fbGet(`https://graph.facebook.com/${API}/me?fields=name,id&access_token=${encodeURIComponent(token)}`);
  if (!me || me.error || !me.id) throw new Error(me?.error?.message || 'Invalid Facebook token');
  const accounts = await fbGet(`https://graph.facebook.com/${API}/me/accounts?fields=id,name,access_token&access_token=${encodeURIComponent(token)}`);
  const pages = (accounts?.data || []).filter(p => p.access_token);
  if (pages.length) {
    const { hasPost } = await checkTokenScopes(pages[0].access_token);
    if (!hasPost) throw new Error('Token is missing pages_manage_posts permission. Regenerate your token with pages_manage_posts scope enabled in Meta Business Suite or Graph API Explorer.');
    return { user: { id: me.id, name: me.name }, page: pages[0], pages };
  }
  const info = await fbGet(`https://graph.facebook.com/${API}/${me.id}?fields=name,id,access_token&access_token=${encodeURIComponent(token)}`);
  if (info && !info.error && info.access_token) {
    const { hasPost } = await checkTokenScopes(info.access_token);
    if (!hasPost) throw new Error('Page token is missing pages_manage_posts permission. Regenerate your token with pages_manage_posts scope enabled.');
    const page = { id: info.id, name: info.name, access_token: info.access_token };
    return { user: null, page, pages: [page] };
  }
  throw new Error(accounts?.error?.message || 'No pages found — token needs pages_manage_posts permission');
}

async function getUploadStatus({ videoId, token }) {
  const res = await fetch(`https://graph.facebook.com/${API}/${videoId}?fields=status&access_token=${encodeURIComponent(token)}`, {
    signal: AbortSignal.timeout(TIMEOUTS.status),
  });
  const j = await safeJson(res);
  return j?.status || {};
}

async function uploadChunks({ token, videoId, filePath, fromOffset, fileSize, onProgress }) {
  let offset = fromOffset;
  const fd = fs.openSync(filePath, 'r');
  const uploadUrl = `https://rupload.facebook.com/video-upload/${API}/${videoId}`;
  try {
    while (offset < fileSize) {
      const len = Math.min(CHUNK_SIZE, fileSize - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);
      let uploaded = false;
      let realigned = false;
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
          if (attempt === 2) throw Object.assign(new Error(`upload interrupted at ${offset} bytes: ${e.message}`), { code: 'NETWORK', offset, videoId, sessionAt: Date.now() });
          await sleep(3000 * (attempt + 1));
          continue;
        }
        if (res.status >= 200 && res.status < 300 && !body.error) {
          const bt = Number(body.bytes_transferred ?? body.bytes_transfered);
          offset = Number.isFinite(bt) && bt > offset ? bt : offset + len;
          uploaded = true;
        } else {
          const err = toFbError(body, `upload failed at ${offset} bytes`);
          const offsetMsg = `${body?.error?.type || ''} ${body?.error?.message || ''} ${body?.type || ''}`;
          if (!realigned && /offsetinvalid/i.test(offsetMsg)) {
            realigned = true;
            try {
              const st = await getUploadStatus({ videoId, token });
              const real = Number(st?.uploading_phase?.bytes_transferred ?? st?.uploading_phase?.bytes_transfered);
              if (Number.isFinite(real) && real >= 0 && real <= fileSize && real !== offset) {
                offset = real;
                break; // re-read buffer at the new offset in the outer loop
              }
            } catch { /* status check failed — fall through to normal error handling */ }
          }
          if (classifyError(err).transient && attempt < 2) {
            await sleep(3000 * (attempt + 1));
          } else {
            err.offset = offset;
            err.videoId = videoId;
            err.sessionAt = Date.now();
            throw err;
          }
        }
      }
      onProgress && await onProgress(offset, videoId);
    }
  } finally {
    fs.closeSync(fd);
  }
  return offset;
}

async function verifyPublished({ videoId, token, tries, delay }) {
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

async function publishVideo({ pageId, pageToken, filePath, caption, session, onProgress, verifyTries = 4, verifyDelay = 8000 }) {
  const size = fs.statSync(filePath).size;
  const base = `https://graph.facebook.com/${API}/${pageId}/video_reels`;

  let videoId = session?.videoId || null;
  let offset = session?.offset || 0;
  const expired = !!videoId && (Date.now() - Number(session?.sessionAt || 0)) > SESSION_TTL;
  if (expired) { videoId = null; offset = 0; }

  if (!videoId) {
    const startRes = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: pageToken, upload_phase: 'start', video_file_size: size }),
      signal: AbortSignal.timeout(TIMEOUTS.start),
    });
    const start = await safeJson(startRes);
    if (!start.video_id || !start.upload_url) throw toFbError(start, 'start phase failed');
    videoId = start.video_id;
  }

  if (offset < size) {
    offset = await uploadChunks({ token: pageToken, videoId, filePath, fromOffset: offset, fileSize: size, onProgress });
  }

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
  if (!postId) {
    const err = toFbError(fin, 'finish phase failed');
    err.offset = offset;
    err.videoId = videoId;
    err.sessionAt = Date.now();
    throw err;
  }

  const publish = await verifyPublished({ videoId, token: pageToken, tries: verifyTries, delay: verifyDelay });
  if (publish === 'draft' || publish === 'failed') {
    throw Object.assign(new Error('Facebook did not publish the reel — check Meta Business Suite (drafts/failed videos)'), { code: 'DRAFT', offset, videoId });
  }

  return {
    postId,
    url: `https://www.facebook.com/reel/${postId}`,
    session: { videoId, offset, sessionAt: Date.now() },
    publishStatus: publish,
  };
}

module.exports = { fbGet, safeJson, toFbError, classifyError, isRateLimit, validateToken, resolvePageToken, publishVideo, getUploadStatus, CHUNK_SIZE, SESSION_TTL };