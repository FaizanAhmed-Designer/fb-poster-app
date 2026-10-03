const { spawn } = require('child_process');
const path = require('path');
const { pool } = require('./localdb.cjs');

const LOCAL_USER = 'local-user';
const TOAST_SCRIPT = path.join(__dirname, 'tools', 'toast.ps1');

// Text travels through the environment, never the command line: notifications
// carry user-controlled file names and raw Facebook error strings.
function showToast(title, message) {
  if (process.platform !== 'win32') return;
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', TOAST_SCRIPT], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, FB_TOAST_TITLE: String(title || ''), FB_TOAST_BODY: String(message || '') },
    }).unref();
  } catch { /* notification is never worth crashing the scheduler */ }
}

async function sendWebhook(channel, url, body) {
  if (!url) return;
  const payload = JSON.stringify(body);
  try {
    if (channel === 'email') {
      await pool.query(`insert into webhook_log (user_id, channel, status, payload, response) values ($1,$2,'sent',$3,$4)`, [LOCAL_USER, channel, body, 'mailto link prepared']);
      return;
    }
    const https = require('https');
    const urlObj = new URL(url);
    const options = { hostname: urlObj.hostname, port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80), path: urlObj.pathname + urlObj.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } };
    const result = await new Promise((resolve, reject) => {
      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    await pool.query(`insert into webhook_log (user_id, channel, status, payload, response) values ($1,$2,'sent',$3,$4)`, [LOCAL_USER, channel, body, `HTTP ${result.status}`]);
  } catch (e) {
    try {
      await pool.query(`insert into webhook_log (user_id, channel, status, payload, response) values ($1,$2,'failed',$3,$4)`, [LOCAL_USER, channel, body, String(e.message).slice(0, 500)]);
    } catch {}
  }
}

async function notifyChannels(title, message) {
  showToast(title, message);
  try {
    const { rows } = await pool.query('select * from notification_settings where user_id = $1', [LOCAL_USER]);
    const s = rows[0];
    if (!s) return;
    const text = `${title}: ${message}`;
    if (s.discord_webhook) sendWebhook('discord', s.discord_webhook, { text });
    if (s.slack_webhook) sendWebhook('slack', s.slack_webhook, { text });
    if (s.telegram_bot_token && s.telegram_chat_id) {
      const tgUrl = `https://api.telegram.org/bot${s.telegram_bot_token}/sendMessage`;
      sendWebhook('telegram', tgUrl, { chat_id: s.telegram_chat_id, text });
    }
    if (s.email_address) {
      sendWebhook('email', `mailto:${s.email_address}`, { text });
    }
  } catch (e) { console.error('[NOTIFY] channel notify failed', e.message); }
}

module.exports = { notifyChannels, sendWebhook, showToast };
