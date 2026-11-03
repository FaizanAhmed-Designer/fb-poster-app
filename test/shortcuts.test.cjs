const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const tool = fs.readFileSync(path.join(ROOT, 'tools', 'create-desktop-app.cjs'), 'utf8');
const sup = fs.readFileSync(path.join(ROOT, 'supervisor.cjs'), 'utf8');

test('every FB Poster shortcut points at a launcher that is actually on disk', () => {
  // "Windows Script Host: Can not find script file D:\fb-poster-app-clean\start-hidden.vbs" was
  // the symptom twice over. The first time the cause was that the file was never committed; the
  // second time antivirus deleted it while the app was running. Both are covered here: the file
  // must exist, and it must be the thing the shortcut names.
  const launcher = path.join(ROOT, 'supervisor.cjs');
  assert.ok(fs.existsSync(launcher), `${launcher} is missing — double-clicking FB Poster cannot launch anything`);
  assert.ok(fs.statSync(launcher).size > 4000, 'a truncated launcher is as dead as a missing one');
  assert.match(fs.readFileSync(launcher, 'utf8'), /function startServer/,
    'the launcher on disk is the real supervisor, not a stub');
});

test('the launcher is not a .vbs any more, and the shortcut does not name wscript', () => {
  // The .vbs was being quarantined by file hash: 360's summary holds both MD5s this repo ever
  // shipped. A hash rule cannot be dodged by re-saving the same file, so the launcher stopped
  // being a script file and became an argument to a signed binary.
  // Asserted on the constructs, not on prose - the header comment of each file names wscript and
  // the .vbs to explain why they are gone, and a comment must not be what breaks this test.
  assert.doesNotMatch(tool, /target:\s*'wscript\.exe'/, 'no shortcut may hand a script file to wscript again');
  assert.doesNotMatch(tool, /args:\s*`"\$\{VBS\}`/, 'the shortcut names supervisor.cjs');
  assert.match(tool, /const SUPERVISOR = path\.join\(ROOT, 'supervisor\.cjs'\)/);
  assert.match(tool, /target: NODE_EXE/, 'absolute node path, so it works before PATH is settled at login');
});

test('the shortcut tool refuses to build a link to a launcher that is not there', () => {
  assert.match(tool, /if \(!fs\.existsSync\(SUPERVISOR\)\) throw/,
    'a missing launcher must stop the install rather than leave a broken icon on the desktop');
});

test('FB Poster is wired to start on login, not only when someone double-clicks', () => {
  assert.match(tool, /'Startup'/,
    'without a Startup entry a reboot leaves the queue undrained until a person notices');
  assert.match(tool, /starts on login and keeps posting/);
});

test('the supervisor hides its own console instead of asking a script host to', () => {
  // node is a console binary: a shortcut straight at it would leave a black window all session,
  // which the .vbs avoided by running under wscript. Re-spawning with CREATE_NO_WINDOW keeps the
  // hidden behaviour with no script file on disk.
  assert.match(sup, /FBPOSTER_SUPERVISED/);
  assert.match(sup, /windowsHide: true/);
  assert.match(sup, /--fg/, 'and there is a way to run it in the foreground for debugging');
});

test('the postgres retry loop actually retries', () => {
  // Caught while reading the port: ensurePostgres was written sync and used `return sleep(3000)`
  // inside its attempt loop, which would have abandoned attempts 2 and 3 - the three tries the
  // failure dialog promises would have been one.
  assert.match(sup, /async function ensurePostgres/);
  assert.match(sup, /await sleep\(3000\)/, 'the wait between attempts must not return from the function');
  assert.doesNotMatch(sup, /return sleep\(/);
  assert.match(sup, /await ensurePostgres\(\)/, 'and the caller must await it');
});

test('the supervisor writes each log line once', () => {
  // The detached child's stdout is redirected into launcher.log, so an unconditional
  // process.stdout.write inside log() put every line in the file twice. Found by reading the log
  // after the first supervised boot, not by a test that had passed.
  assert.match(sup, /if \(FOREGROUND\) process\.stdout\.write/,
    'the console copy is only for a person running it with --fg');
});

test('pg_ctl is waited on by process, not by handle', () => {
  // The 90-second dead window at login that produced "can't reach this page".
  // spawnSync defaults to stdio:'pipe'; pg_ctl hands that handle to the postmaster it starts, so
  // the pipe stays open for the life of the database and spawnSync waits for it even after pg_ctl
  // has exited. Measured: postgres said "ready to accept connections" 2 s in, the supervisor
  // reported it 90 s in - exactly the spawnSync timeout.
  assert.match(sup, /const quiet = \{ windowsHide: true, stdio: 'ignore' \}/);
  assert.match(sup, /\.\.\.quiet, timeout: 75000/, 'the start call must not inherit a pipe');
  assert.match(sup, /stdio: 'ignore', timeout: 20000/, 'taskkill too');
});

test('the rules the antivirus incident taught us are still the rules in force', () => {
  // Each of these came from a real failure and must not be "tidied" away in a later refactor.
  assert.match(sup, /spawnSync\('taskkill', \['\/PID', String\(pid\), '\/F'\]/,
    'node is stopped by PID, forced');
  assert.doesNotMatch(sup, /'\/T'/,
    'never the whole process tree - node\'s children here are ffmpeg and pg_dump mid-upload');
  assert.match(sup, /stale postmaster\.pid/);
  assert.match(sup, /Quit is checked FIRST/, 'a quit must not be mistaken for a crash and relaunched');
});
