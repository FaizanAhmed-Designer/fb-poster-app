// The apply step, under the one Windows condition that has actually broken releases on this machine.
//
// Two of three real updates failed here with "a file with a user-mapped section open" and
// "UNKNOWN ... copyfile" - a process that had just exited, or an antivirus scan, still holding the
// file for a few hundred milliseconds. The updater treated that as fatal, rolled back, and the one
// time it matters most the rollback hit the same error and failed too. A transient lock retried is
// not a failure; a missing file retried is a stall. The difference between those two is the whole
// test file.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const U = require('../tools/update.cjs');

test('a copy that fails twice on a held file and then succeeds is a success, not an error', () => {
  const waits = [];
  let calls = 0;
  const out = U.withTransientRetry(() => {
    calls++;
    if (calls < 3) throw Object.assign(new Error('user-mapped section open'), { code: 'EBUSY' });
    return 'copied';
  }, { sleepImpl: (ms) => waits.push(ms) });
  assert.equal(out, 'copied');
  assert.equal(calls, 3, 'it asked the same operation three times');
  assert.equal(waits.length, 2, 'and waited only between attempts');
  assert.ok(waits.every((w) => w >= 100 && w <= 4000), `waits are short and bounded: ${waits.join(',')}`);
});

test('an ordinary file error is not retried into a stall', () => {
  let calls = 0;
  assert.throws(() => U.withTransientRetry(() => {
    calls++;
    throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
  }, { sleepImpl: () => {} }), /no such file/);
  assert.equal(calls, 1, 'ENOENT means the update itself is wrong, and waiting will not fix it');
});

test('a lock that never clears gives up with the path in the message', () => {
  const errs = [];
  assert.throws(() => U.withTransientRetry(() => {
    errs.push(1);
    throw Object.assign(new Error("cannot copy to 'D:\\app\\captionGrounding.cjs'"), { code: 'UNKNOWN' });
  }, { sleepImpl: () => {} }), /captionGrounding\.cjs/);
  assert.ok(errs.length >= 3 && errs.length <= 12, `it must stop, but not after one go (${errs.length})`);
});

test('a directory copy is retried as a whole, because a half-copied tree is worse than a retry', () => {
  const dirs = [];
  const files = [];
  let tries = 0;
  U.copyTreeResilient('C:\\pkg\\tools', 'D:\\app\\tools', {
    existsImpl: () => true,
    statImpl: () => ({ isDirectory: () => false }),
    readdirImpl: () => [{ name: 'update.cjs', dir: false }],
    mkdirImpl: (d) => dirs.push(d),
    copyFileImpl: (s, d) => {
      files.push([s, d]);
      tries++;
      if (tries === 1) throw Object.assign(new Error('user-mapped section open'), { code: 'EBUSY' });
    },
    rmrfImpl: () => {},
    sleepImpl: () => {},
  });
  assert.equal(files.length, 2, 'the file was attempted twice and the second attempt landed');
  assert.deepEqual(dirs[0], 'D:\\app\\tools', 'the destination directory is created once');
});

test('nothing in the apply or rollback path copies a file without the retry', () => {
  const src = fs.readFileSync(require.resolve('../tools/update.cjs'), 'utf8');
  assert.equal((src.match(/fs\.copyFileSync\(/g) || []).length, 1,
    'exactly one raw copy call may exist, inside the retrying helper itself');
  assert.equal((src.match(/fs\.cpSync\(/g) || []).length, 0, 'and no recursive copy bypasses it');
  for (const fn of ['snapshotCode', 'applyPackage', 'restoreSnapshot']) {
    const at = src.indexOf(`function ${fn}`);
    assert.ok(at > -1, `${fn} still exists`);
    const end = src.indexOf('\n}', at);
    const body = src.slice(at, end > -1 ? end + 1 : at + 1200);
    assert.doesNotMatch(body, /fs\.copyFileSync|fs\.cpSync/, `${fn} must go through the retrying copy`);
    assert.match(body, /copyFileResilient|copyTreeResilient/, `${fn} does use it`);
  }
});

test('the word classes the caption reader and writer share are one module, packed once', () => {
  const root = require('path').join(__dirname, '..', 'wordClasses.cjs');
  assert.ok(fs.existsSync(root), 'wordClasses.cjs exists at the app root');
  const pack = fs.readFileSync(require.resolve('../tools/pack-update.cjs'), 'utf8');
  const rootModules = [...pack.matchAll(/rootModules[\s\S]{0,40}/g)];
  assert.ok(rootModules.length, 'the packer still lists root .cjs files');
  const reader = fs.readFileSync(require.resolve('../frameOcr.cjs'), 'utf8');
  const writer = fs.readFileSync(require.resolve('../captionLocal.cjs'), 'utf8');
  assert.match(reader, /require\('\.\/wordClasses\.cjs'\)/, 'the reader uses it');
  assert.match(writer, /require\('\.\/wordClasses\.cjs'\)/, 'and so does the writer');
  assert.equal((reader.match(/FUNCTION_WORDS\s*=\s*new Set/g) || []).length, 0,
    'neither file keeps its own copy of the list - that is the drift this prevents');
  assert.equal((writer.match(/FUNCTION_WORDS\s*=\s*new Set/g) || []).length, 0);
});
