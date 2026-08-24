const { pool } = require('./db.cjs');
const { encrypt, decrypt } = require('./vault.cjs');

const API = 'v26.0';

async function fbGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  return res.json();
}

async function checkTokenScopes(token) {
  const dbg = await fbGet(`https://graph.facebook.com/${API}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`);
  const scopes = dbg?.data?.scopes || [];
  return scopes.includes('pages_manage_posts') || scopes.includes('publish_video');
}

// Resolve every page + page token from a user token, then store each page
// token encrypted on the server. The raw token NEVER touches our DB in clear.
async function resolveAndStore(userId, userToken) {
  const me = await fbGet(`https://graph.facebook.com/${API}/me?fields=name,id&access_token=${encodeURIComponent(userToken)}`);
  if (!me || me.error || !me.id) throw new Error(me?.error?.message || 'Invalid Facebook token');
  const accounts = await fbGet(`https://graph.facebook.com/${API}/me/accounts?fields=id,name,access_token&access_token=${encodeURIComponent(userToken)}`);
  const pages = (accounts?.data || []).filter(p => p.access_token);
  if (!pages.length) throw new Error('No pages found — token needs pages_manage_posts permission');
  if (!await checkTokenScopes(pages[0].access_token)) {
    throw new Error('Token is missing pages_manage_posts permission.');
  }
  const stored = [];
  for (const p of pages) {
    const { cipher, iv, tag } = encrypt(p.access_token);
    await pool.query(
      `insert into fb_tokens (user_id, page_id, page_name, token_cipher, token_iv, token_tag, updated_at)
       values ($1,$2,$3,$4,$5,$6, now())
       on conflict (user_id, page_id) do update set
         page_name = excluded.page_name,
         token_cipher = excluded.token_cipher,
         token_iv = excluded.token_iv,
         token_tag = excluded.token_tag,
         updated_at = now()`,
      [userId, p.id, p.name || '', cipher, iv, tag]
    );
    stored.push({ id: p.id, name: p.name });
  }
  return stored;
}

async function listPages(userId) {
  const { rows } = await pool.query(
    'select page_id, page_name from fb_tokens where user_id = $1 order by page_name',
    [userId]
  );
  return rows.map(r => ({ id: r.page_id, name: r.page_name }));
}

// Returns the decrypted page token — used ONLY internally at post time.
async function getPageToken(userId, pageId) {
  const { rows } = await pool.query(
    'select token_cipher, token_iv, token_tag from fb_tokens where user_id = $1 and page_id = $2',
    [userId, pageId]
  );
  if (!rows[0]) return null;
  return decrypt({ cipher: rows[0].token_cipher, iv: rows[0].token_iv, tag: rows[0].token_tag });
}

async function deletePage(userId, pageId) {
  await pool.query('delete from fb_tokens where user_id = $1 and page_id = $2', [userId, pageId]);
}

module.exports = { resolveAndStore, listPages, getPageToken, deletePage };
