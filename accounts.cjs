const { pool } = require('./localdb.cjs');
const { resolvePageToken } = require('./fb.cjs');
const { resolveApiKey } = require('./aicaption.cjs');
const { mergeSettings, validatePattern, validateWeeklyPattern, validTimezone, validModelId, validCaptionMode, clampInt, nullableInt, DEFAULT_SETTINGS } = require('./scheduling.cjs');

const LOCAL_USER = 'local-user';

async function listAccounts(userId = LOCAL_USER) {
  const { rows } = await pool.query(
    'select id, name, fb_pages, token_expires_at, created_at from accounts where user_id = $1 order by created_at',
    [userId]
  );
  return rows.map(a => ({
    id: a.id,
    name: a.name,
    tokenExpiresAt: a.token_expires_at,
    hasToken: Array.isArray(a.fb_pages) && a.fb_pages.length > 0,
    pages: (a.fb_pages || []).map(p => ({ id: p.id, name: p.name })),
  }));
}

async function getAccount(accountId, userId = LOCAL_USER) {
  const { rows } = await pool.query('select * from accounts where id = $1 and user_id = $2', [accountId, userId]);
  return rows[0] || null;
}

async function createAccount(name, userId = LOCAL_USER) {
  const { rows } = await pool.query(
    'insert into accounts (user_id, name) values ($1, $2) returning id, name',
    [userId, String(name || 'Account').slice(0, 80)]
  );
  return rows[0];
}

async function renameAccount(accountId, name, userId = LOCAL_USER) {
  const { rowCount } = await pool.query(
    'update accounts set name = $3 where id = $1 and user_id = $2',
    [accountId, userId, String(name || 'Account').slice(0, 80)]
  );
  return rowCount > 0;
}

async function deleteAccount(accountId, userId = LOCAL_USER) {
  const { rowCount } = await pool.query('delete from accounts where id = $1 and user_id = $2', [accountId, userId]);
  return rowCount > 0;
}

// Attach/refresh a token on an account. Merges newly discovered pages with any
// pages already stored on this account so re-connecting the same token keeps data.
async function connectToken(accountId, token, userId = LOCAL_USER) {
  const acc = await getAccount(accountId, userId);
  if (!acc) throw new Error('Account not found');
  const { user, pages } = await resolvePageToken(token);

  const mergedById = new Map();
  for (const p of (acc.fb_pages || [])) if (p && p.id) mergedById.set(p.id, p);
  for (const p of pages) if (p && p.id) mergedById.set(p.id, { ...(mergedById.get(p.id) || {}), ...p });
  const mergedPages = [...mergedById.values()];

  await pool.query(
    `update accounts set fb_user_token = $3, fb_pages = $4::jsonb, token_expires_at = $5
     where id = $1 and user_id = $2`,
    [accountId, userId, user ? token : acc.fb_user_token, JSON.stringify(mergedPages), userExpiry(user)]
  );

  const resumed = await resumePages(mergedPages.map(p => p.id).filter(Boolean), userId, accountId);
  return { pages: mergedPages.map(p => ({ id: p.id, name: p.name })), added: pages.length, resumed };
}

// When a token reconnects to a page whose data survived an account deletion,
// re-link the queue to the current account and requeue any rows that only
// failed because the page had no connected token, so posting auto-resumes.
async function resumePages(pageIds, userId = LOCAL_USER, accountId = null) {
  if (!pageIds.length) return 0;
  if (accountId) {
    await pool.query(
      `update queue set account_id = $3 where user_id = $1 and page_id = any($2::text[])`,
      [userId, pageIds, accountId]
    );
  }
  const { rowCount } = await pool.query(
    `update queue set status = 'queued', error = null, started_at = null,
       scheduled_for = coalesce(scheduled_for, now())
     where user_id = $1 and page_id = any($2::text[])
       and status = 'failed'
       and error = 'Page not connected — reconnect its account token'`,
    [userId, pageIds]
  );
  return rowCount;
}

// Remove the token from an account WITHOUT deleting the account or its queue/stats.
async function disconnectToken(accountId, userId = LOCAL_USER) {
  await pool.query(
    'update accounts set fb_user_token = null, token_expires_at = null where id = $1 and user_id = $2',
    [accountId, userId]
  );
  return true;
}

// Expiry Facebook actually reports for the connected user token. null when the
// credential is a page token (those carry no expiring user session), so the UI
// shows "Token active" rather than a made-up 60-day countdown.
function userExpiry(user) {
  const d = user && user.expiresAt;
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
}

// Validate the currently stored token and extend its expiry by 60 days.
// Does NOT touch queue/pages — just confirms the token still works.
// Renew the credentials posting actually uses: per-page tokens (see
// resolvePageAcrossAccounts), not just the user token.
async function refreshToken(accountId, userId = LOCAL_USER) {
  const acc = await getAccount(accountId, userId);
  if (!acc) throw new Error('Account not found');
  const token = acc.fb_user_token;
  if (!token) throw new Error('No token connected — reconnect this account first');

  const { fetchFreshPageTokens, checkTokenScopes, getTokenExpiry } = require('./fb.cjs');

  let fresh;
  try {
    fresh = await fetchFreshPageTokens(token);
  } catch (e) {
    if (/expired|invalid|session/i.test(String(e.message || ''))) {
      throw new Error('Facebook rejected the stored token — reconnect this account');
    }
    throw new Error(`Could not reach Facebook to renew tokens: ${e.message}`);
  }
  if (!fresh.length) throw new Error('Facebook returned no pages for this token — reconnect this account');

  const byId = new Map(fresh.map(p => [String(p.id), p]));
  const stored = Array.isArray(acc.fb_pages) ? acc.fb_pages : [];
  const renewed = [];
  const missing = [];
  const failed = [];

  for (const p of stored) {
    if (!p || !p.id) continue;
    const f = byId.get(String(p.id));
    if (!f) {
      missing.push(p.name || String(p.id));
      renewed.push(p); // keep the old entry so the page stays usable in the UI
      continue;
    }
    const scope = await checkTokenScopes(f.access_token);
    if (!scope.isValid) {
      failed.push(p.name || String(p.id));
      renewed.push({ ...p, access_token: f.access_token, expiresAt: scope.expiresAt });
      continue;
    }
    if (!scope.hasPost) {
      failed.push(`${p.name || p.id} (no pages_manage_posts)`);
      renewed.push({ ...p, access_token: f.access_token, expiresAt: scope.expiresAt });
      continue;
    }
    renewed.push({ ...p, name: f.name || p.name, access_token: f.access_token, expiresAt: scope.expiresAt });
  }

  const userExpiresAt = await getTokenExpiry(token).catch(() => null);
  const pageExpiries = renewed.map(p => p.expiresAt).filter(d => d instanceof Date && !Number.isNaN(d.getTime()));
  const earliest = pageExpiries.length
    ? new Date(Math.min(...pageExpiries.map(d => d.getTime())))
    : userExpiresAt;

  await pool.query(
    `update accounts set fb_pages = $3::jsonb, token_expires_at = $4 where id = $1 and user_id = $2`,
    [accountId, userId, JSON.stringify(renewed), earliest]
  );

  const message = failed.length
    ? `${renewed.length - failed.length}/${renewed.length} page token(s) renewed — problem with: ${failed.join(', ')}`
    : missing.length
      ? `${renewed.length - missing.length}/${renewed.length} page token(s) renewed — no longer visible to this user token: ${missing.join(', ')}`
      : `${renewed.length} page token(s) renewed`;

  return { ok: !failed.length && !missing.length, renewed: renewed.length - failed.length - missing.length, message, expiresAt: earliest };
}

// ---------- Per-page settings ----------

async function getAppAiKey(userId = LOCAL_USER) {
  const { rows } = await pool.query('select ai_api_key from app_config where user_id = $1', [userId]);
  return resolveApiKey(process.env, rows[0]?.ai_api_key);
}

async function setAppAiKey(key, userId = LOCAL_USER) {
  await pool.query(
    `insert into app_config (user_id, ai_api_key) values ($1, $2)
     on conflict (user_id) do update set ai_api_key = excluded.ai_api_key`,
    [userId, String(key || '').slice(0, 200)]
  );
}

// Returns fully-merged settings for a page (falls back to defaults). The AI key
// is global (app_config) and stitched in so downstream code keeps working.
async function getPageSettings(pageId, userId = LOCAL_USER) {
  const { rows } = await pool.query('select * from page_settings where user_id = $1 and page_id = $2', [userId, pageId]);
  const aiKey = await getAppAiKey(userId);
  return mergeSettings({ ...(rows[0] || {}), ai_api_key: aiKey });
}

async function savePageSettings(pageId, body, userId = LOCAL_USER) {
  const pattern = validatePattern(body.pattern);
  if (!pattern) throw new Error('Pattern required — at least one valid time like 12:00');
  const jitterMin = Math.min(120, Math.max(0, Number(body.jitter_min) || 0));
  // Normalised through mergeSettings, the same function every READ goes through, rather than
  // clamped a second time here. Two copies of a range are how a saved value and a scheduled
  // value drift apart, and the drift only shows up as a page posting at the wrong time.
  const s = mergeSettings({
    reels_per_day: Math.min(4, Math.max(1, Number(body.reels_per_day) || 3)),
    min_gap_minutes: Math.min(240, Math.max(60, Number(body.min_gap_minutes) || 120)),
    jitter_min: jitterMin,
    jitter_max: Math.min(120, Math.max(jitterMin, Number(body.jitter_max) || 0)),
    pattern,
    auto_schedule: body.auto_schedule === true,
    ai_enabled: body.ai_enabled === true,
    // The account decides which models exist (GET /api/ai/models asks it); this file only decides
    // whether what arrived could be an id at all. An unknown-but-well-formed id is stored, because
    // refusing it here is what made the saved model a lie: the retired default came back.
    ai_model: validModelId(body.ai_model) ? String(body.ai_model).trim() : DEFAULT_SETTINGS.ai_model,
    // The vision model is the one that reads the clip, and until now nothing wrote the column
    // migration v9 added, so the Settings dropdown was decoration over `s.ai_vision_model ||
    // VISION_MODEL`. Empty means "use the app default", which is what captionCompose already does.
    ai_vision_model: validModelId(body.ai_vision_model) ? String(body.ai_vision_model).trim() : DEFAULT_SETTINGS.ai_vision_model,
    delete_after_post: body.delete_after_post !== false,
    weekly_enabled: body.weekly_enabled === true,
    weekly_pattern: validateWeeklyPattern(body.weekly_pattern),
    sync_folder: typeof body.sync_folder === 'string' ? body.sync_folder.trim().slice(0, 1000) : '',
    timezone: validTimezone(body.timezone) ? body.timezone : DEFAULT_SETTINGS.timezone,
    ai_prompt: typeof body.ai_prompt === 'string' ? body.ai_prompt.slice(0, 2000) : '',
    import_batch_size: require('./importWindow.cjs').normalizeBatchSize(body.import_batch_size),
    // How many decoded frames go to the model. The provider bills a flat 2048 tokens per image,
    // so this is the difference between a folder import fitting in a day's budget and one that
    // spends its whole budget before the third clip.
    ai_frames: clampInt(body.ai_frames, 1, 3, DEFAULT_SETTINGS.ai_frames),
    // 'vision' reads the clip, 'custom' writes from the owner's own prompt without looking at it,
    // 'off' asks nothing of anyone. Anything else is 'vision' - a page cannot be left in a mode
    // this app does not implement.
    ai_caption_mode: validCaptionMode(body.ai_caption_mode),
    jitter_big_min: clampInt(body.jitter_big_min, 0, 60, DEFAULT_SETTINGS.jitter_big_min),
    jitter_big_max: clampInt(body.jitter_big_max, 0, 60, DEFAULT_SETTINGS.jitter_big_max),
    jitter_big_pct: clampInt(body.jitter_big_pct, 0, 100, DEFAULT_SETTINGS.jitter_big_pct),
    // Explicit null clears the override and puts the page back under its own reels_per_day.
    daily_page_cap: nullableInt(body.daily_page_cap, 0, 20),
  });
  await pool.query(
    `insert into page_settings (user_id, page_id, reels_per_day, min_gap_minutes, jitter_min, jitter_max, pattern, auto_schedule, ai_enabled, ai_model, ai_vision_model, delete_after_post, weekly_enabled, weekly_pattern, sync_folder, timezone, ai_prompt, import_batch_size, ai_frames, ai_caption_mode, jitter_big_min, jitter_big_max, jitter_big_pct, daily_page_cap, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24, now())
     on conflict (user_id, page_id) do update set
       reels_per_day = excluded.reels_per_day,
       min_gap_minutes = excluded.min_gap_minutes,
       jitter_min = excluded.jitter_min,
       jitter_max = excluded.jitter_max,
       pattern = excluded.pattern,
       auto_schedule = excluded.auto_schedule,
       ai_enabled = excluded.ai_enabled,
       ai_model = excluded.ai_model,
       ai_vision_model = excluded.ai_vision_model,
       delete_after_post = excluded.delete_after_post,
       weekly_enabled = excluded.weekly_enabled,
       weekly_pattern = excluded.weekly_pattern,
       sync_folder = excluded.sync_folder,
       timezone = excluded.timezone,
       ai_prompt = excluded.ai_prompt,
       import_batch_size = excluded.import_batch_size,
       ai_frames = excluded.ai_frames,
       ai_caption_mode = excluded.ai_caption_mode,
       jitter_big_min = excluded.jitter_big_min,
       jitter_big_max = excluded.jitter_big_max,
       jitter_big_pct = excluded.jitter_big_pct,
       daily_page_cap = excluded.daily_page_cap,
       updated_at = now()`,
    [userId, pageId, s.reels_per_day, s.min_gap_minutes, s.jitter_min, s.jitter_max, JSON.stringify(s.pattern),
     s.auto_schedule, s.ai_enabled, s.ai_model, s.ai_vision_model, s.delete_after_post, s.weekly_enabled,
     s.weekly_pattern ? JSON.stringify(s.weekly_pattern) : null, s.sync_folder, s.timezone, s.ai_prompt,
     s.import_batch_size, s.ai_frames, s.ai_caption_mode, s.jitter_big_min, s.jitter_big_max,
     s.jitter_big_pct, s.daily_page_cap]
  );
  return s;
}

// Given a page id, find which account owns it and return {accountId, pageToken, pageName}.
async function resolvePageAcrossAccounts(pageId, userId = LOCAL_USER) {
  const { rows } = await pool.query('select id, fb_pages from accounts where user_id = $1', [userId]);
  for (const a of rows) {
    const page = (a.fb_pages || []).find(p => p.id === pageId);
    if (page && page.access_token) return { accountId: a.id, pageToken: page.access_token, pageName: page.name };
  }
  return null;
}

// Ask Facebook, right now, whether this page's stored token can still publish.
// Auto-pilot hands days of posting to a token nobody is watching, so this is the
// gate in front of it — and the answer for turning auto-pilot back on later.
async function checkPageCanPost(pageId, userId = LOCAL_USER) {
  const { verifyPageForAutopilot } = require('./tokenGate.cjs');
  const resolved = await resolvePageAcrossAccounts(pageId, userId);
  if (!resolved) {
    return { ok: false, reason: 'No account is connected for this page. Add its Facebook token first, then turn on auto-pilot.' };
  }
  const account = await getAccount(resolved.accountId, userId);
  return verifyPageForAutopilot({ account, pageId, deps: { checkTokenScopes: require('./fb.cjs').checkTokenScopes } });
}

module.exports = {
  LOCAL_USER,
  listAccounts, getAccount, createAccount, renameAccount, deleteAccount,
  connectToken, disconnectToken, resumePages, refreshToken,
  getAppAiKey, setAppAiKey, getPageSettings, savePageSettings, resolvePageAcrossAccounts,
  checkPageCanPost,
};
