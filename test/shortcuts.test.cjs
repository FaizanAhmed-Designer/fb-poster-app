const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const tool = fs.readFileSync(path.join(ROOT, 'tools', 'create-desktop-app.cjs'), 'utf8');

test('every FB Poster shortcut points at a launcher that is actually on disk', () => {
  // "Windows Script Host: Can not find script file D:\fb-poster-app-clean\start-hidden.vbs"
  // was the whole symptom. The desktop shortcut named a file no test guaranteed existed, and
  // because the copy at the repo root was never committed, nothing could put it back.
  const vbs = path.join(ROOT, 'start-hidden.vbs');
  assert.ok(fs.existsSync(vbs), `${vbs} is missing — double-clicking FB Poster cannot launch anything`);
  assert.ok(fs.statSync(vbs).size > 1000, 'a truncated launcher is as dead as a missing one');
  assert.match(fs.readFileSync(vbs, 'utf8'), /Sub StartServer/, 'the launcher on disk is the real watchdog, not a stub');
});

test('the shortcut tool refuses to build a link to a launcher that is not there', () => {
  assert.match(tool, /if \(!fs\.existsSync\(VBS\)\) throw/,
    'a missing launcher must stop the install rather than leave a broken icon on the desktop');
});

test('the launcher uses the line endings wscript is known to accept', () => {
  // .gitattributes says it plainly: wscript is fragile on LF-only files. The copy recovered
  // from the snapshot was LF-only, so the rule is now pinned for the root launcher too.
  const raw = fs.readFileSync(path.join(ROOT, 'start-hidden.vbs'), 'latin1');
  const lf = (raw.match(/\n/g) || []).length;
  const crlf = (raw.match(/\r\n/g) || []).length;
  assert.ok(lf > 0, 'the launcher should have lines at all');
  assert.equal(crlf, lf, 'every line must end CRLF — an LF-only launcher may not start on double-click');
});

test('FB Poster is wired to start on login, not only when someone double-clicks', () => {
  assert.match(tool, /'Startup'/,
    'without a Startup entry a reboot leaves the queue undrained until a person notices');
  assert.match(tool, /starts on login and keeps posting/);
});
