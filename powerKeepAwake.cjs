// Windows suspends a laptop the moment the lid is closed or the idle timer fires,
// and a 2GB upload interrupted at 60% is the worst possible time for that. While a
// post is in flight we ask Windows not to sleep; when it finishes we stop asking,
// so the machine still behaves normally the rest of the day.
//
// The assertion belongs to a thread, so it lives in a short-lived hidden PowerShell
// child: dropping the child drops the assertion, and a self-timeout means even a
// leaked helper cannot hold a laptop awake forever.

const KEEPCALL_FLAGS = 0x80000000 | 0x00000001; // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
const DEFAULT_MAX_MINUTES = 180;

function buildHelperScript({ maxMinutes = DEFAULT_MAX_MINUTES } = {}) {
  const minutes = Math.max(1, Math.floor(Number(maxMinutes) || DEFAULT_MAX_MINUTES));
  return [
    // The flags parameter is marshalled as int, not uint: PowerShell parses a hex
    // literal above 0x7FFFFFFF as a negative Int32 and refuses to convert it to
    // UInt32, which made the whole call throw and silently kept nothing awake.
    // The native DWORD only looks at the bits, so int is the correct signature.
    'Add-Type -Namespace FBP -Name ExecState -MemberDefinition \'[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(int flags);\' | Out-Null',
    '[void][FBP.ExecState]::SetThreadExecutionState(0x80000001)',
    `$deadline = (Get-Date).AddMinutes(${minutes})`,
    'while ((Get-Date) -lt $deadline) { Start-Sleep -Seconds 15 }',
  ].join('\n');
}

function createKeepAwake({ platform = process.platform, spawn = require('child_process').spawn, onExit = () => {}, log = () => {}, maxMinutes = DEFAULT_MAX_MINUTES } = {}) {
  let child = null;
  let reasons = new Set();

  function stop(reason) {
    if (!child) { reasons.clear(); return; }
    const dying = child;
    child = null;
    reasons.clear();
    try { dying.kill(); } catch (e) { log(`keep-awake release failed (${e.message})`); }
  }

  function handleExit() {
    // The helper ended by itself (timeout or crash): we are no longer holding
    // anything back, and the next acquire must start a fresh one.
    child = null;
    reasons.clear();
  }

  function acquire(reason = 'busy') {
    if (platform !== 'win32') return;
    if (child) { reasons.add(reason); return; }
    try {
      const c = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', buildHelperScript({ maxMinutes })],
        { stdio: 'ignore', windowsHide: true, detached: false });
      if (typeof c.on === 'function') c.on('exit', handleExit);
      if (typeof c.on === 'function') c.on('error', handleExit);
      child = c;
      reasons.add(reason);
    } catch (e) {
      child = null;
      log(`keep-awake unavailable: ${e.message}`);
    }
  }

  function release() { stop(); }

  // Whatever path the process takes to leave — clean shutdown, crash, or an
  // uncaught error exit — the assertion must not outlive the app.
  onExit(() => stop());

  return { acquire, release, handleExit, isActive: () => !!child, heldFor: () => [...reasons] };
}

module.exports = { KEEPCALL_FLAGS, DEFAULT_MAX_MINUTES, buildHelperScript, createKeepAwake };
