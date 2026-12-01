// APP_MODE is the one deployment question. Two answers exist now: a desktop run and a
// hosted run. The retired 'server' value and any typo must both fall back to 'local',
// because local is the behaviour that only ever touches this machine.
const test = require('node:test');
const assert = require('node:assert');

const withEnv = (value, fn) => {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'APP_MODE');
  const before = process.env.APP_MODE;
  if (value === undefined) delete process.env.APP_MODE;
  else process.env.APP_MODE = value;
  try { return fn(); } finally {
    if (had) process.env.APP_MODE = before; else delete process.env.APP_MODE;
  }
};

test('config/mode.cjs answers the deployment question for every APP_MODE value', () => {
  const m = require('../config/mode.cjs');
  assert.equal(m.currentMode(), 'local', 'no APP_MODE at all is the desktop app, unchanged');
  assert.equal(withEnv(undefined, m.currentMode), 'local');
  assert.equal(withEnv('local', m.currentMode), 'local');
  assert.equal(withEnv('hosted', m.currentMode), 'hosted');
  assert.equal(withEnv(' HOSTED ', m.currentMode), 'hosted', 'case and spaces are not a config error');
  assert.equal(withEnv('server', m.currentMode), 'local',
    'the retired selling mode is a desktop install, not a public server');
  assert.equal(withEnv('teleport', m.currentMode), 'local',
    'a typo must not put the desktop app into cloud behaviour');
});

test('isHosted and isLocal are the same question asked twice', () => {
  const m = require('../config/mode.cjs');
  for (const [value, hosted] of [[undefined, false], ['local', false], ['server', false], ['hosted', true]]) {
    withEnv(value, () => {
      assert.equal(m.isHosted(), hosted, `APP_MODE=${value}`);
      assert.equal(m.isLocal(), !hosted, 'isLocal is exactly !isHosted, so local covers local+retired');
    });
  }
});

test('the mode is read per call, not snapshotted at require', () => {
  // The requirement this repo paid for in blood: a module that freezes process.env at
  // load answers a different question than the one the operator just configured.
  const m = require('../config/mode.cjs');
  assert.equal(m.isHosted(), false);
  withEnv('hosted', () => assert.equal(m.isHosted(), true, 'a re-require must not be needed to change mode'));
  assert.equal(m.isHosted(), false, 'and back');
});

test('a supplied env is usable without touching process.env', () => {
  const m = require('../config/mode.cjs');
  assert.equal(m.currentMode({}), 'local');
  assert.equal(m.currentMode({ APP_MODE: 'hosted' }), 'hosted');
  assert.equal(m.isHosted({ APP_MODE: 'hosted' }), true);
  assert.equal(m.isLocal({}), true);
});

test('a hosted run with no HOST listens where the platform can reach it', () => {
  const m = require('../config/mode.cjs');
  assert.equal(m.bindAddress({}), '127.0.0.1', 'the desktop default is unchanged: nothing outside this machine gets in');
  assert.equal(m.bindAddress({ APP_MODE: 'hosted' }), '0.0.0.0',
    'inside a container loopback is a socket nobody can knock on');
  assert.equal(m.bindAddress({ HOST: '127.0.0.1', APP_MODE: 'hosted' }), '127.0.0.1',
    'an explicit HOST always wins - that is the knob the installed .env writes');
  assert.equal(m.bindAddress({ HOST: ' 0.0.0.0 ' }), '0.0.0.0');
});

test('the retired mode name is gone from the source', () => {
  const fs = require('fs');
  const path = require('path');
  const mode = fs.readFileSync(path.join(__dirname, '..', 'config', 'mode.cjs'), 'utf8');
  assert.equal(/licenseClient/.test(mode), false, 'no selling-mode client is consulted');
});
