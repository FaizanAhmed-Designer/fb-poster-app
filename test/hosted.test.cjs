// Hermetic tests for the hosted-deployment surface: reading a hosted database out of
// DATABASE_URL, and the rule that this app must never come up open on a public bind.
// No database is connected to here - a pg Pool does not connect until a query runs, and
// none runs - and nothing reaches the network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// Resolve the config the way the app does, in a child process, so each case gets a
// clean environment: localdb.cjs snapshots process.env once at require time, which is
// the exact behaviour that cost the owner their dev database once.
// dotenv 17 prints "injected env (n) from ..." to stdout, which is the channel this
// helper parses as JSON. DOTENV_CONFIG_QUIET suppresses the banner, so the test asserts
// on the config instead of scraping around a stray word.
const QUIET = { DOTENV_CONFIG_QUIET: 'true', DOTENV_CONFIG_PATH: path.join(ROOT, 'no-such-env-file') };

function resolved(env) {
  const script = 'const {pool}=require(process.argv[1]);'
    + 'const o=pool.options;'
    + 'process.stdout.write(JSON.stringify({host:o.host,port:o.port,user:o.user,password:o.password,database:o.database,ssl:o.ssl}));'
    + 'process.exit(0)';
  const out = execFileSync(process.execPath, ['-e', script, path.join(ROOT, 'localdb.cjs')], {
    cwd: ROOT,
    env: { ...process.env, ...QUIET, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

test('a hosted DATABASE_URL supplies host, port, user, password and database', () => {
  const r = resolved({
    PG_HOST: '', PG_PORT: '', PG_USER: '', PG_PASSWORD: '', PG_DATABASE: '',
    DATABASE_URL: 'postgres://fb:sw33t%21pass@db.example.com:2345/kooyebdb?sslmode=require',
  });
  assert.equal(r.host, 'db.example.com');
  assert.equal(r.port, 2345);
  assert.equal(r.user, 'fb');
  assert.equal(r.password, 'sw33t!pass', 'the percent-encoding in the URL is the password, not noise');
  assert.equal(r.database, 'kooyebdb');
});

// TLS is not decoration on a hosted connection string: the database password rides in the
// first packet, so a URL that says nothing must not end up sending it in plaintext across
// the internet. These meanings are libpq's, so a string copied from Neon or Supabase
// behaves here the way it behaves at psql.
const sslOf = (env) => resolved({ PG_HOST: '', PG_PORT: '', PG_USER: '', PG_PASSWORD: '', PG_DATABASE: '', ...env }).ssl;

test('sslmode in the URL decides TLS the way libpq does', () => {
  assert.deepEqual(sslOf({ DATABASE_URL: 'postgres://fb:pw@db.example.com:5432/adb?sslmode=require' }),
    { rejectUnauthorized: false }, 'require encrypts, it does not verify - same as psql');
  assert.deepEqual(sslOf({ DATABASE_URL: 'postgres://fb:pw@db.example.com:5432/adb?sslmode=verify-full' }),
    { rejectUnauthorized: true }, 'verify-full verifies the certificate');
  assert.deepEqual(sslOf({ DATABASE_URL: 'postgres://fb:pw@db.example.com:5432/adb?sslmode=verify-ca' }),
    { rejectUnauthorized: true });
  assert.equal(sslOf({ DATABASE_URL: 'postgres://fb:pw@db.example.com:5432/adb?sslmode=disable' }), undefined,
    'an explicit disable means the local cluster, and local mode must not change');
});

test('a hosted connection with no sslmode verifies by default', () => {
  // Neon and Supabase both serve a real CA-signed cert, so the safe default works. The
  // opt-out exists because a proxy or an old pooler can break verification, and an
  // operator needs a way through that does not involve editing code at midnight.
  assert.deepEqual(sslOf({ APP_MODE: 'hosted', DATABASE_URL: 'postgres://fb:pw@db.example.com:5432/adb' }),
    { rejectUnauthorized: true });
  assert.deepEqual(sslOf({
    APP_MODE: 'hosted', DATABASE_URL: 'postgres://fb:pw@db.example.com:5432/adb', DATABASE_SSL_NO_VERIFY: '1',
  }), { rejectUnauthorized: false }, 'the opt-out has to actually reach the pool');
});

test('local desktop mode gains no ssl option at all', () => {
  // The portable cluster on 127.0.0.1 has no TLS, and this is the test that keeps this
  // change from being a behaviour change for the installed app.
  const r = resolved({ PG_HOST: '127.0.0.1', PG_PORT: '5433', PG_USER: 'outreachpro', PG_PASSWORD: 'localpass', PG_DATABASE: 'fb_poster' });
  assert.equal(r.ssl, undefined, 'no ssl key: pg keeps its own default, exactly as before');
});

test('an explicit PG_* still beats DATABASE_URL', () => {
  // The desktop installer writes PG_* and never a URL. If a stray DATABASE_URL ever
  // reached that process, it must not silently point the owner's install at some
  // other database - the failure this app has made before with PG_DATABASE.
  const r = resolved({
    PG_HOST: '127.0.0.1', PG_PORT: '5433', PG_USER: 'outreachpro', PG_PASSWORD: 'localpass', PG_DATABASE: 'fb_poster',
    DATABASE_URL: 'postgres://fb:s3cret@db.example.com:2345/kooyebdb',
  });
  assert.deepEqual(r, { host: '127.0.0.1', port: 5433, user: 'outreachpro', password: 'localpass', database: 'fb_poster' });
});

test('a URL that is not postgres is an error, not a silent fall back to defaults', () => {
  const script = 'try{require(process.argv[1]);console.log("NO_THROW")}catch(e){console.log("THREW:"+e.message)};process.exit(0)';
  const out = execFileSync(process.execPath, ['-e', script, path.join(ROOT, 'localdb.cjs')], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, ...QUIET, DATABASE_URL: 'mysql://host/db' },
  });
  assert.match(out, /THREW:.*postgres/i, out);
});

test('a bound-to-everything instance refuses to listen without a password', () => {
  const s = read('server.cjs');
  const gate = s.indexOf('if (PUBLIC_OPEN)');
  const listen = s.indexOf('app.listen(PORT, HOST');
  assert.ok(gate > 0, 'the refusal exists');
  assert.ok(listen > 0, 'the listen call exists');
  assert.ok(gate < listen, 'it must refuse BEFORE binding a socket, not after');
  assert.match(s, /process\.exit\(4\)/, 'a distinct exit code, so a supervisor can tell "unconfigured" from "port busy"');
  assert.match(s, /PUBLIC_PASSWORD/, 'and it names the setting the operator has to provide');
});

test('the auth gate is installed before the routes it has to protect', () => {
  const s = read('server.cjs');
  const middleware = s.indexOf("app.use((req, res, next) => {");
  const firstRoute = s.indexOf("app.get('/privacy'");
  assert.ok(middleware > 0 && firstRoute > 0, 'both exist');
  assert.ok(middleware < firstRoute, 'express runs middleware in registration order; after the routes it gates nothing');
});

test('the gate checks the password without leaking timing, and keeps only the four public paths open', () => {
  const s = read('server.cjs');
  assert.match(s, /crypto\.timingSafeEqual/, 'a byte-at-a-time compare tells an attacker how far they got');
  assert.match(s, /function sameSecret[\s\S]{0,260}ba\.length !== bb\.length/, 'different lengths must be handled before timingSafeEqual throws');
  assert.match(s, /new Set\(\['\/health', '\/ready', '\/privacy', '\/terms'\]\)/,
    'exactly the probe pair plus the two pages Facebook reviews anonymously - not /api, not /uploads');
  assert.doesNotMatch(s, /password\s*===|pass\s*===/, 'no naive equality on the secret');
});

test('shipped code loads the env without writing a banner to stdout', () => {
  // A hosted platform keeps stdout as the log stream, and helper scripts read a child's
  // stdout as data. dotenv 17's advisory line is neither.
  for (const f of ['server.cjs', 'localdb.cjs']) {
    assert.match(read(f), /require\('dotenv'\)\.config\(\{[^}]*quiet:\s*true/, `${f} must load dotenv quietly`);
  }
});

test('the image copies every directory the root modules require', () => {
  // A directory that is not in the image is a MODULE_NOT_FOUND at container start, and it
  // is the kind of break that only happens hosted - the desktop run has the whole tree.
  const d = read('Dockerfile');
  const dirs = new Set();
  for (const f of fs.readdirSync(ROOT).filter((n) => n.endsWith('.cjs'))) {
    for (const m of read(f).matchAll(/require\(['"]\.\/([\w-]+)\//g)) dirs.add(m[1]);
  }
  assert.ok(dirs.size >= 1, 'the scan found requires from subdirectories at all');
  for (const dir of [...dirs].sort()) {
    assert.match(d, new RegExp(`^COPY ${dir}( |$)`, 'm'), `Dockerfile must COPY ${dir}`);
  }
});

test('the image does not carry the owner’s secrets or local state', () => {
  const di = read('.dockerignore');
  for (const line of ['.env', 'uploads/', 'backups/', 'logs/', 'license-server/', 'installer/', 'tools/', '.git/']) {
    assert.ok(di.split(/\r?\n/).some((l) => l.trim() === line), `.dockerignore must exclude ${line}`);
  }
  assert.ok(di.indexOf('.env') < di.indexOf('node_modules'), 'the first thing excluded is the credentials file');
});

test('the container runs unprivileged, installs ffmpeg, and probes a path that needs no password', () => {
  // Joined continuations first: the ENV instruction is one logical line split over five.
  const d = read('Dockerfile').replace(/\\\r?\n\s*/g, ' ');
  assert.match(d, /^USER node$/m, 'a root container that gets escaped owns the host');
  assert.match(d, /ffmpeg/, 'captions cannot work in the image without it');
  assert.match(d, /npm ci --omit=dev/, 'dev dependencies, and therefore test tooling, stay out');
  assert.match(d, /HEALTHCHECK[^\n]*\/health/, 'the platform needs a probe, and it must be /health: a check that has to authenticate fails every deploy for the wrong reason');
  assert.match(d, /^ENV[^\n]*HOST=0\.0\.0\.0/m, 'inside a container loopback would be unreachable from the platform');
  assert.doesNotMatch(d, /COPY \. \//, 'a blanket copy would pull .env and uploads into a published image');
});

test('a cancelled browser login explains itself instead of showing a blank page', () => {
 const s = read('server.cjs');
 assert.match(s, /function unauthorizedPage\(req\)/, 'the 401 body is chosen per client');
 assert.ok(s.includes('text\\/html/i.test'), 'a document request is detected from its Accept header');
 assert.match(s, /!req\.path\.startsWith\('\/api\/'\)/, 'API clients keep JSON');
 assert.match(s, /unauthorizedPage\(req\)[\s\S]{0,140}json\(\{ error: 'This FB Poster is hosted/, 'the JSON refusal survives for everything that is not a page');
 assert.match(s, /PUBLIC_PASSWORD<\/code> value from the Render dashboard/, 'the page names where the password lives');
});
