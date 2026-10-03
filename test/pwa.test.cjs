const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const ICONS = path.join(PUBLIC, 'icons');
const read = (p) => fs.readFileSync(p, 'utf8');

const manifestPath = path.join(PUBLIC, 'manifest.webmanifest');
const swPath = path.join(PUBLIC, 'sw.js');
const htmlPath = path.join(PUBLIC, 'index.html');

const manifest = JSON.parse(read(manifestPath));
const html = read(htmlPath);
const sw = read(swPath);

// PNG width/height live in IHDR at fixed offsets: 8-byte signature, then a
// 4-byte length and the 4-byte "IHDR" tag, then width and height as big-endian.
function pngSize(buf) {
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function iconFile(src) {
  // manifest src is root-relative ("/icons/x.png"); resolve against public/.
  return path.join(PUBLIC, src.replace(/^\/+/, ''));
}

// ---------- manifest contract ----------

test('manifest is served from public/ and parses as JSON', () => {
  assert.ok(fs.existsSync(manifestPath), 'public/manifest.webmissing is missing');
  assert.strictEqual(typeof manifest, 'object');
});

test('manifest carries the fields Chromium requires to offer an install', () => {
  assert.ok(manifest.name, 'name is required');
  assert.ok(manifest.short_name, 'short_name is required for the taskbar');
  assert.ok(manifest.start_url, 'start_url is required');
  assert.ok(['standalone', 'minimal-ui', 'fullscreen'].includes(manifest.display), `display must be app-like, got ${manifest.display}`);
  const sizes = manifest.icons.map(i => i.sizes);
  assert.ok(sizes.includes('192x192'), `needs a 192x192 icon, got ${sizes.join(', ')}`);
  assert.ok(sizes.includes('512x512'), `needs a 512x512 icon, got ${sizes.join(', ')}`);
});

test('manifest declares an id and scope so updates replace the old install', () => {
  assert.ok(manifest.id, 'without an id, changing start_url orphans the installed app');
  assert.ok(manifest.scope, 'scope is required to contain navigation');
  assert.strictEqual(manifest.scope, '/');
});

test('manifest colours come from the app palette, not placeholders', () => {
  const css = read(path.join(PUBLIC, 'style.css'));
  for (const field of ['background_color', 'theme_color']) {
    assert.match(manifest[field], /^#[0-9a-f]{6}$/i, `${field} must be a hex colour`);
    assert.ok(css.toLowerCase().includes(manifest[field].toLowerCase()), `${field} ${manifest[field]} is not in style.css — it should match the real palette`);
  }
});

test('manifest offers a maskable icon so Windows does not letterbox it', () => {
  const maskable = manifest.icons.filter(i => String(i.purpose || '').includes('maskable'));
  assert.ok(maskable.length >= 1, 'no icon declares purpose "maskable"');
});

// ---------- icon files ----------

test('every icon the manifest declares actually exists', () => {
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(iconFile(icon.src)), `missing icon file for ${icon.src}`);
  }
});

test('every icon is a real PNG whose dimensions match what the manifest claims', () => {
  for (const icon of manifest.icons) {
    const buf = fs.readFileSync(iconFile(icon.src));
    assert.ok(buf.slice(0, 8).equals(PNG_SIG), `${icon.src} is not a PNG`);
    const { width, height } = pngSize(buf);
    const [dw, dh] = icon.sizes.split('x').map(Number);
    assert.strictEqual(width, dw, `${icon.src} is ${width}px wide but declared ${dw}px`);
    assert.strictEqual(height, dh, `${icon.src} is ${height}px tall but declared ${dh}px`);
  }
});

test('icons are not blank — the brand mark was actually drawn', () => {
  // A solid-colour PNG compresses to almost nothing; a real glyph does not.
  for (const icon of manifest.icons) {
    const buf = fs.readFileSync(iconFile(icon.src));
    assert.ok(buf.length > 1000, `${icon.src} is only ${buf.length} bytes — looks like a blank square`);
  }
});

test('a favicon exists for the browser tab and the installed window', () => {
  const fav = path.join(ICONS, 'favicon-32.png');
  assert.ok(fs.existsSync(fav), 'public/icons/favicon-32.png is missing');
  const { width } = pngSize(fs.readFileSync(fav));
  assert.strictEqual(width, 32);
});

// ---------- index.html wiring ----------

test('index.html links the manifest', () => {
  assert.match(html, /<link[^>]+rel=["']manifest["'][^>]+href=["']\/?manifest\.webmanifest["']/);
});

test('index.html declares a theme-color and icons', () => {
  assert.match(html, /<meta[^>]+name=["']theme-color["'][^>]+content=["']#[0-9a-f]{6}["']/i);
  assert.match(html, /<link[^>]+rel=["']icon["']/);
  assert.match(html, /<link[^>]+rel=["']apple-touch-icon["']/);
});

test('index.html registers the service worker', () => {
  assert.match(html, /serviceWorker\.register\(['"]\/?sw\.js['"]\)/);
});

test('service worker registration cannot break the app if it fails', () => {
  // A rejected register() promise is an unhandled rejection; the app must still boot.
  const idx = html.indexOf('serviceWorker.register');
  const around = html.slice(Math.max(0, idx - 400), idx + 400);
  assert.ok(/catch/.test(around) || /if\s*\(\s*['"]serviceWorker['"\s]*in/.test(around),
    'registration needs a guard or a .catch so a failure is not fatal');
});

// ---------- service worker safety ----------

test('sw.js has a fetch handler, which is what makes Chromium offer install', () => {
  assert.match(sw, /addEventListener\(\s*['"]fetch['"]/);
});

test('sw.js never intercepts /api/ — API responses must not be touched', () => {
  assert.match(sw, /\/api\//, 'sw.js must explicitly guard the API path');
  // The guard has to short-circuit before respondWith is reached.
  const guardIdx = sw.indexOf('/api/');
  const respondIdx = sw.indexOf('respondWith');
  assert.ok(guardIdx !== -1 && respondIdx !== -1 && guardIdx < respondIdx,
    'the /api/ guard must come before any respondWith call');
});

test('sw.js never intercepts /uploads/ — video range requests must stay native', () => {
  assert.match(sw, /\/uploads\//, 'sw.js must explicitly guard the uploads path');
  const guardIdx = sw.indexOf('/uploads/');
  const respondIdx = sw.indexOf('respondWith');
  assert.ok(guardIdx < respondIdx, 'the /uploads/ guard must come before any respondWith call');
});

test('sw.js does not cache anything, so a stale shell can never be served', () => {
  // This project busts cache with ?v= bumps; a caching worker would defeat that.
  assert.ok(!/caches\.(open|match)/.test(sw), 'sw.js must not use the Cache API');
  assert.ok(!/\bcache\.put\b/.test(sw), 'sw.js must not write to a cache');
});

test('sw.js only responds to same-origin GET requests', () => {
  assert.match(sw, /method\s*!==\s*['"]GET['"]|method\s*===\s*['"]GET['"]/);
  assert.match(sw, /origin/);
});
