// Static contract for the Oracle Cloud deployment. Docker cannot run in this sandbox,
// so every check here reads the files the VM will use and asserts the properties that
// are expensive to discover on a live host: an unpublished database port, a loopback-only
// app port, LF shell scripts, a readiness-gated update, and an env file that cannot ship
// a placeholder password.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEPLOY = path.join(ROOT, 'deploy', 'oracle');
const read = (p) => fs.readFileSync(p, 'utf8');
const compose = read(path.join(DEPLOY, 'docker-compose.yml'));
const caddy = read(path.join(DEPLOY, 'Caddyfile'));
const envExample = read(path.join(DEPLOY, '.env.example'));
const script = (name) => read(path.join(DEPLOY, name));

test('compose defines the three services with restart policies', () => {
  for (const svc of ['db:', 'app:', 'caddy:']) assert.match(compose, new RegExp(`\\n  ${svc}`), `missing ${svc}`);
  const restarts = compose.match(/restart: unless-stopped/g) || [];
  assert.equal(restarts.length, 3, 'every service must restart unless explicitly stopped');
});

test('the database is never published and the app is loopback-only', () => {
  const dbBlock = compose.slice(compose.indexOf('  db:'), compose.indexOf('  app:'));
  assert.doesNotMatch(dbBlock, /^\s+ports:/m, 'publishing 5432 would expose the database');
  assert.match(compose, /"127\.0\.0\.1:8081:8081"/, 'the app port must bind loopback for Caddy and the watchdog');
  assert.doesNotMatch(compose, /"0\.0\.0\.0:8081/, 'publishing 8081 bypasses TLS');
});

test('Caddy owns 80/443 and proxies only to the app', () => {
  assert.match(compose, /"80:80"/);
  assert.match(compose, /"443:443"/);
  assert.match(caddy, /^\{\$DOMAIN\} \{$/m, 'the site address must come from DOMAIN');
  assert.match(caddy, /reverse_proxy app:8081/, 'Caddy must reach the app over the compose network');
  assert.match(caddy, /Strict-Transport-Security/, 'HSTS belongs at the edge');
  assert.match(caddy, /admin off/, 'no admin API on a public host');
});

test('the app talks to the private database with TLS disabled on purpose', () => {
  assert.match(compose, /DATABASE_URL: "postgres:\/\/\$\{POSTGRES_USER/);
  assert.match(compose, /@db:5432\//, 'the database host is the compose service, not localhost');
  assert.match(compose, /\?sslmode=disable"/, 'plaintext is only acceptable inside the private network');
  assert.match(compose, /condition: service_healthy/, 'the app must wait for PostgreSQL');
  assert.match(compose, /internal: true/, 'the database network must not reach the internet');
});

test('videos go to the persistent volume, not a container layer', () => {
  assert.match(compose, /FBPOSTER_STORAGE: \$\{FBPOSTER_STORAGE:-disk\}/);
  assert.match(compose, /fb_data:\/data/);
  assert.match(compose, /UPLOAD_DIR: \/data\/uploads/);
  assert.match(compose, /\/data\/inbox/, 'the SFTP inbox is mounted for migration');
  assert.match(compose, /FBPOSTER_ALLOW_FOLDER:/, 'folder sync must be switchable on the VM');
  assert.match(compose, /TRUST_PROXY: "1"/, 'the auth limiter keys on req.ip behind Caddy');
});

test('the app cannot write outside its volume', () => {
  assert.match(compose, /read_only: true/);
  assert.match(compose, /tmpfs:/);
  assert.match(compose, /cap_drop: \[ALL\]/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /mem_limit: 1536m/);
});

test('every container has a healthcheck whose probe is cheap', () => {
  const checks = compose.match(/healthcheck:/g) || [];
  assert.equal(checks.length, 2, 'db and app each need one; Caddy is watched by the watchdog');
  assert.match(compose, /pg_isready/, 'the database probe must not run a query');
  assert.match(compose, /\/ready/, 'the app probe must include the database');
});

test('.env.example carries every required key and no secret value', () => {
  for (const key of ['DOMAIN=', 'POSTGRES_PASSWORD=', 'PUBLIC_PASSWORD=', 'FBPOSTER_STORAGE=disk', 'TZ=', 'BACKUP_PASSPHRASE=', 'BACKUP_REMOTE=']) {
    assert.ok(envExample.includes(key), `missing ${key}`);
  }
  assert.doesNotMatch(envExample, /POSTGRES_PASSWORD=\S+/, 'the example must not ship a password');
  assert.doesNotMatch(envExample, /PUBLIC_PASSWORD=\S+/, 'the example must not ship a password');
});

test('shell scripts are LF with strict mode and a bash shebang', () => {
  for (const name of fs.readdirSync(DEPLOY).filter((f) => f.endsWith('.sh'))) {
    const body = script(name);
    assert.ok(body.startsWith('#!/usr/bin/env bash'), `${name} must be bash`);
    assert.ok(!body.includes('\r'), `${name} has CRLF and will fail on the VM`);
    assert.match(body, /set -e?u?o? ?pipefail/, `${name} must fail fast`);
  }
});

test('backup verifies the archive and protects it from other users', () => {
  const backup = script('backup.sh');
  assert.match(backup, /pg_dump/);
  assert.match(backup, /gzip -t/, 'a truncated dump must be detected before it is kept');
  assert.match(backup, /chmod 600/, 'dumps contain Facebook tokens');
  assert.match(backup, /-mtime \+7 -delete/, 'old dumps must be pruned');
  assert.match(backup, /envval\(\)/, 'values are read, not sourced');
  assert.doesNotMatch(backup, /^\s*\.\s+\.\/\.env/m, 'sourcing expands $ and backticks in a password');
});

test('backups are encrypted before the plaintext is deleted', () => {
  const backup = script('backup.sh');
  assert.match(backup, /BACKUP_PASSPHRASE/, 'the passphrase is read from .env');
  assert.match(backup, /openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt/);
  assert.match(backup, /-pass env:BACKUP_PASSPHRASE/, 'the secret must not appear in argv');
  assert.match(backup, /export BACKUP_PASSPHRASE/, '-pass env: only reads exported variables');
  const decryptCheck = backup.indexOf('openssl enc -d');
  const removePlain = backup.indexOf('rm -f "$out"');
  assert.ok(decryptCheck > 0 && removePlain > decryptCheck, 'the plaintext goes only after the ciphertext verifies');
  assert.match(backup.slice(decryptCheck, decryptCheck + 260), /gzip -t/, 'verification decrypts the whole archive');
  assert.match(backup, /-lt 16/, 'a short passphrase is refused rather than silently accepted');
});

test('a configured remote is copied off the VM and never silently skipped', () => {
  const backup = script('backup.sh');
  assert.match(backup, /BACKUP_REMOTE/, 'the remote is read from .env');
  assert.match(backup, /rclone copyto --retries 3 --contimeout 15s/);
  assert.match(backup, /command -v rclone/, 'a missing rclone fails instead of pretending the backup left');
  assert.match(backup, /name 'fb_poster-\*\.sql\.gz\.enc'/, 'encrypted dumps are pruned too');
});

test('the host installs the tools the encrypted backup needs', () => {
  const install = script('install.sh');
  assert.match(install, /openssl/, 'encryption needs openssl');
  assert.match(install, /rclone/, 'off-box copies need rclone');
  assert.match(script('verify.sh'), /rclone lsd/, 'verify proves the remote is reachable');
  assert.match(script('verify.sh'), /BACKUP_PASSPHRASE/, 'verify rejects plaintext backups');
});

test('the runbook explains decrypting a restore', () => {
  const oracle = fs.readFileSync(path.join(ROOT, 'ORACLE.md'), 'utf8');
  assert.match(oracle, /BACKUP_PASSPHRASE/);
  assert.match(oracle, /BACKUP_REMOTE/);
  assert.match(oracle, /openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000/);
  assert.match(oracle, /rclone config/, 'creating the remote is a step, not an assumption');
});

test('the watchdog restarts only after three failures and warns on disk', () => {
  const watchdog = script('watchdog.sh');
  assert.match(watchdog, /-ge 3/, 'one slow probe must not restart a healthy app');
  assert.match(watchdog, /docker compose restart app/);
  assert.match(watchdog, /docker compose restart caddy/, 'a hung proxy must be recovered too');
  assert.match(watchdog, /\/health/, 'the public check walks through Caddy and TLS');
  assert.match(watchdog, /-lt 2048/, 'a filling disk needs a warning before it stops uploads');
});

test('update backs up first and refuses success without readiness', () => {
  const update = script('update.sh');
  assert.ok(update.indexOf('./backup.sh') < update.indexOf('git pull'), 'backup must precede the pull');
  assert.match(update, /git pull --ff-only/, 'a merge on the server is not a deploy');
  assert.match(update, /\/ready/, 'readiness is the only success signal');
  assert.match(update, /exit 1/);
});

test('update refuses a bundle-only origin before doing anything else', () => {
  const update = script('update.sh');
  assert.match(update, /git -C \.\.\/\.\. remote get-url origin/);
  assert.ok(update.indexOf('get-url origin') < update.indexOf('./backup.sh'), 'origin check must precede the backup');
  assert.match(update, /https:\/\/\*\|http:\/\/\*\|ssh:\/\/\*\|git@\*/, 'network remotes must be allowed');
  assert.match(read(path.join(ROOT, 'ORACLE.md')), /git remote set-url origin/, 'the runbook must set the real remote after cloning');
});

test('verify asserts the auth boundary and the schema', () => {
  const verify = script('verify.sh');
  assert.match(verify, /401/, 'anonymous access must be refused');
  assert.match(verify, /schema_version/);
  assert.match(verify, /\/data\/uploads is writable|\/data\/uploads/, 'storage is checked by writing');
  assert.match(verify, /exit 1/);
});

test('the image still carries pg_dump and runs unprivileged', () => {
  const dockerfile = read(path.join(ROOT, 'Dockerfile'));
  assert.match(dockerfile, /postgresql-client/, 'backups and restores call pg_dump/psql in-container');
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /HEALTHCHECK/);
});

test('gitattributes keeps the deploy scripts LF on every checkout', () => {
  const attrs = read(path.join(ROOT, '.gitattributes'));
  assert.match(attrs, /deploy\/\*\*\/\*\.sh text eol=lf/);
});

test('the runbook covers the traps this deployment actually has', () => {
  const doc = read(path.join(ROOT, 'ORACLE.md'));
  for (const topic of ['Security List', 'iptables', 'sslip.io', 'reserved', 'Always Free', 'Pay-As-You-Go', 'pg_dump', 'restore', 'watchdog', '5432']) {
    assert.ok(doc.toLowerCase().includes(topic.toLowerCase()), `ORACLE.md never mentions ${topic}`);
  }
});
