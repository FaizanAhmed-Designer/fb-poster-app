const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENTRY_FILES = ['server.cjs', 'scheduler.cjs'];

// server.cjs once destructured `stopScheduler` from a scheduler.cjs that never
// exported it. Nothing failed until a real shutdown threw "stopScheduler is not a
// function". This checks the wiring at runtime instead of trusting the text.
const DESTRUCTURE = /^const\s*\{([^}]*)\}\s*=\s*require\('\.\/([^']+)'\)/gm;

function pairsOf(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const out = [];
  let m;
  while ((m = DESTRUCTURE.exec(src)) !== null) {
    // `DEFAULT_DEPS: DEFAULT_CAPTION_DEPS` asks the module for DEFAULT_DEPS and binds it
    // locally under the other name, so the LEFT side is what has to exist in the exports -
    // checking the right side would report a working app as broken. server.cjs's caption
    // require is the alias this rule is written for.
    const names = m[1].split(',').map(s => s.trim().split(':')[0]).filter(Boolean);
    out.push({ module: m[2], names });
  }
  DESTRUCTURE.lastIndex = 0;
  return out;
}

for (const file of ENTRY_FILES) {
  test(`${file} only asks its modules for things they really export`, () => {
    const pairs = pairsOf(file);
    assert.ok(pairs.length >= 8, `${file}: the destructure scan found almost nothing — did the pattern break?`);
    for (const { module: mod, names } of pairs) {
      const target = path.join(ROOT, mod);
      assert.ok(fs.existsSync(target), `${file} requires missing ./${mod}`);
      const exported = require(target);
      for (const name of names) {
        assert.ok(typeof exported[name] !== 'undefined', `${file} imports "${name}" but ./${mod} does not export it`);
      }
    }
  });
}

test('FBPOSTER_AUTOMATION=0 turns off every loop that acts by itself', () => {
  // The integration suite depends on this: a route test must not be able to schedule
  // a post, refresh a live token, auto-import, or prune data. `startPowerWatcher()` used to
  // be on that list; there is no watcher to gate any more, which is a stronger guarantee
  // than gating it - see test/releaseandpower.test.cjs.
  const fs = require('fs');
  const path = require('path');
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.cjs'), 'utf8');
  assert.match(s, /const AUTOMATION_OFF = /);
  const gate = s.slice(s.indexOf('if (AUTOMATION_OFF)'), s.indexOf('if (AUTOMATION_OFF)') + 900);
  for (const loop of ['startScheduler()', 'startMonitor()', 'startFolderSync()', 'startRetention()', 'reportMissedWhileOffline()']) {
    assert.ok(gate.includes(loop), `${loop} must be inside the gated block`);
  }
  assert.doesNotMatch(gate, /PowerWatcher/, 'and the gated block cannot start a watcher that no longer exists');
  // and the default must stay "on", or a normal install would never post
  assert.match(s, /process\.env\.FBPOSTER_AUTOMATION \|\| '1'/);
});
