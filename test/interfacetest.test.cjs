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
    const names = m[1].split(',').map(s => s.trim().split(':').pop()).filter(Boolean);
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
