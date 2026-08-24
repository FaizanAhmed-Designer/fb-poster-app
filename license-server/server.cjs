require('dotenv').config();
const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('express');
const multer = require('multer');

const { pool, init } = require('./db.cjs');
const auth = require('./auth.cjs');
const credits = require('./credits.cjs');
const fbstore = require('./fbstore.cjs');
const billing = require('./billing.cjs');
const { publishReel } = require('./fbpublish.cjs');

const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || '0.0.0.0';
const CREDITS_PER_POST = 1;

const app = express();

// Stripe webhook needs the RAW body, so register it BEFORE express.json().
app.post('/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const event = billing.verifyWebhook(req.body, req.headers['stripe-signature']);
    const result = await billing.handleEvent(event);
    res.json({ received: true, ...result });
  } catch (e) {
    res.status(400).json({ error: `Webhook error: ${e.message}` });
  }
});

app.use(express.json({ limit: '1mb' }));

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 1024 * 1024 * 1024 } });

app.get('/health', (req, res) => res.json({ ok: true }));

// ---------- Auth ----------
app.post('/auth/signup', async (req, res) => {
  try {
    const r = await auth.signup(req.body?.email, req.body?.password);
    res.json({ ok: true, token: r.token, user: r.user });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/auth/login', async (req, res) => {
  try {
    const r = await auth.login(req.body?.email, req.body?.password);
    res.json({ ok: true, token: r.token, user: r.user });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/me', auth.authMiddleware, async (req, res) => {
  res.json({ user: { id: req.user.id, email: req.user.email, credits: req.user.credits } });
});

// ---------- Credits ----------
app.get('/credits', auth.authMiddleware, async (req, res) => {
  res.json({ credits: await credits.getBalance(req.user.id) });
});

// ---------- FB pages (token stays server-side, encrypted) ----------
app.post('/fb/connect', auth.authMiddleware, async (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (!token) return res.status(400).json({ error: 'Token required' });
  try {
    const pages = await fbstore.resolveAndStore(req.user.id, token);
    res.json({ ok: true, pages });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/fb/pages', auth.authMiddleware, async (req, res) => {
  res.json({ pages: await fbstore.listPages(req.user.id) });
});

app.delete('/fb/pages/:pageId', auth.authMiddleware, async (req, res) => {
  await fbstore.deletePage(req.user.id, req.params.pageId);
  res.json({ ok: true });
});

// ---------- The credit-gated post proxy ----------
// Client uploads the video file here. Credit is reserved atomically BEFORE
// posting; refunded if the post fails. The FB token never leaves the server,
// so a client cannot post without spending a credit.
app.post('/post', auth.authMiddleware, upload.single('video'), async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const caption = String(req.body?.caption || '');
  const fileHash = String(req.body?.fileHash || '');
  const idempotencyKey = String(req.body?.idempotencyKey || '') || null;
  const filePath = req.file?.path;

  const cleanup = () => { if (filePath) fs.promises.unlink(filePath).catch(() => {}); };

  if (!pageId || !filePath) { cleanup(); return res.status(400).json({ error: 'pageId and video file required' }); }

  // Idempotency: if this key already succeeded, return the prior result.
  if (idempotencyKey) {
    const { rows } = await pool.query(
      `select status, fb_post_id from post_log where user_id = $1 and idempotency_key = $2`,
      [req.user.id, idempotencyKey]
    );
    if (rows[0] && rows[0].status === 'posted') {
      cleanup();
      return res.json({ ok: true, postId: rows[0].fb_post_id, duplicate: true });
    }
  }

  const pageToken = await fbstore.getPageToken(req.user.id, pageId);
  if (!pageToken) { cleanup(); return res.status(400).json({ error: 'Page not connected on server' }); }

  const client = await pool.connect();
  let reserved = false;
  let logId = null;
  try {
    await client.query('begin');
    reserved = await credits.reserveCredits(client, req.user.id, CREDITS_PER_POST, 'post', idempotencyKey);
    if (!reserved) {
      await client.query('rollback');
      cleanup();
      return res.status(402).json({ error: 'Insufficient credits' });
    }
    const { rows } = await client.query(
      `insert into post_log (user_id, page_id, file_hash, idempotency_key, status, credits_spent)
       values ($1,$2,$3,$4,'processing',$5) returning id`,
      [req.user.id, pageId, fileHash, idempotencyKey, CREDITS_PER_POST]
    );
    logId = rows[0].id;
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    client.release();
    cleanup();
    if (e.code === '23505') return res.status(409).json({ error: 'Duplicate request in progress' });
    return res.status(500).json({ error: e.message });
  }
  client.release();

  try {
    const { postId } = await publishReel({ pageId, pageToken, filePath, caption });
    await pool.query(
      `update post_log set status = 'posted', fb_post_id = $2, updated_at = now() where id = $1`,
      [logId, postId]
    );
    cleanup();
    res.json({ ok: true, postId, credits: await credits.getBalance(req.user.id) });
  } catch (e) {
    // Post failed — refund the reserved credit atomically.
    const refundClient = await pool.connect();
    try {
      await refundClient.query('begin');
      await credits.refundCredits(refundClient, req.user.id, CREDITS_PER_POST, 'post_refund', idempotencyKey);
      await refundClient.query(
        `update post_log set status = 'failed', credits_spent = 0, error = $2, updated_at = now() where id = $1`,
        [logId, String(e.message).slice(0, 500)]
      );
      await refundClient.query('commit');
    } catch (re) {
      await refundClient.query('rollback');
    } finally {
      refundClient.release();
    }
    cleanup();
    res.status(502).json({ error: `Post failed: ${e.message}` });
  }
});

// ---------- Billing ----------
app.post('/billing/checkout', auth.authMiddleware, async (req, res) => {
  try {
    const r = await billing.createCheckout(req.user.id, String(req.body?.priceId || ''));
    res.json({ ok: true, url: r.url });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/billing/success', (req, res) => res.send('Payment successful — credits will appear shortly. You can close this tab.'));
app.get('/billing/cancel', (req, res) => res.send('Payment cancelled.'));

init().then(() => {
  app.listen(PORT, HOST, () => {
    console.log(`[LICENSE-SERVER] listening on http://${HOST}:${PORT}`);
  });
}).catch(e => {
  console.error('[LICENSE-SERVER] DB init failed:', e.message);
  process.exit(1);
});
