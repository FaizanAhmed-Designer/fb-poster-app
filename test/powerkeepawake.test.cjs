const test = require('node:test');
const assert = require('node:assert');
const { KEEPCALL_FLAGS, buildHelperScript, createKeepAwake } = require('../powerKeepAwake.cjs');

function fakeSpawner() {
  const calls = [];
  const children = [];
  return {
    calls, children,
    spawn(cmd, args, opts) {
      const child = { killed: false, kill() { this.killed = true; calls.push('kill'); }, pid: 4242 + children.length };
      children.push(child);
      calls.push({ cmd, args, opts });
      return child;
    },
  };
}
const spawnArgs = s => s.calls.find(c => typeof c === 'object').args;

test('the helper asks Windows for a sleep-inhibit that dies with the process', () => {
  const script = buildHelperScript({ maxMinutes: 180 });
  assert.match(script, /SetThreadExecutionState/);
  assert.match(script, /kernel32\.dll/);
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED: no display force, so a laptop can still
  // screen-off while a video uploads.
  assert.equal(KEEPCALL_FLAGS, 0x80000000 | 0x00000001);
  assert.match(script, new RegExp(`0x${(KEEPCALL_FLAGS >>> 0).toString(16)}|ES_`), 'the script must use the agreed flags');
  assert.match(script, /Start-Sleep/, 'it must stay alive while the assertion is needed');
  assert.match(script, /180/, 'and it gives up on its own so a leaked helper cannot hold a machine awake forever');
});

test('keep-awake starts one helper and reuses it', () => {
  const s = fakeSpawner();
  const ka = createKeepAwake({ platform: 'win32', spawn: s.spawn, onExit: () => {} });
  ka.acquire('uploading video-3.mp4');
  ka.acquire('anti-burst wait');
  assert.equal(s.children.length, 1, 'two acquires must not spawn two helpers');
  assert.equal(ka.isActive(), true);
});

test('the helper is launched hidden, without a window to alarm the user', () => {
  const s = fakeSpawner();
  const ka = createKeepAwake({ platform: 'win32', spawn: s.spawn, onExit: () => {} });
  ka.acquire('post');
  const call = s.calls.find(c => typeof c === 'object');
  assert.equal(call.cmd, 'powershell.exe');
  assert.ok(call.args.includes('-WindowStyle') || /hidden/i.test(JSON.stringify(call.args)), 'must run hidden');
  assert.ok(JSON.stringify(call.args).includes('-NoProfile'), 'no profile, so a user profile cannot break it');
});

test('release stops the helper so the laptop can sleep again', () => {
  const s = fakeSpawner();
  const ka = createKeepAwake({ platform: 'win32', spawn: s.spawn, onExit: () => {} });
  ka.acquire('post');
  ka.release('post done');
  assert.equal(s.children[0].killed, true);
  assert.equal(ka.isActive(), false);
  ka.release('again');
  assert.equal(ka.isActive(), false, 'a second release must be harmless');
});

test('a helper that dies on its own is noticed and cleared', () => {
  const s = fakeSpawner();
  const ka = createKeepAwake({ platform: 'win32', spawn: s.spawn, onExit: () => {} });
  ka.acquire('post');
  s.children[0].emit = () => {};
  ka.handleExit();          // the child exited by itself (timeout or crash)
  assert.equal(ka.isActive(), false, 'must not claim to be holding the machine awake');
  ka.acquire('post again');
  assert.equal(s.children.length, 2, 'and it must be able to start a fresh helper');
});

test('process exit always takes the assertion with it', () => {
  let exitHook = null;
  const s = fakeSpawner();
  const ka = createKeepAwake({ platform: 'win32', spawn: s.spawn, onExit: (fn) => { exitHook = fn; } });
  assert.equal(typeof exitHook, 'function', 'a cleanup hook must be registered');
  ka.acquire('post');
  exitHook();
  assert.equal(s.children[0].killed, true);
});

test('non-Windows is a clean no-op, never a crash', () => {
  const s = fakeSpawner();
  const ka = createKeepAwake({ platform: 'linux', spawn: s.spawn, onExit: () => {} });
  ka.acquire('post');
  assert.equal(s.children.length, 0);
  assert.equal(ka.isActive(), false);
  ka.release('post');
});

test('a spawn failure degrades to "not keeping awake" instead of breaking a post', () => {
  const ka = createKeepAwake({
    platform: 'win32',
    spawn: () => { throw new Error('powershell.exe not found'); },
    onExit: () => {},
    log: () => {},
  });
  ka.acquire('post');
  assert.equal(ka.isActive(), false);
});

// The unit tests above only check the script text. This one runs it, because
// PowerShell parses 0x80000001 as a negative Int32 and refuses to convert it to
// UInt32 — a real bug that kept the helper silently doing nothing while every
// text assertion still passed.
test('the helper really registers the sleep request with Windows', (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const { execFileSync } = require('child_process');
  const lines = buildHelperScript({ maxMinutes: 1 }).split('\n');
  const probe = [
    lines[0], lines[1],
    '$r = [FBP.ExecState]::SetThreadExecutionState(0x80000001)',   // same flags again
    'Write-Output ("PREV:" + $r)',
    '[void][FBP.ExecState]::SetThreadExecutionState(0x80000000)',  // release, leave nothing held
  ].join('\n');
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
      { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    assert.fail(`PowerShell could not run the helper: ${e && e.message}`);
  }
  const prev = Number((out.match(/PREV:(-?\d+)/) || [])[1]);
  assert.ok(Number.isFinite(prev), `no return value in: ${out}`);
  // Windows reporting ES_SYSTEM_REQUIRED back means the first call took effect.
  assert.equal(prev & 0x00000001, 1, `ES_SYSTEM_REQUIRED not active; Windows said ${prev}`);
});

test('the P/Invoke signature takes int, never uint', () => {
  const script = buildHelperScript({ maxMinutes: 5 });
  assert.match(script, /static extern uint SetThreadExecutionState\(int flags\)/);
  assert.doesNotMatch(script, /\(uint flags\)/, 'uint makes PowerShell throw on the hex literal');
});
