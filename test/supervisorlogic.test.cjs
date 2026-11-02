const test = require('node:test');
const assert = require('node:assert');
const L = require('../supervisorLogic.cjs');

test('the .env the supervisor reads carries the same defaults the app uses', () => {
  assert.deepEqual(L.parseLauncherEnv(''), {
    port: 8081, pgPort: 5433, pgDump: '',
    pgData: 'D:\\01-Coding-Projects\\outreachpro-data\\pgdata',
  });
  const p = L.parseLauncherEnv([
    '# comment PORT=1',
    'PORT=9100',
    '  pg_port = 5440 ',
    'PG_DUMP=D:\\pg\\bin\\pg_dump.exe',
    'PGDATA=D:\\other\\pgdata',
  ].join('\n'));
  assert.equal(p.port, 9100);
  assert.equal(p.pgPort, 5440);
  assert.equal(p.pgDump, 'D:\\pg\\bin\\pg_dump.exe');
  assert.equal(p.pgData, 'D:\\other\\pgdata');
});

test('a non-numeric or empty-valued key is ignored, not trusted', () => {
  const p = L.parseLauncherEnv('PORT=abc\nPG_PORT=\n=nope\n');
  assert.equal(p.port, 8081, 'a port the app could not be listening on must not be polled');
  assert.equal(p.pgPort, 5433);
});

test('pg_ctl comes from the same build that owns the cluster', () => {
  assert.equal(L.pgCtlPath('D:\\pg\\bin\\pg_dump.exe'), 'D:\\pg\\bin\\pg_ctl.exe');
  assert.equal(L.pgCtlPath('D:/pg/bin/pg_dump.exe'), 'D:/pg/bin/pg_ctl.exe');
  assert.equal(L.pgCtlPath(''), 'D:\\01-Coding-Projects\\outreachpro-data\\postgresql\\pgsql\\bin\\pg_ctl.exe');
});

test('the raw scan returns the bytes as the file holds them, doubled backslashes and all', () => {
  // This is what JSON.stringify writes for a Windows path, and what the .vbs handed straight to
  // FileExists - it only worked because Windows collapses consecutive separators.
  const req = '{"zip":"D:\\\\FB-Poster-Updates\\\\update.zip","to":"1.3.7","at":"2026-11-03"}';
  assert.equal(L.jsonStringField(req, 'zip'), 'D:\\\\FB-Poster-Updates\\\\update.zip');
  assert.equal(L.jsonStringField(req, 'to'), '1.3.7');
  assert.equal(L.jsonStringField(req, 'missing'), '');
  assert.equal(L.jsonStringField('{"to":', 'to'), '', 'an unterminated value is not a version');
});

test('a real update request parses to one usable path, not a doubled one', () => {
  const req = '{"zip":"D:\\\\FB-Poster-Updates\\\\update.zip","to":"1.3.7"}';
  assert.deepEqual(L.readUpdateRequest(req), {
    zip: 'D:\\FB-Poster-Updates\\update.zip', to: '1.3.7',
  });
});

test('a half-written request still yields what the raw scan can find', () => {
  const truncated = '{"zip":"D:\\\\FB-Poster-Updates\\\\update.zip","to":"1.3.7"';
  assert.equal(L.readUpdateRequest(truncated).zip, 'D:\\\\FB-Poster-Updates\\\\update.zip');
  assert.deepEqual(L.readUpdateRequest(''), { zip: '', to: '' });
  assert.deepEqual(L.readUpdateRequest('{"to":null}'), { zip: '', to: '' });
});

test('stopping the database on quit is opt-in, because dev shares the cluster', () => {
  assert.equal(L.wantsDatabaseStop('{"reason":"user"}'), false);
  assert.equal(L.wantsDatabaseStop(''), false);
  assert.equal(L.wantsDatabaseStop('{"stopDatabase": true}'), true);
  assert.equal(L.wantsDatabaseStop('{"stopDatabase":false}'), false);
});

test('a quit request outranks every other decision in the same tick', () => {
  // node exits itself right after answering /api/app/quit, so it looks exactly like a crash.
  assert.deepEqual(L.tickSteps({
    quitRequested: true, updateRequested: true, serverUp: false, nodeAlive: false,
  }), ['quit'], 'relaunching here would restart an app the owner just deliberately stopped');
});

test('an update request is applied before the health decision, in the same tick', () => {
  assert.deepEqual(L.tickSteps({ updateRequested: true, serverUp: true, windowProbeDue: false }), ['apply-update']);
  assert.deepEqual(L.tickSteps({ updateRequested: true, serverUp: false, nodeAlive: false }), ['apply-update', 'relaunch']);
});

test('a silent port with a live process is waited on, never restarted', () => {
  assert.deepEqual(L.tickSteps({ serverUp: false, nodeAlive: true }), ['wait-booting'],
    'restarting would kill an upload mid-flight and the advisory lock forbids a second copy');
  assert.deepEqual(L.tickSteps({ serverUp: false, nodeAlive: false }), ['relaunch']);
});

test('an unhealthy tick never reaches the window probe', () => {
  assert.deepEqual(L.tickSteps({ serverUp: false, nodeAlive: false, windowProbeDue: true }), ['relaunch'],
    'the probe is only affordable while the server is answering');
  assert.deepEqual(L.tickSteps({ serverUp: true, windowProbeDue: true }), ['probe-window']);
  assert.deepEqual(L.tickSteps({ serverUp: true, windowProbeDue: false }), []);
});

test('the window probe is rate-limited to once a minute', () => {
  assert.equal(L.windowProbeDue(L.WINDOW_PROBE_TICKS - 1), false);
  assert.equal(L.windowProbeDue(L.WINDOW_PROBE_TICKS), true);
  assert.equal(L.WINDOW_PROBE_TICKS, 12, '12 ticks of 5 s = one minute, not every tick');
});

test('the close question fires only on the present-to-absent edge, once', () => {
  assert.equal(L.shouldAskCloseQuestion({ openNow: false, wasOpen: true, alreadyAsked: false }), true);
  assert.equal(L.shouldAskCloseQuestion({ openNow: true, wasOpen: true }), false, 'nothing closed');
  assert.equal(L.shouldAskCloseQuestion({ openNow: false, wasOpen: false }), false,
    'the first probe must not look like a close');
  assert.equal(L.shouldAskCloseQuestion({ openNow: false, wasOpen: true, alreadyAsked: true }), false,
    'a session told once is never told twice');
});

test('a close that was never preceded by a sighting never opens the dialog', () => {
  // Test-AppWindow.ps1 cannot see Edge's --app window at all today, so every probe answers
  // "absent". Without this rule the supervisor asked "stop FB Poster?" ~60 s after every boot,
  // and Yes silently ends posting.
  assert.equal(L.shouldAskCloseQuestion({
    openNow: false, wasOpen: true, alreadyAsked: false, everSeenOpen: false,
  }), false, 'a window we never saw cannot have closed');
  assert.equal(L.shouldAskCloseQuestion({
    openNow: false, wasOpen: true, alreadyAsked: false, everSeenOpen: true,
  }), true, 'once it has been seen, the edge is real');
});

test('boot order: a stale update claim reports and stops rather than booting blind', () => {
  assert.deepEqual(L.bootPlan({ staleClaim: true }), ['abandon-claim', 'report-and-stop']);
  assert.deepEqual(L.bootPlan({ staleClaim: true, serverUp: true }), ['abandon-claim', 'report-and-stop'],
    'the claim wins even over an already-healthy server');
});

test('boot order: an already-serving app is raised, not duplicated', () => {
  assert.deepEqual(L.bootPlan({ serverUp: true }), ['raise-window-and-exit'],
    'a second double-click once spawned a node that died on the advisory lock and looped every 5 s');
  assert.deepEqual(L.bootPlan({ updateRequested: true, serverUp: true }), ['apply-update', 'raise-window-and-exit']);
});

test('a cold boot brings postgres up before the server, then supervises', () => {
  assert.deepEqual(L.bootPlan({}), ['start-postgres', 'start-server', 'wait-health', 'open-window', 'supervise']);
});

test('only a stale-lock status clears postmaster.pid', () => {
  assert.equal(L.shouldClearStalePid(4), true, 'rc=4 is the proof no postmaster owns the file');
  assert.equal(L.shouldClearStalePid(3), false, 'not running is not the same as a stale lock');
  assert.equal(L.shouldClearStalePid(0), false);
  assert.equal(L.shouldClearStalePid(undefined), false);
  assert.equal(L.PG_START_ATTEMPTS, 3);
});
