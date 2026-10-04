const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// A scratch .env that names a database nothing else would choose.
function scratchEnv(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbenv-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, `PG_DATABASE=${name}\nPORT=7777\n`, 'utf8');
  return { dir, file };
}

function databaseChosenByLocaldb(envFile, extraEnv = {}) {
  const code = "process.stdout.write(require('./localdb.cjs').pool.options.database)";
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DOTENV_CONFIG_PATH: envFile, ...extraEnv },
  });
  // dotenv 17 prints an advisory line to stdout, so read the value off the end.
  return String(out).trim().split(String.fromCharCode(10)).pop();
}

test('localdb binds the env file it is pointed at, even when required first', () => {
  const { dir, file } = scratchEnv('fb_poster_envtest');
  try {
    // This is the exact failure that destroyed the dev database once: a script that
    // requires localdb.cjs before server.cjs used to get the DEFAULT database,
    // because localdb read process.env before anything had loaded the file.
    assert.equal(databaseChosenByLocaldb(file), 'fb_poster_envtest');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an explicit environment variable still wins over the file', () => {
  const { dir, file } = scratchEnv('fb_poster_fromfile');
  try {
    assert.equal(databaseChosenByLocaldb(file, { PG_DATABASE: 'fb_poster_fromenv' }), 'fb_poster_fromenv');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no byte-order mark hides the first key of the shipped env templates', () => {
  // A BOM makes the first line read "<BOM>PORT=", so any launcher or script that
  // parses KEY= with ^KEY= silently misses the value - which is how a PORT line
  // went unnoticed during this project's own verification.
  const example = fs.readFileSync(path.join(ROOT, '.env.example'));
  assert.ok(!(example[0] === 0xEF && example[1] === 0xBB && example[2] === 0xBF), '.env.example must not start with a BOM');
  assert.match(example.toString('utf8'), /^[A-Za-z_#]/, 'first character must be readable, not a BOM');
});

test('provision.cmd writes the installed .env without a BOM', () => {
  const s = read('installer/launcher/provision.cmd');
  assert.match(s, />>"%DATA_DIR%\\\.env" echo/, 'expected cmd echo redirection');
  assert.doesNotMatch(s, /Out-File|Set-Content[^|]*-Encoding\s+UTF8/i,
    'PowerShell UTF-8 writes carry a BOM that breaks the launchers parsing the first key');
});

test('the single-instance lock is keyed per database, not globally', () => {
  const { advisoryLockKey } = require('../localdb.cjs');
  assert.equal(advisoryLockKey('fb_poster'), advisoryLockKey('fb_poster'));
  assert.notEqual(advisoryLockKey('fb_poster'), advisoryLockKey('fb_poster_installed'));
  // Advisory locks live cluster-wide. Keying on the database name is what stops the
  // installed app and the dev app from blocking each other on one Postgres service.
  assert.ok(Number.isSafeInteger(advisoryLockKey('fb_poster')), 'must fit an int8 bind');
  assert.ok(Math.abs(advisoryLockKey('fb_poster')) <= 2 ** 31 - 1, 'kept inside int4 so / keying stays portable');
});
