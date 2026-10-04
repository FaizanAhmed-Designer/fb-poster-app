const fs = require('fs');
const { pool } = require('./localdb.cjs');
const { licenseMode } = require('./config/mode.cjs');

const LOCAL_USER = 'local-user';

function serverUrl() {
  return (process.env.LICENSE_SERVER_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
}

// Delegates to config/mode.cjs so APP_MODE is parsed in exactly one place. The answer is
// unchanged: 'server' or 'local'. A 'hosted' run answers 'local' here on purpose - it
// posts with the owner's own tokens, not through the license server.
function getMode() {
  return licenseMode();
}

function isServerMode() {
  return getMode() === 'server';
}

async function getSession() {
  const { rows } = await pool.query(
    'select jwt, email, credits from license_auth where user_id = $1',
    [LOCAL_USER]
  );
  return rows[0] || null;
}

async function saveSession(jwt, email, credits = 0) {
  await pool.query(
    `insert into license_auth (user_id, jwt, email, credits, updated_at)
     values ($1, $2, $3, $4, now())
     on conflict (user_id) do update set jwt = excluded.jwt, email = excluded.email,
       credits = excluded.credits, updated_at = now()`,
    [LOCAL_USER, jwt, email, credits]
  );
}

async function clearSession() {
  await pool.query('delete from license_auth where user_id = $1', [LOCAL_USER]);
}

async function updateCredits(credits) {
  await pool.query(
    'update license_auth set credits = $2, updated_at = now() where user_id = $1',
    [LOCAL_USER, credits]
  );
}

async function request(path, { method = 'GET', body = null, auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) {
    const s = await getSession();
    if (!s?.jwt) { const e = new Error('Not logged in'); e.status = 401; throw e; }
    headers.Authorization = `Bearer ${s.jwt}`;
  }
  const res = await fetch(`${serverUrl()}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function signup(email, password) {
  const r = await request('/auth/signup', { method: 'POST', body: { email, password }, auth: false });
  await saveSession(r.token, r.user.email, r.user.credits);
  return { email: r.user.email, credits: r.user.credits };
}

async function login(email, password) {
  const r = await request('/auth/login', { method: 'POST', body: { email, password }, auth: false });
  await saveSession(r.token, r.user.email, r.user.credits);
  return { email: r.user.email, credits: r.user.credits };
}

async function logout() {
  await clearSession();
}

async function me() {
  const r = await request('/me', { method: 'GET' });
  await updateCredits(r.user.credits);
  return { email: r.user.email, credits: r.user.credits };
}

async function connectFbToken(token) {
  return request('/fb/connect', { method: 'POST', body: { token } });
}

async function listServerPages() {
  return request('/fb/pages', { method: 'GET' });
}

async function checkout(priceId) {
  return request('/billing/checkout', { method: 'POST', body: { priceId } });
}

async function postVideo({ pageId, caption, filePath, fileHash, idempotencyKey }) {
  const s = await getSession();
  if (!s?.jwt) { const e = new Error('Not logged in on license server'); e.status = 401; throw e; }

  const form = new FormData();
  form.append('pageId', String(pageId));
  form.append('caption', String(caption || ''));
  form.append('fileHash', String(fileHash || ''));
  if (idempotencyKey) form.append('idempotencyKey', String(idempotencyKey));
  const blob = await fs.openAsBlob(filePath);
  form.append('video', blob, filePath.split(/[\\/]/).pop() || 'video.mp4');

  const res = await fetch(`${serverUrl()}/post`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.jwt}` },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    if (res.status === 402) err.insufficientCredits = true;
    throw err;
  }
  if (typeof data.credits === 'number') await updateCredits(data.credits);
  return { postId: data.postId, credits: data.credits, duplicate: !!data.duplicate };
}

module.exports = {
  LOCAL_USER,
  serverUrl,
  getMode,
  isServerMode,
  getSession,
  saveSession,
  clearSession,
  signup,
  login,
  logout,
  me,
  connectFbToken,
  listServerPages,
  checkout,
  postVideo,
};
