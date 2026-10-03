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
