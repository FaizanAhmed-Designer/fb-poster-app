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

test('provision.cmd exists and provisions a private cluster safely', () => {
  assert.ok(exists('installer/launcher/provision.cmd'), 'provision.cmd must exist');
  const p = read('installer/launcher/provision.cmd');
  assert.match(p, /initdb\.exe/, 'must call initdb');
  assert.match(p, /--auth-host=scram-sha-256/, 'must use scram auth for host');
  assert.match(p, /--auth-local=scram-sha-256/, 'must use scram auth for local');
  assert.match(p, /-U\s+"?%PG_USER%/, 'must create the outreachpro superuser');
  assert.match(p, /listen_addresses='127\.0\.0\.1'/, 'must bind loopback only');
  assert.ok(!/PG_PASSWORD=outreachpro/i.test(p), 'must NOT hardcode the weak default password');
  assert.match(p, /RandomNumberGenerator/, 'must generate a cryptographically secure random password');
  assert.ok(!/Get-Random/.test(p), 'must NOT use the non-crypto Get-Random PRNG for the DB superuser password');
  assert.match(p, /FBPOSTER_DATA_DIR/, 'must honor the data-dir override');
});

test('provision.cmd writes a complete .env with the full contract', () => {
  const p = read('installer/launcher/provision.cmd');
  for (const key of ['APP_MODE=local', 'PORT=', 'PG_HOST=127.0.0.1', 'PG_PORT=',
    'PG_USER=', 'PG_PASSWORD=', 'PG_DATABASE=', 'PG_DUMP=', 'PG_PSQL=',
    'UPLOAD_DIR=', 'BACKUP_DIR=', 'LOG_DIR=']) {
    assert.ok(p.includes(key), `provision.cmd .env must set ${key}`);
  }
});

test('shipped launcher scripts contain no hardcoded machine paths', () => {
  const shipped = [
    'installer/launcher/provision.cmd',
    'installer/launcher/ensure-pg.cmd',
    'installer/launcher/Start-FBPoster.cmd',
    'installer/launcher/start-hidden.vbs',
    'installer/launcher/Enable-247-admin.cmd',
    'installer/launcher/Uninstall-247.cmd',
    'installer/launcher/Check-status.cmd',
  ];
  for (const f of shipped) {
    if (!exists(f)) continue; // created in later tasks
    const s = read(f);
    assert.ok(!/C:\\Program Files/i.test(s), `${f} must not hardcode C:\\Program Files`);
    assert.ok(!/D:\\/i.test(s), `${f} must not hardcode a D:\\ path`);
  }
});

test('ensure-pg.cmd starts the bundled cluster and provisions if missing', () => {
  assert.ok(exists('installer/launcher/ensure-pg.cmd'), 'ensure-pg.cmd must exist');
  const s = read('installer/launcher/ensure-pg.cmd');
  assert.match(s, /pg_ctl\.exe/, 'must use bundled pg_ctl');
  assert.match(s, /status\s+-D/, 'must check cluster status');
  assert.match(s, /provision\.cmd/, 'must provision when the cluster is missing');
  assert.match(s, /-w\s+start/, 'must wait for start');
});

test('Start-FBPoster.cmd uses bundled runtime and the data-dir .env', () => {
  assert.ok(exists('installer/launcher/Start-FBPoster.cmd'), 'Start-FBPoster.cmd must exist');
  const s = read('installer/launcher/Start-FBPoster.cmd');
  assert.match(s, /DOTENV_CONFIG_PATH/, 'must point dotenv at the data-dir .env');
  assert.match(s, /runtime\\node/, 'must add bundled node to PATH');
  assert.match(s, /runtime\\ffprobe/, 'must add bundled ffprobe to PATH');
  assert.match(s, /runtime\\node\\node\.exe"\s+server\.cjs/, 'must run bundled node against server.cjs');
  assert.match(s, /ensure-pg\.cmd/, 'must ensure postgres is up first');
  assert.match(s, /EXITCODE.*==.*"2"/, 'must treat exit code 2 as fatal (no restart loop)');
  assert.ok(!/C:\\Program Files/i.test(s), 'no hardcoded Program Files path');
});

test('start-hidden.vbs runs the bundled node hidden with a watchdog', () => {
  assert.ok(exists('installer/launcher/start-hidden.vbs'), 'start-hidden.vbs must exist');
  const s = read('installer/launcher/start-hidden.vbs');
  assert.match(s, /runtime\\node\\node\.exe/, 'must run the bundled node.exe');
  assert.match(s, /DOTENV_CONFIG_PATH/, 'must set DOTENV_CONFIG_PATH for the hidden process');
  assert.match(s, /server\.cjs/, 'must run server.cjs');
  assert.match(s, /Do[\s\S]*Loop/, 'must contain a watchdog loop');
  assert.ok(!/C:\\Program Files/i.test(s), 'no hardcoded Program Files path');
});

test('the 24/7 task is registered per-user, self-elevated, and stores no password for logon mode', () => {
  // Creation moved from the .cmd into Install-247Task.ps1 + FBPoster247.xml.tpl,
  // because schtasks has no CLI flag for waking the machine. The guarantees the old
  // assertions made still have to hold, now split across the two files.
  assert.ok(exists('installer/launcher/Enable-247-admin.cmd'), 'Enable-247-admin.cmd must exist');
  assert.ok(exists('installer/launcher/Install-247Task.ps1'), 'the XML builder must exist');
  const cmd = read('installer/launcher/Enable-247-admin.cmd');
  const ps = read('installer/launcher/Install-247Task.ps1');
  const both = cmd + '\n' + ps;

  assert.match(ps, /'\/Create', '\/TN', \$Task/, 'must create a scheduled task');
  assert.match(cmd, /set "TASK=FBPoster247"/, 'task name must be FBPoster247');
  assert.match(both, /start-hidden\.vbs|__HIDDEN__/, 'task action must run the hidden launcher');
  assert.match(cmd, /-Verb\s+RunAs/, 'must self-elevate');
  assert.match(both, /BootTrigger|'Startup'/, 'must offer an at-startup trigger');
  assert.match(both, /LogonTrigger|'Logon'/, 'must offer an at-logon mode');
  assert.match(ps, /'InteractiveToken'/, 'logon mode must store no password');
  assert.match(ps, /'\/RP', '\*'/, 'startup mode must prompt for the password instead of embedding it');
  assert.ok(!/net session/i.test(cmd), 'must not use `net session` as the elevation probe (LanmanServer-disabled => relaunch loop)');
});

test('Uninstall-247.cmd deletes the scheduled task', () => {
  assert.ok(exists('installer/launcher/Uninstall-247.cmd'), 'Uninstall-247.cmd must exist');
  const s = read('installer/launcher/Uninstall-247.cmd');
  assert.match(s, /schtasks\s+\/Delete/, 'must delete the task');
  assert.match(s, /FBPoster247/, 'must target FBPoster247');
  assert.ok(!/net session/i.test(s), 'must not use `net session` as the elevation probe');
});

test('Check-status.cmd does not require a Windows service', () => {
  assert.ok(exists('installer/launcher/Check-status.cmd'), 'Check-status.cmd must exist');
  const s = read('installer/launcher/Check-status.cmd');
  assert.ok(!/sc\s+query\s+postgresql/i.test(s), 'bundled check must not assume a postgresql service');
  assert.match(s, /Test-NetConnection|pg_ctl/, 'must probe the database directly');
});

test('FBPoster.iss is per-user, has a fixed AppId, and keeps external data', () => {
  assert.ok(exists('installer/FBPoster.iss'), 'FBPoster.iss must exist');
  const s = read('installer/FBPoster.iss');
  assert.match(s, /PrivilegesRequired=lowest/, 'must be a per-user (lowest) install');
  assert.match(s, /^AppId=/m, 'must declare a fixed AppId for upgrades');
  assert.match(s, /\{autopf\}|DefaultDirName=.*FBPoster/, 'installs under the per-user programs dir');
  assert.match(s, /provision\.cmd/, 'must run provision.cmd post-install');
  assert.match(s, /Start-FBPoster\.cmd/, 'must create a shortcut to the launcher');
  assert.ok(!/\{commonpf\}/.test(s), 'must not target the all-users Program Files');
});

test('FBPoster.iss uninstall keeps the data dir by default (opt-in delete)', () => {
  const s = read('installer/FBPoster.iss');
  assert.match(s, /FBPoster/, 'references the data dir name');
  // Data lives outside {app}; UninstallDelete must only clean {app}, never the data root.
  assert.ok(!/UninstallDelete[^\n]*%LOCALAPPDATA%\\FBPoster\\data/i.test(s),
    'must not unconditionally delete the cluster on uninstall');
  assert.match(s, /[Dd]elete.*data|also delete/i, 'must offer an explicit delete-data choice');
});

test('install-startup.cmd targets the bundled hidden watchdog', () => {
  assert.ok(exists('installer/launcher/install-startup.cmd'), 'install-startup.cmd must exist');
  const s = read('installer/launcher/install-startup.cmd');
  assert.match(s, /start-hidden\.vbs/, 'must shortcut the hidden watchdog');
  assert.match(s, /Startup/, 'must write to the Startup folder');
});

test('prune-pgsql.cjs drops non-runtime dirs but keeps bin/lib/share', () => {
  assert.ok(exists('installer/prune-pgsql.cjs'), 'prune-pgsql.cjs must exist');
  const s = read('installer/prune-pgsql.cjs');
  for (const drop of ['doc', 'include', 'symbols', '.pdb']) {
    assert.ok(s.includes(drop), `prune must remove ${drop}`);
  }
  for (const keep of ['bin', 'lib', 'share']) {
    assert.ok(s.includes(keep), `prune must keep ${keep}`);
  }
  assert.match(s, /initdb/, 'must sanity-check the required binaries exist');
});

test('prune-pgsql.cjs DROP_DIRS entries are all lowercase and include the real "pgadmin 4" dir', () => {
  const s = read('installer/prune-pgsql.cjs');
  const m = s.match(/DROP_DIRS\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(m, 'DROP_DIRS set literal must be present');
  const entries = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  assert.ok(entries.length > 0, 'DROP_DIRS must list dirs to drop');
  for (const e of entries) {
    assert.strictEqual(e, e.toLowerCase(), `DROP_DIRS entry "${e}" must be lowercase (copyTree matches lowercased basenames)`);
  }
  assert.ok(entries.includes('pgadmin 4'), `DROP_DIRS must include 'pgadmin 4' — the real pgAdmin folder lowercases to that`);
});

test('build-installer.cmd stages runtimes and excludes sensitive/dev content', () => {
  assert.ok(exists('installer/build-installer.cmd'), 'build-installer.cmd must exist');
  const s = read('installer/build-installer.cmd');
  assert.match(s, /node-\S*-win-x64\.zip|nodejs\.org/, 'must fetch the official Windows Node');
  assert.match(s, /prune-pgsql\.cjs/, 'must prune postgres via the pruner');
  assert.match(s, /ffprobe\.exe/, 'must stage ffprobe');
  assert.match(s, /--omit=dev/, 'must install production deps only');
  assert.match(s, /ISCC|innosetup/i, 'must compile with Inno Setup');
});

test('build-installer.cmd never ships license-server, .env, or any pgdata', () => {
  const s = read('installer/build-installer.cmd');
  assert.match(s, /license-server/, 'must explicitly exclude license-server');
  // Exclusion guard: it must not copy a live cluster or secrets into the payload.
  assert.match(s, /pgdata/, 'must reference pgdata only to EXCLUDE it');
  assert.match(s, /\.env/, 'must reference .env only to EXCLUDE it');
  assert.ok(!/robocopy[^\n]*\\pgdata[^\n]*build\/app/i.test(s),
    'must not copy any pgdata into the staged app');
});

test('build stamps latest.json version and does not hardcode a fake release url', () => {
  const s = read('installer/build-installer.cmd');
  assert.match(s, /latest\.json/, 'must stamp latest.json');
  assert.match(s, /RELEASE_URL/, 'release url comes from a build variable, not a hardcoded guess');
});

test('README-build.md documents prerequisites and RELEASE_URL', () => {
  assert.ok(exists('installer/README-build.md'), 'installer/README-build.md must exist');
  const s = read('installer/README-build.md');
  assert.match(s, /Inno Setup/i, 'must mention Inno Setup');
  assert.match(s, /RELEASE_URL/, 'must document RELEASE_URL');
  assert.match(s, /PGHOME/, 'must document PGHOME');
  // A pin abort is the failure this build produces most often once ffmpeg is gated, and the
  // operator standing at it reads THIS file, not the script's comment block or SOURCES.md.
  assert.match(s, /pin stops matching/i, 'must say what to do when a pinned digest stops matching');
  assert.match(s, /sha256[^\n]*by hand|by hand[^\n]*sha256/i, 're-verifying against the publisher is the step');
  assert.match(s, /SOURCES\.md[^.]*together|together[^.]*SOURCES\.md/, 'pins and provenance are updated as one change');
});

test('resolve-node.cjs honors NODE_VERSION and falls back to latest LTS', () => {
  assert.ok(exists('installer/resolve-node.cjs'), 'resolve-node.cjs must exist');
  const s = read('installer/resolve-node.cjs');
  assert.match(s, /NODE_VERSION/, 'must honor a pinned NODE_VERSION');
  assert.match(s, /nodejs\.org\/dist\/index\.json/, 'must resolve LTS from the official index');
  assert.match(s, /\.lts/, 'must pick an LTS release');
});

test('stamp-latest.cjs writes version and RELEASE_URL into latest.json', () => {
  assert.ok(exists('installer/stamp-latest.cjs'), 'stamp-latest.cjs must exist');
  const s = read('installer/stamp-latest.cjs');
  assert.match(s, /RELEASE_URL/, 'url must come from RELEASE_URL');
  assert.match(s, /version/, 'must set version');
});

test('build-installer.cmd normalizes staged launcher line endings to CRLF', () => {
  const s = read('installer/build-installer.cmd');
  assert.match(s, /crlf\.cjs/, 'must CRLF-normalize staged launchers (goto labels + ^ continuations are LF-fragile)');
  assert.match(s, /crlf\.cjs[^\n]*launcher/, 'must apply crlf.cjs to the staged launcher dir');
});

test('crlf.cjs rewrites .cmd and .vbs files to CRLF', () => {
  assert.ok(exists('installer/crlf.cjs'), 'crlf.cjs must exist');
  const s = read('installer/crlf.cjs');
  assert.ok(s.includes('.cmd') && s.includes('.vbs'), 'must target .cmd and .vbs files');
  assert.match(s, /\\r\\n/, 'must produce CRLF line endings');
});

test('INSTALL.md exists and covers the end-user flow', () => {
  assert.ok(exists('INSTALL.md'), 'INSTALL.md must exist');
  const s = read('INSTALL.md').toLowerCase();
  assert.match(s, /setup\.exe/, 'must tell users to run setup.exe');
  assert.match(s, /127\.0\.0\.1:8081|localhost:8081/, 'must give the app URL');
  assert.match(s, /update/, 'must explain updating');
  assert.match(s, /data|keep/, 'must state data is preserved');
});

test('RUN-LOCALHOST.md points end users to INSTALL.md', () => {
  if (!exists('RUN-LOCALHOST.md')) return;
  assert.match(read('RUN-LOCALHOST.md'), /INSTALL\.md/, 'must link to INSTALL.md');
});

test('FBPoster.iss surfaces the 24/7 enable/remove shortcuts that INSTALL.md names', () => {
  const s = read('installer/FBPoster.iss');
  assert.match(s, /Enable-247-admin\.cmd/, 'must create a Start Menu shortcut for Enable-247-admin.cmd');
  assert.match(s, /Uninstall-247\.cmd/, 'must create a Start Menu shortcut for Uninstall-247.cmd');
});

// ---------------------------------------------------------------------------
// 24/7 wake-to-run. Each rule below is something schtasks really rejected while
// this was being written, not a style preference.
// ---------------------------------------------------------------------------

test('the 24/7 task template is a definition schtasks can actually read', () => {
  const tpl = read('installer/launcher/FBPoster247.xml.tpl');
  assert.match(tpl, /^<\?xml version="1\.0" encoding="UTF-16"\?>/, 'schtasks rejects a UTF-8 declaration');
  assert.match(tpl, /<Task version="1\.2" xmlns="http:\/\/schemas\.microsoft\.com\/windows\/2004\/02\/mit\/task">/);
  assert.match(tpl, /<WakeToRun>__WAKE__<\/WakeToRun>/, 'the wake switch must be a substituted token');

  // Two hyphens in a row are illegal inside an XML comment, and the parser blames a
  // line number instead of saying what is wrong.
  const comments = [...tpl.matchAll(/<!--([\s\S]*?)-->/g)].map(m => m[1]);
  assert.ok(comments.length >= 1, 'template should document itself');
  for (const c of comments) {
    assert.ok(!c.includes('--'), `template comment contains a double hyphen: ${c.slice(0, 60)}`);
  }
  // Nothing may precede the root element except the declaration and comments.
  // (lastIndexOf('-->') is NOT a valid way to find the header: the body carries its
  // own inline comments, so this strips every comment instead.)
  const body = tpl.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?xml[^>]*\?>/, '').trim();
  assert.ok(body.startsWith('<Task '), 'text before the root element is invalid document content');
});

test('the task script writes UTF-16, validates before invoking, and uses XML vocabulary', () => {
  const ps = read('installer/launcher/Install-247Task.ps1');
  assert.match(ps, /\[System\.Text\.Encoding\]::Unicode/, 'must write UTF-16LE, not UTF-8');
  assert.match(ps, /LoadXml\(\$xml\)/, 'must validate the XML locally before calling schtasks');
  assert.match(ps, /__RUNLEVEL__', \$runLevel/);
  assert.match(ps, /'HighestAvailable'/);
  assert.match(ps, /'LeastPrivilege'/);
  assert.doesNotMatch(ps, /__RUNLEVEL__', 'Limited'/, 'Limited is CLI vocabulary and is rejected in XML');
  assert.match(ps, /@\('\/Create', '\/TN', \$Task, '\/XML', \$outFile, '\/F'\)/, 'logon mode must not pass /RU');
  assert.match(ps, /'\/RU', \$ru, '\/RP', '\*'/, 'startup mode lets schtasks prompt for the password');

  // WakeToRun is a task-level setting. In schema 1.2 it is not valid inside a trigger.
  const triggerBlock = ps.slice(ps.indexOf('$checkTrigger'), ps.indexOf('$baseTrigger'));
  assert.doesNotMatch(triggerBlock, /WakeToRun/, 'no WakeToRun inside the trigger definition');
});

test('Enable-247-admin.cmd elevates, asks about waking, and binds the flag correctly', () => {
  const cmd = read('installer/launcher/Enable-247-admin.cmd');
  assert.match(cmd, /Start-Process -FilePath '%~f0' -Verb RunAs/, 'must still self-elevate');
  assert.match(cmd, /choice \/c YN \/m.*wake/i, 'waking stays the user call, not ours');
  assert.match(cmd, /set "WAKE=1"/, '-File passes strings, so a bool parameter needs 1/0');
  assert.doesNotMatch(cmd, /set "WAKE=true"/, '"true" would not bind and the script aborts');
  assert.match(cmd, /set "PS1=.*Install-247Task\.ps1"/, 'must point at the XML builder');
  assert.match(cmd, /-File "%PS1%" -Mode %MODE% -Wake %WAKE%/, 'delegates the XML work with the chosen mode');
  assert.match(cmd, /if not "!RC!"=="0"/, 'must read the exit code with delayed expansion');
  assert.match(cmd, /FBPoster247\.xml\.tpl/, 'must refuse to run when the template is missing');
});

test('the new launcher files ship, because the installer copies the whole launcher dir', () => {
  const build = read('installer/build-installer.cmd');
  assert.match(build, /xcopy "%HERE%\\launcher" "%APP%\\launcher\\" \/e/, 'recursive copy, no per-file allowlist');
  const iss = read('installer/FBPoster.iss');
  assert.match(iss, /Source: "\{#BuildDir\}\\\*";.*recursesubdirs/, 'the installer packs everything staged');
});



// --- update feed integrity (#69) ---
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

// Runs the real stamper in a throwaway dir. withExe writes a file of exeBytes under
// the name the build uses, and hands its absolute path to the script - the path only
// exists inside this helper, so the caller never builds it.
function stampRun({ version = '9.9.9', withExe = false, exeBytes = null, env = {}, extra = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
  try {
    const file = path.join(dir, 'latest.json');
    fs.writeFileSync(file, JSON.stringify({ version: '0.0.0', notes: 'kept by hand', url: 'stale' }), 'utf8');
    const args = [file, version, ...extra];
    if (withExe) {
      const exe = path.join(dir, 'FBPoster-Setup-9.9.9.exe');
      fs.writeFileSync(exe, exeBytes === null ? Buffer.alloc(1024 * 1024 + 7, 'q') : exeBytes);
      args.push(exe);
    }
    let out = '', status = 0;
    try {
      out = execFileSync(process.execPath, [path.join(ROOT, 'installer', 'stamp-latest.cjs'), ...args],
        { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { status = e.status == null ? -1 : e.status; out = `${e.stdout || ''}${e.stderr || ''}`; }
    return { status, out, json: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the publish feed gets the real size and sha256 of the compiled installer', () => {
  const bytes = Buffer.alloc(1024 * 1024 + 7, 'q');
  const r = stampRun({ withExe: true, exeBytes: bytes });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.json.version, '9.9.9');
  assert.equal(r.json.size, bytes.length, 'the published size must be the byte length');
  assert.equal(r.json.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(r.json.fileName, 'FBPoster-Setup-9.9.9.exe');
  assert.equal(r.json.notes, 'kept by hand', 'release notes written by hand are not lost');
});

test('the feed inside the app carries no checksum, because an exe cannot hash itself', () => {
  const r = stampRun({ env: { RELEASE_URL: 'https://example/FBPoster-Setup-9.9.9.exe' } });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.json.url, 'https://example/FBPoster-Setup-9.9.9.exe');
  assert.ok(!('sha256' in r.json), 'an in-app hash would be a claim that nothing verified');
  assert.ok(!('size' in r.json));
  assert.match(r.out, /no integrity fields/);
});

test('a stub or half-written setup file is refused, not stamped', () => {
  const r = stampRun({ withExe: true, exeBytes: Buffer.alloc(100, 'x') });
  assert.equal(r.status, 2, 'a 100 byte "installer" must stop the build');
  assert.match(r.out, /not a finished installer/);
});

test('a missing setup file is an error, not a feed without integrity', () => {
  const r = stampRun({ extra: [path.join('C:\nope', 'FBPoster-Setup-9.9.9.exe')] });
  assert.equal(r.status, 2);
  assert.match(r.out, /setup file not found/);
});

test('a version that is not X.Y.Z is refused by the stamper', () => {
  const r = stampRun({ version: 'v9.9' });
  assert.equal(r.status, 2);
  assert.match(r.out, /must be X\.Y\.Z/);
});

test('the build stamps integrity only after ISCC has produced the exe', () => {
  const lines = read('installer/build-installer.cmd').split(/\r?\n/);
  const inApp = lines.findIndex(l => /stamp-latest\.cjs/.test(l) && /%APP%\\latest\.json/.test(l));
  const compile = lines.findIndex(l => /FBPoster\.iss/.test(l));
  const publish = lines.findIndex(l => /stamp-latest\.cjs/.test(l) && /%DIST%\\latest\.json/.test(l));
  assert.ok(inApp >= 0, 'the copy that ships inside the app is stamped');
  assert.ok(compile >= 0, 'the compile step exists');
  assert.ok(publish >= 0, 'the publish feed is stamped');
  assert.ok(/FBPoster-Setup-%APPVER%\.exe/.test(lines[publish]), 'the publish stamp names the built exe');
  assert.ok(inApp < compile, 'the in-app copy is stamped before it is packed');
  assert.ok(publish > compile, 'hashing the publish feed has to come after the compile');
  assert.match(read('installer/build-installer.cmd'), /upload this with the release/i, 'the build must say what to do with the feed');
});

// --- Task 7: ffmpeg is fetched, verified and staged by the build; never committed ---

test('the build fetches and verifies ffmpeg instead of committing it', () => {
  const build = read('installer/build-installer.cmd');
  const fetch = read('installer/fetch-ffmpeg.cmd');
  assert.match(build, /call "?%HERE%\\fetch-ffmpeg\.cmd"?/, 'the build must invoke the fetcher');
  assert.match(build, /ffmpeg could not be fetched or verified/, 'and must refuse to build without it');
  assert.match(fetch, /gyan\.dev\/ffmpeg\/builds\/ffmpeg-release-essentials\.zip/);
  assert.match(fetch, /certutil -hashfile/, 'the archive and the binary are both hashed, not trusted');
  assert.match(fetch, /ffmpeg-win64\.sha256/i, 'the extracted binary digest is written down');
  assert.match(fetch, /if exist "%BIN%\\ffmpeg\.exe"/, 'a machine that already has it is not re-downloaded');
  assert.match(fetch, /LSS 10000000/, 'an undersized executable stops the build');
  assert.match(fetch, /ffmpeg\.exe" -version/, 'and the binary has to actually run');
  assert.ok(read('.gitignore').includes('tools/bin/'), 'the binary itself stays out of git');
  assert.match(build, /copy \/y "%REPO%\\tools\\bin\\ffmpeg\.exe" "%APP%\\tools\\bin\\ffmpeg\.exe"/, 'ffmpeg is staged into the payload');
});

test('the fetcher cannot let a truncated archive through', () => {
  // A previous download on this machine was cut in half and still reported success, because
  // a pipeline's exit status was read instead of curl's. That failure mode is what this
  // test exists to keep impossible: the byte count is checked, the archive is hashed, and
  // the central directory has to parse before anything is extracted from it.
  const fetch = read('installer/fetch-ffmpeg.cmd');
  assert.match(fetch, /curl -L --fail/, 'the download fails on an HTTP error rather than writing one');
  assert.match(fetch, /-o "%ZIP%" -w "%%\{size_download\} %%\{num_retries\}"/, "curl's own received byte count, and whether it retried, are captured");
  assert.match(fetch, /set "DLRC=!errorlevel!"/, 'curl is the whole command, so its exit code is curl\'s');
  assert.match(fetch, /if not "!DLRC!"=="0"/, 'and a non-zero curl stops the build, not a warning');
  assert.match(fetch, /Content-Length/, 'the size the server declares is asked for');
  assert.match(fetch, /the server says/, 'a short archive is named as a short archive');
  assert.match(fetch, /ffmpeg-release-essentials\.zip\.sha256/, "the publisher's own digest file is fetched");
  assert.match(fetch, /ARCHIVE_SHA256_PIN/, 'the archive digest is pinned in the repo, not trusted at run time');
  assert.match(fetch, /if not "!ARCHASH!"=="!ARCHIVE_SHA256_PIN!"/, 'and a mismatch aborts');
  assert.match(fetch, /ZipFile\]::OpenRead/, 'the central directory has to parse');
  assert.match(fetch, /central directory/i, 'and say so when it does not');
  assert.match(fetch, /-eq 'ffmpeg\.exe'/, 'both members come out of this one archive');
  assert.match(fetch, /-eq 'ffprobe\.exe'/, 'including ffprobe, which is what stops a mixed pair');
});

test('the fetched pair is verified as one matched build', () => {
  const fetch = read('installer/fetch-ffmpeg.cmd');
  assert.match(fetch, /ffprobe-win64\.sha256/i, 'the ffprobe digest is written down too');
  assert.match(fetch, /FFMPEG_SHA256_PIN/, 'each binary is hashed against a digest pinned from this archive');
  assert.match(fetch, /FFPROBE_SHA256_PIN/);
  assert.match(fetch, /if not "!FFMPEGASH!"=="!FFMPEG_SHA256_PIN!"/, 'a binary that is not the pinned one aborts');
  assert.match(fetch, /if not "!FFPROBEASH!"=="!FFPROBE_SHA256_PIN!"/);
  assert.match(fetch, /ffprobe\.exe" -version/, 'and ffprobe has to actually run as well');
  assert.match(fetch, /mixed publishers/, 'the two binaries may not come from two toolchains');
  assert.match(fetch, /for %%F in \("%BIN%\\ffmpeg\.exe" "%BIN%\\ffprobe\.exe"\) do if %%~zF LSS 10000000/,
    'both binaries get the same undersized-executable floor');
  // The failure this guard exists to prevent, named: a machine whose tools\bin holds a gyan.dev
  // ffmpeg next to a BtbN ffprobe - the pair this repo really shipped before Task 7 - must leave
  // fetch-ffmpeg.cmd NON-ZERO, because build-installer.cmd reads nothing but that status.
  // `assert.match(fetch, /exit \/b 1/)` was near-vacuous: the string appears 25 times, so it also
  // passed if the mixed-pair branch had been written as a bare `echo`. Each gate below is matched
  // on its own line, and that line has to carry the abort.
  const gates = [
    ['a mixed ffmpeg/ffprobe pair', /if not "!FTAG!"=="!PTAG!"[^\r\n]*/],
    ['a build that does not name its publisher', /findstr \/i \/c:"gyan\.dev"[^\r\n]*/],
    ['an undersized executable', /if %%~zF LSS 10000000[^\r\n]*/],
    ['ffmpeg.exe that will not run', /echo \[ffmpeg\] ERROR: ffmpeg\.exe would not run[^\r\n]*/],
    ['ffprobe.exe that will not run', /echo \[ffmpeg\] ERROR: ffprobe\.exe would not run[^\r\n]*/],
  ];
  for (const [what, re] of gates) {
    const line = (fetch.match(re) || [''])[0];
    assert.ok(line, `the fetcher no longer has the "${what}" gate at all`);
    assert.match(line, /& exit \/b 1 \)/, `the "${what}" gate must abort the script, not warn and continue`);
  }
});

test('the fetch runs before anything is staged, and the payload copy fails loudly', () => {
  const lines = read('installer/build-installer.cmd').split(/\r?\n/);
  const fetch = lines.findIndex(l => /call "?%HERE%\\fetch-ffmpeg\.cmd"?/.test(l));
  const ffrc = lines.findIndex(l => /ffmpeg could not be fetched or verified/.test(l));
  const stageFfmpeg = lines.findIndex(l => /copy \/y "%REPO%\\tools\\bin\\ffmpeg\.exe" "%APP%\\tools\\bin\\ffmpeg\.exe"/.test(l));
  const stageFfprobe = lines.findIndex(l => /copy \/y "%REPO%\\tools\\bin\\ffprobe\.exe" "%APP%\\tools\\bin\\ffprobe\.exe"/.test(l));
  const stagedOk = lines.findIndex(l => /%APP%\\tools\\bin\\ffmpeg\.exe" \( echo/.test(l));
  const compile = lines.findIndex(l => /FBPoster\.iss/.test(l));
  assert.ok(fetch >= 0, 'the fetcher is called');
  assert.ok(ffrc > fetch, 'and its failure aborts the build');
  assert.ok(stageFfmpeg > fetch && stageFfprobe > fetch, 'both binaries are copied into the staged app after the fetch');
  assert.ok(stagedOk > stageFfmpeg, 'the staged copies are re-checked before packing');
  assert.ok(compile > stageFfmpeg, 'and everything happens before ISCC packs the payload');
  assert.ok(!/if exist "%REPO%\\tools\\bin\\ffmpeg\.exe" copy/.test(lines.join('\n')),
    'the copy is not guarded by an existence test that would skip silently');
});

test('SOURCES.md and the fetcher pins name the same three digests', () => {
  // The provenance file and the build gate are two documents about one fact. If they drift,
  // SOURCES.md becomes a lie that still reads like evidence: it records a digest the build never
  // checks, or the build ships a binary this file does not describe. Nothing else cross-reads
  // them, so this is that cross-check.
  const src = read('tools/bin/SOURCES.md');
  const fetch = read('installer/fetch-ffmpeg.cmd');
  const pins = {};
  for (const m of fetch.matchAll(/set "(ARCHIVE_SHA256_PIN|FFMPEG_SHA256_PIN|FFPROBE_SHA256_PIN)=([0-9a-f]{64})"/g)) {
    pins[m[1]] = m[2].toLowerCase();
  }
  assert.deepEqual(Object.keys(pins).sort(), ['ARCHIVE_SHA256_PIN', 'FFMPEG_SHA256_PIN', 'FFPROBE_SHA256_PIN'],
    'fetch-ffmpeg.cmd must carry exactly the three pinned digests');
  const recorded = (src.match(/^[0-9a-f]{64}$/gm) || []).map((s) => s.toLowerCase());
  assert.equal(recorded.length, 3, `SOURCES.md must record archive + ffmpeg + ffprobe as whole-line digests, saw ${recorded.length}`);
  for (const [name, pin] of Object.entries(pins)) {
    assert.ok(recorded.includes(pin), `${name} (${pin.slice(0, 12)}...) is enforced by the build but recorded nowhere in SOURCES.md`);
  }
  for (const digest of recorded) {
    assert.ok(Object.values(pins).includes(digest),
      `SOURCES.md documents ${digest.slice(0, 12)}... but no pin in fetch-ffmpeg.cmd enforces it - provenance describing a binary the build does not check`);
  }
  // Sizes are the second half of the same claim, and the payload gate compares them. A git-ignored
  // tools/bin on a fresh clone simply has nothing to measure, so the size half is skipped there -
  // the digest half above is the part that can always be checked.
  for (const [file, pinName] of [['ffmpeg.exe', 'FFMPEG_SHA256_PIN'], ['ffprobe.exe', 'FFPROBE_SHA256_PIN']]) {
    if (!exists(`tools/bin/${file}`)) continue;
    const onDisk = fs.statSync(path.join(ROOT, 'tools/bin', file)).size;
    const expected = (src.match(new RegExp(`\`${file}\`[\\s\\S]{0,400}?- Size: (\\d+) bytes`)) || [])[1];
    assert.ok(expected, `SOURCES.md states a byte size under the ${file} heading`);
    assert.equal(onDisk, Number(expected),
      `tools/bin/${file} is ${onDisk} bytes but SOURCES.md says ${expected} under its own heading - ${pinName} describes a different file than the one on disk`);
  }
});

test('the staged ffmpeg pair is compared by byte size, not by existence alone', () => {
  // `copy /y` reports success for a truncated write, and the old gate only asked whether a file
  // sat at the destination. That was the one hop that trusted an exit status: the payload could
  // carry a half-copied ffmpeg.exe, pass every check, and ship an installer whose frame decoder
  // died on every clip. The build now compares the staged length against the verified source.
  const build = read('installer/build-installer.cmd');
  const lines = build.split(/\r?\n/);
  const pairs = [['ffmpeg.exe', 'SRC_FF_BYTES', 'STG_FF_BYTES'], ['ffprobe.exe', 'SRC_PB_BYTES', 'STG_PB_BYTES']];
  for (const [file, src, stg] of pairs) {
    const copyAt = lines.findIndex((l) => l.includes(`tools\\bin\\${file}" "%APP%\\tools\\bin\\${file}`));
    const srcAt = lines.findIndex((l) => l.includes(`set "${src}=%%~zF"`));
    const stgAt = lines.findIndex((l) => l.includes(`set "${stg}=%%~zF"`));
    const gateAt = lines.findIndex((l) => l.includes(`if not "x!${src}!"=="x!${stg}!"`));
    const isccAt = lines.findIndex((l) => /FBPoster\.iss/.test(l));
    assert.ok(copyAt >= 0, `${file} is copied into the payload`);
    assert.ok(srcAt > copyAt && stgAt > copyAt, `${file}: both byte sizes are read after the copy`);
    assert.ok(gateAt > stgAt, `${file}: the comparison happens after both sizes are read`);
    const gate = lines[gateAt] || '';
    assert.match(gate, /exit \/b 1/, `${file}: a staged/source size mismatch must abort the build`);
    assert.match(gate, /ERROR/, `${file}: and the abort has to be loud, not a warning`);
    assert.ok(gateAt < isccAt, `${file} is verified before ISCC packs the payload`);
  }
});

test('SOURCES.md pins where the shipped binaries came from', () => {
  const s = read('tools/bin/SOURCES.md');
  assert.match(s, /ffmpeg-release-essentials\.zip/);
  assert.match(s, /^[0-9a-f]{64}$/m, 'a real sha256, not a stub');
  const digests = s.match(/^[0-9a-f]{64}$/gm) || [];
  assert.ok(digests.length >= 3, `archive + ffmpeg.exe + ffprobe.exe digests, saw ${digests.length}`);
  assert.equal(new Set(digests).size, digests.length, 'no two recorded digests are the same string');
  assert.match(s, /packages\/ffmpeg-[0-9.]+-essentials_build\.zip/, 'the moving release URL is resolved to the artifact it pointed at');
  assert.match(s, /external anchor/i, 'says which digest the publisher itself published');
  assert.match(s, /self-asserted/i, 'and says plainly which ones nothing outside this machine can check');
  assert.match(s, /ffmpeg version [0-9.]+-essentials_build-www\.gyan\.dev/, 'the version each binary reports is recorded');
  assert.match(s, /ffprobe version [0-9.]+-essentials_build-www\.gyan\.dev/);
  assert.ok(!/<[a-z ]+>/.test(s), 'no angle-bracket stubs left in the file');
});
