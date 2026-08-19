const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
require('dotenv').config();

process.on('uncaughtException', (err) => {
  console.error('[CRASH] Uncaught Exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[CRASH] Unhandled Rejection:', reason);
  process.exit(1);
});

const app = express();
app.use(express.json({ limit: '2mb' }));

const LOCAL_USER = 'local-user';

const UPLOAD_ROOT = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
const MAX_FOLDER_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

function hashFile(fp) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(fp);
    s.on('data', d => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'privacy-policy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'terms.html')));
app.get('/health', (req, res) => res.json({ ok: true, service: 'fb-poster', now: new Date().toISOString() }));
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'fb-poster', now: new Date().toISOString() }));

const { resolvePageToken } = require('./fb.cjs');
const { pool, init } = require('./localdb.cjs');
const { startScheduler, postNow } = require('./scheduler.cjs');

const { DEFAULT_SETTINGS, mergeSettings, validatePattern, planSchedule } = require('./scheduling.cjs');
const { getUsage24h, getUsage1h } = require('./limits.cjs');

async function getSettings() {
  const { rows } = await pool.query('select * from settings where user_id = $1', [LOCAL_USER]);
  return mergeSettings(rows[0]);
}

// ---------- Facebook ----------

app.post('/api/fb/connect', async (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (!token) return res.status(400).json({ error: 'Token required' });
  try {
    const { user, page, pages } = await resolvePageToken(token);
    await pool.query(
      `insert into fb_profile (user_id, fb_user_token, fb_page_token, fb_page_id, fb_page_name, fb_pages, token_expires_at)
       values ($1,$2,$3,$4,$5,$6, now() + interval '60 days')
       on conflict (user_id) do update set
         fb_user_token = excluded.fb_user_token,
         fb_page_token = excluded.fb_page_token,
         fb_page_id = excluded.fb_page_id,
         fb_page_name = excluded.fb_page_name,
         fb_pages = excluded.fb_pages,
         token_expires_at = excluded.token_expires_at`,
      [LOCAL_USER, user ? token : null, page.access_token, page.id, page.name, JSON.stringify(pages)]
    );
    res.json({ connected: true, page: { id: page.id, name: page.name }, pages: pages.map(p => ({ id: p.id, name: p.name })) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/fb/status', async (req, res) => {
  const { rows } = await pool.query('select * from fb_profile where user_id = $1', [LOCAL_USER]);
  const p = rows[0];
  res.json({
    connected: !!(p?.fb_page_id),
    page: p?.fb_page_id ? { id: p.fb_page_id, name: p.fb_page_name } : null,
    pages: (p?.fb_pages || []).map(x => ({ id: x.id, name: x.name })),
    tokenExpiresAt: p?.token_expires_at || null,
  });
});

app.post('/api/fb/select', async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const { rows } = await pool.query('select fb_pages from fb_profile where user_id = $1', [LOCAL_USER]);
  const pages = rows[0]?.fb_pages || [];
  const page = pages.find(p => p.id === pageId);
  if (!page) return res.status(400).json({ error: 'Page not found' });
  await pool.query('update fb_profile set fb_page_id = $1, fb_page_name = $2, fb_page_token = $3 where user_id = $4',
    [page.id, page.name, page.access_token, LOCAL_USER]);
  res.json({ ok: true, page: { id: page.id, name: page.name } });
});

app.post('/api/fb/disconnect', async (req, res) => {
  await pool.query('delete from fb_profile where user_id = $1', [LOCAL_USER]);
  res.json({ ok: true, connected: false });
});

// ---------- Settings ----------

app.get('/api/settings', async (req, res) => {
  res.json(await getSettings());
});

app.post('/api/settings', async (req, res) => {
  const b = req.body || {};
  const pattern = validatePattern(b.pattern);
  if (!pattern) return res.status(400).json({ error: 'Pattern required — at least one valid time like 12:00' });
  const s = {
    reels_per_day: Math.min(4, Math.max(1, Number(b.reels_per_day) || 3)),
    min_gap_minutes: Math.min(240, Math.max(60, Number(b.min_gap_minutes) || 120)),
    jitter_min: Math.min(120, Math.max(0, Number(b.jitter_min) || 10)),
    jitter_max: Math.min(120, Math.max(Number(b.jitter_min) || 10, Number(b.jitter_max) || 60)),
    pattern,
    auto_schedule: b.auto_schedule !== false,
  };
  await pool.query(
    `insert into settings (user_id, reels_per_day, min_gap_minutes, jitter_min, jitter_max, pattern, auto_schedule, updated_at)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7, now())
     on conflict (user_id) do update set
       reels_per_day = excluded.reels_per_day,
       min_gap_minutes = excluded.min_gap_minutes,
       jitter_min = excluded.jitter_min,
       jitter_max = excluded.jitter_max,
       pattern = excluded.pattern,
       auto_schedule = excluded.auto_schedule,
       updated_at = now()`,
    [LOCAL_USER, s.reels_per_day, s.min_gap_minutes, s.jitter_min, s.jitter_max, JSON.stringify(s.pattern), s.auto_schedule]
  );
  res.json({ ok: true });
});

// ---------- Folder load (direct filesystem access) ----------

app.post('/api/folder/load', async (req, res) => {
  const folder = String(req.body?.path || '').trim();
  if (!folder) return res.status(400).json({ error: 'Folder path required' });
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return res.status(400).json({ error: 'Folder not found or not accessible' }); }

  const files = entries.filter(e => e.isFile() && /\.mp4$/i.test(e.name)).map(e => e.name);
  let captionMap = {};
  const meta = entries.find(e => e.isFile() && /^metadata\.json$/i.test(e.name));
  if (meta) {
    try { captionMap = JSON.parse(fs.readFileSync(path.join(folder, meta.name), 'utf8').replace(/^\uFEFF/, '')); } catch { /* ignore */ }
  }
  const queued = [], duplicates = [], tooBig = [];
  for (const name of files) {
    const fp = path.join(folder, name);
    const stat = fs.statSync(fp);
    if (stat.size > MAX_FOLDER_VIDEO_BYTES) { tooBig.push(name); continue; }
    const hash = await hashFile(fp);
    const caption = String(captionMap[name] || captionMap[name.toLowerCase()] || '').slice(0, 2200);
    try {
      const { rows } = await pool.query(
        `insert into queue (user_id, file_path, file_name, file_hash, caption, file_size)
         values ($1,$2,$3,$4,$5,$6) returning id, created_at`,
        [LOCAL_USER, fp, name, hash, caption, stat.size]
      );
      queued.push(rows[0].id);
    } catch (e) {
      if (e.code === '23505') duplicates.push(name);
      else return res.status(500).json({ error: e.message });
    }
  }
  let scheduled = 0;
  const s = await getSettings();
  if (s.auto_schedule && queued.length) {
    const { rows } = await pool.query(`update queue set status = 'queued', scheduled_for = $2::timestamptz where id = $1 returning scheduled_for`, [queued[0], new Date()]);
    const times = planSchedule(s, queued.length, new Date());
    for (let i = 0; i < queued.length; i++) {
      if (times[i]) await pool.query('update queue set scheduled_for = $2 where id = $1', [queued[i], times[i].toISOString()]);
    }
    scheduled = Math.min(queued.length, times.length);
  }
  res.json({ queued: queued.length, duplicates: duplicates.length, scheduled, skipped: files.length - queued.length - duplicates.length - tooBig.length, tooBig: tooBig.length });
});

// ---------- Queue ----------

app.get('/api/queue', async (req, res) => {
  const { rows } = await pool.query(
    'select * from queue where user_id = $1 order by created_at desc limit 500',
    [LOCAL_USER]
  );
  res.json({ rows });
});

app.get('/api/limits', async (req, res) => {
  res.json(await getUsage24h(pool, LOCAL_USER));
});

app.get('/api/schedule/preview', async (req, res) => {
  const s = await getSettings();
  const { rows } = await pool.query(
    `select file_name, scheduled_for, status from queue
     where user_id = $1 and status in ('queued','processing') and scheduled_for is not null
     order by scheduled_for`,
    [LOCAL_USER]
  );
  const days = [];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  for (let i = 0; i < 7; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString('en-US', { weekday: 'short' });
    const slots = (s.pattern || []).slice(0, s.reels_per_day);
    const posts = rows
      .filter(r => {
        const rd = new Date(r.scheduled_for);
        return rd.getFullYear() === d.getFullYear() && rd.getMonth() === d.getMonth() && rd.getDate() === d.getDate();
      })
      .map(r => {
        const rd = new Date(r.scheduled_for);
        return {
          time: `${String(rd.getHours()).padStart(2, '0')}:${String(rd.getMinutes()).padStart(2, '0')}`,
          name: r.file_name,
          status: r.status,
        };
      });
    days.push({ date: iso, label, slots, posts });
  }
  res.json({ days });
});

async function budgetBlock() {
  const [u24, u1h] = await Promise.all([getUsage24h(pool, LOCAL_USER), getUsage1h(pool, LOCAL_USER)]);
  if (u24.used >= u24.limit || u1h.used >= u1h.limit) {
    return {
      blocked: true,
      limits: { daily: u24, hourly: u1h },
      message: `Posting limit reached (${u24.limit}/24h, ${u1h.limit}/h) — remaining posts move to tomorrow`,
    };
  }
  return { blocked: false, limits: { daily: u24, hourly: u1h } };
}

app.post('/api/queue/:id/now', async (req, res) => {
  const b = await budgetBlock();
  if (b.blocked) return res.status(429).json({ error: b.message, limits: b.limits });
  try {
    await postNow(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(e.message === 'Row is already being processed' ? 409 : 400).json({ error: e.message });
  }
});

app.post('/api/queue/:id/retry', async (req, res) => {
  const b = await budgetBlock();
  if (b.blocked) return res.status(429).json({ error: b.message, limits: b.limits });
  try {
    await postNow(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(e.message === 'Row is already being processed' ? 409 : 400).json({ error: e.message });
  }
});

app.patch('/api/queue/:id/schedule', async (req, res) => {
  const when = new Date(req.body?.scheduled_for);
  if (isNaN(when)) return res.status(400).json({ error: 'Bad time' });
  await pool.query(
    `update queue set scheduled_for = $3 where id = $1 and user_id = $2 and status in ('queued','failed')`,
    [req.params.id, LOCAL_USER, when.toISOString()]
  );
  res.json({ ok: true });
});

app.patch('/api/queue/:id/caption', async (req, res) => {
  const caption = String(req.body?.caption || '').slice(0, 2200);
  await pool.query(
    `update queue set caption = $3 where id = $1 and user_id = $2 and status in ('queued','failed')`,
    [req.params.id, LOCAL_USER, caption]
  );
  res.json({ ok: true });
});

app.delete('/api/queue/:id', async (req, res) => {
  const { rows } = await pool.query(
    `delete from queue where id = $1 and user_id = $2 and status in ('queued','failed','duplicate') returning file_path`,
    [req.params.id, LOCAL_USER]
  );
  for (const row of rows) {
    if (row.file_path && row.file_path.startsWith(UPLOAD_ROOT + path.sep)) {
      fs.unlink(row.file_path, () => {});
    }
  }
  res.json({ ok: true });
});

// ---------- Manual upload (dropzone fallback) ----------

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_ROOT),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`),
});
const upload = multer({ storage, limits: { fileSize: 500 * 1024 * 1024 } });

app.post('/api/upload', upload.fields([{ name: 'files', maxCount: 200 }, { name: 'metadata', maxCount: 1 }]), async (req, res) => {
  const uploaded = (req.files?.files || []);
  const files = uploaded.filter(f => /\.mp4$/i.test(f.originalname));
  const skipped = uploaded.filter(f => !/\.mp4$/i.test(f.originalname)).map(f => f.originalname);
  let captionMap = {};
  const metaFile = req.files?.metadata?.[0];
  const metaText = metaFile ? fs.readFileSync(metaFile.path, 'utf8') : String(req.body.metadata || '');
  try { captionMap = JSON.parse(metaText.replace(/^\uFEFF/, '')); } catch { /* ignore */ }
  const queued = [], duplicates = [];
  for (const f of files) {
    const hash = await hashFile(f.path);
    const caption = String(captionMap[f.originalname] || captionMap[f.originalname.toLowerCase()] || '').slice(0, 2200);
    try {
      const { rows } = await pool.query(
        `insert into queue (user_id, file_path, file_name, file_hash, caption, file_size)
         values ($1,$2,$3,$4,$5,$6) returning id`,
        [LOCAL_USER, f.path, f.originalname, hash, caption, f.size]
      );
      queued.push(rows[0].id);
    } catch (e) {
      if (e.code === '23505') { duplicates.push(f.originalname); fs.unlinkSync(f.path); }
      else return res.status(500).json({ error: e.message });
    }
  }
  const s = await getSettings();
  let scheduled = 0;
  if (s.auto_schedule && queued.length) {
    const times = planSchedule(s, queued.length, new Date());
    for (let i = 0; i < queued.length; i++) {
      if (times[i]) await pool.query('update queue set scheduled_for = $2 where id = $1', [queued[i], times[i].toISOString()]);
    }
    scheduled = Math.min(queued.length, times.length);
  }
  res.json({ rows: [], queued: queued.length, duplicates, skipped, scheduled });
});

// ---------- Thumbnail (resolve file path from DB only) ----------

app.get('/uploads/:id', async (req, res) => {
  const m = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(req.params.id);
  if (!m) return res.status(400).json({ error: 'Bad id' });
  const { rows } = await pool.query('select file_path from queue where id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  res.sendFile(rows[0].file_path, err => { if (err && !res.headersSent) res.status(404).json({ error: 'File missing' }); });
});

// ---------- Static + start ----------

app.use((req, res, next) => {
  if (/\.(js|css|html)$/i.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 8081;
init().then(() => {
  console.log('[FB-POSTER] DB init OK, starting HTTP server...');
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[FB-POSTER] listening on http://0.0.0.0:${PORT}`);
    console.log('[FB-POSTER] Starting scheduler...');
    const { startScheduler } = require('./scheduler.cjs');
    startScheduler();
    console.log('[FB-POSTER] Scheduler started OK');
  });
  server.on('error', (err) => console.error('[FB-POSTER] Server error:', err));
}).catch(e => {
  console.error('[FB-POSTER] DB init failed:', e.message);
  process.exit(1);
});