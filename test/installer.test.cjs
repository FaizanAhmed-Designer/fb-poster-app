const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const exists = (f) => fs.existsSync(path.join(ROOT, f));

test('.gitignore allows the shipped launcher .vbs but still ignores scratch .vbs', () => {
  const gi = read('.gitignore');
  assert.match(gi, /^!\s*installer\/launcher\/\*\.vbs\s*$/m,
    '.gitignore must re-include installer/launcher/*.vbs');
  assert.match(gi, /^\*\.vbs\s*$/m, 'blanket *.vbs ignore must remain for scratch scripts');
});

test('.gitignore ignores staged build output and binaries', () => {
  const gi = read('.gitignore');
  assert.match(gi, /^installer\/build\/\s*$/m, 'installer/build/ must be ignored');
  assert.match(gi, /^installer\/dist\/\s*$/m, 'installer/dist/ must be ignored');
});

test('.env.example no longer advertises a machine-specific Postgres path', () => {
  const ex = read('.env.example');
  assert.ok(!/D:\/dev\/tools\/postgresql/i.test(ex), 'remove the D:/dev/tools/postgresql reference');
});

test('provision.cmd exists and provisions a private cluster safely', () => {
  assert.ok(exists('installer/launcher/provision.cmd'), 'provision.cmd must exist');
  const p = read('installer/launcher/provision.cmd');
  assert.match(p, /initdb\.exe/, 'must call initdb');
  assert.match(p, /--auth-host=scram-sha-256/, 'must use scram auth for host');
  assert.match(p, /--auth-local=scram-sha-256/, 'must use scram auth for local');
  assert.match(p, /-U\s+"?%PG_USER%/, 'must create the outreachpro superuser');
  assert.match(p, /listen_addresses='127\.0\.0\.1'/, 'must bind loopback only');
  assert.ok(!/PG_PASSWORD=outreachpro/i.test(p), 'must NOT hardcode the weak default password');
  assert.match(p, /RandomNumberGenerator/, 'must generate a cryptographically secure random password');
  assert.ok(!/Get-Random/.test(p), 'must NOT use the non-crypto Get-Random PRNG for the DB superuser password');
  assert.match(p, /FBPOSTER_DATA_DIR/, 'must honor the data-dir override');
});

test('provision.cmd writes a complete .env with the full contract', () => {
  const p = read('installer/launcher/provision.cmd');
  for (const key of ['APP_MODE=local', 'PORT=', 'PG_HOST=127.0.0.1', 'PG_PORT=',
    'PG_USER=', 'PG_PASSWORD=', 'PG_DATABASE=', 'PG_DUMP=', 'PG_PSQL=',
    'UPLOAD_DIR=', 'BACKUP_DIR=', 'LOG_DIR=']) {
    assert.ok(p.includes(key), `provision.cmd .env must set ${key}`);
  }
});

test('shipped launcher scripts contain no hardcoded machine paths', () => {
  const shipped = [
    'installer/launcher/provision.cmd',
    'installer/launcher/ensure-pg.cmd',
    'installer/launcher/Start-FBPoster.cmd',
    'installer/launcher/start-hidden.vbs',
    'installer/launcher/Enable-247-admin.cmd',
    'installer/launcher/Uninstall-247.cmd',
    'installer/launcher/Check-status.cmd',
  ];
  for (const f of shipped) {
    if (!exists(f)) continue; // created in later tasks
    const s = read(f);
    assert.ok(!/C:\\Program Files/i.test(s), `${f} must not hardcode C:\\Program Files`);
    assert.ok(!/D:\\/i.test(s), `${f} must not hardcode a D:\\ path`);
  }
});
