// Opens FB Poster in a chromeless app window (Edge's --app mode) once the server
// answers. This is a separate process because start-hidden.vbs blocks in its
// watchdog loop, so nothing there can wait for the server to come up.
//
// Chrome is not installed on this machine; Edge is Chromium and takes the same
// --app flag, so it is tried first and Chrome second. If neither exists the URL
// goes to the default browser instead — a tab is better than no window.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function readEnvFile() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !/^\s*#/.test(line)) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env — fall back to the default port */ }
  return out;
}

const env = readEnvFile();
const PORT = Number(process.env.PORT || env.PORT || 8081);
const URL = `http://127.0.0.1:${PORT}`;
// The window Edge gives an --app tab is named after the page title, and AppActivate
// matches the start of the window title. "FB Poster" (the shortcut name) never matches.
const APP_WINDOW_TITLE = String(process.env.FBPOSTER_WINDOW_TITLE || 'Easy FB Poster').replace(/'/g, '');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function healthy() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2000);
    const res = await fetch(`${URL}/api/health`, { signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) return false;
    const j = await res.json().catch(() => null);
    return !!(j && j.ok);
  } catch {
    return false;
  }
}

const BROWSERS = [
  ['msedge', [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ]],
  ['chrome', [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ]],
];

function findBrowser() {
  for (const [name, candidates] of BROWSERS) {
    for (const exe of candidates) {
      if (exe && fs.existsSync(exe)) return { name, exe };
    }
  }
  return null;
}

function openInDefaultBrowser() {
  // `start` needs a cmd shell; the URL is built from a number we parsed, not user text.
  spawnSync('cmd.exe', ['/c', 'start', '', URL], { stdio: 'ignore', windowsHide: true });
}

// Raises the existing app window instead of opening a second one.
function activateWindow(title) {
  const ps = spawnSync('powershell.exe', [
    '-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).AppActivate('${title}')`,
  ], { encoding: 'utf8', windowsHide: true });
  return /true/i.test(String(ps.stdout || '').trim());
}

async function main() {
  const timeoutMs = Number(process.env.FBPOSTER_OPEN_TIMEOUT_MS || 90000);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await healthy()) break;
    await sleep(1000);
  }

  if (!(await healthy())) {
    console.error(`[OPEN] ${URL} did not become healthy within ${Math.round(timeoutMs / 1000)}s — not opening a window at a dead server. Check server.log.`);
    process.exitCode = 1;
    return;
  }

  const browser = findBrowser();
  if (!browser) {
    console.log(`[OPEN] no Edge/Chrome found — opening ${URL} in the default browser`);
    openInDefaultBrowser();
    return;
  }

  // A window may already exist and only need raising. AppActivate answers False for a
  // second or two while an --app page is still setting its title, so try again after a
  // pause before committing to a second window.
  for (const delay of [0, 1000]) {
    if (delay) await sleep(delay);
    if (activateWindow(APP_WINDOW_TITLE)) {
      console.log('[OPEN] raised the existing app window');
      return;
    }
  }

  // --app gives the chromeless window (no tabs, no address bar) that makes this
  // feel like an installed app rather than a website.
  const child = spawn(browser.exe, [`--app=${URL}`, '--window-size=1200,800', '--new-window'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  console.log(`[OPEN] ${browser.name} app window -> ${URL}`);
}

main();
