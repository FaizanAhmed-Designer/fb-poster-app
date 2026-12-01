// Builds the update package that tools/update.cjs installs.
//
//   node tools/pack-update.cjs --version 1.1.0 --notes "what changed" [--dry-run]
//
// Why this exists instead of a typed-out zip command:
//   - `zip` is not installed on this machine, and GNU tar cannot make a zip either,
//     so the archive is built with PowerShell's Compress-Archive.
//   - A root `*.cjs` glob here sweeps in scratch files (live-upload-test.cjs), and a
//     package that carries latest.json / .env / uploads is REJECTED by the updater at
//     install time - on the prod machine, minutes after the app was stopped. This
//     refuses the same names before anything is written.
//   - The version is stamped into the archive. Bumping version.json in the tree first
//     would make the package claim the version the tree already has, and
//     `--require-newer` would (correctly) refuse to install it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { NEVER_COPY } = require('./update.cjs');

// App code only. Anything mutable, machine-specific, or user data stays out.
//
// 'installer' is here because start-hidden.vbs is shipped as a top-level file and now depends
// on installer\launcher\Test-AppWindow.ps1 to know whether the app window is still open.
// Shipping one without the other means an updated machine gets a launcher whose window probe
// silently always answers "open" - a feature that quietly stops working rather than one that
// fails loudly. installer/build (501 MB) and installer/dist (91 MB) are already excluded by
// SKIP_DIR_NAMES, so this adds ~120 KB of scripts and the Inno source.
const TOP_DIRS = ['public', 'config', 'storage', 'tools', 'installer'];
const TOP_FILES = ['server.cjs', 'package.json', 'start-hidden.vbs', 'stop-app.bat'];
const OUT_DIR = process.env.FBPOSTER_UPDATES_DIR || 'D:\\FB-Poster-Updates';
const ZIP_NAME = 'update.zip';

// Machine-local and generated trees that are not the app. tools/bin alone holds
// ffmpeg.exe + ffprobe.exe (201 MB on this machine) and ships nowhere; an update that
// carried it would take longer to copy than to post a video.
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'bin', 'dist', 'build', '.update-pack', '.update-staging', '.update-snapshot']);
const MAX_PACKAGE_BYTES = 40 * 1024 * 1024;

function skipPath(src) {
  return path.relative(ROOT, src).split(path.sep).some(seg => SKIP_DIR_NAMES.has(seg));
}

function stagedBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else total += fs.statSync(full).size;
    }
  }
  return total;
}

// Scratch scripts sitting at the app root are not part of the app. "test"/"spec" as a
// name segment catches them; a module named releaseCheck or tokenWatch is untouched.
function isTestJunk(name) {
  const base = name.replace(/\.cjs$/i, '');
  return /(^|[._-])(test|spec)([._-]|$)/i.test(base);
}

function rootModules() {
  return fs.readdirSync(ROOT).filter(f => f.endsWith('.cjs') && !isTestJunk(f)).sort();
}

function buildList() {
  const files = [...new Set([...TOP_FILES, ...rootModules()])];
  const missing = TOP_FILES.filter(f => !fs.existsSync(path.join(ROOT, f)));
  if (missing.length) throw new Error(`refusing to pack; these do not exist: ${missing.join(', ')}`);
  const dirs = TOP_DIRS.filter(d => fs.existsSync(path.join(ROOT, d)) && fs.statSync(path.join(ROOT, d)).isDirectory());
  return { files, dirs };
}

// The rule the installer enforces, applied before a package exists rather than after
// an update has already stopped the app. Only the real contents are checked: adding
// the forbidden names to this list would make every build "fail" by construction.
function assertNoForbidden({ files, dirs }) {
  const names = [...files, ...dirs, 'version.json'];
  const bad = [...new Set(names.filter(n => NEVER_COPY.has(n)))];
  if (bad.length) throw new Error(`package would carry forbidden entries: ${bad.join(', ')}`);
}

function stage({ files, dirs }, stagingDir, version, notes) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  for (const f of files) fs.copyFileSync(path.join(ROOT, f), path.join(stagingDir, f));
  for (const d of dirs) {
    fs.cpSync(path.join(ROOT, d), path.join(stagingDir, d), { recursive: true, filter: (src) => !skipPath(src) });
  }
  const bytes = stagedBytes(stagingDir);
  if (bytes > MAX_PACKAGE_BYTES) {
    throw new Error(`staged package is ${(bytes / 1024 / 1024).toFixed(1)} MB — over the ${MAX_PACKAGE_BYTES / 1024 / 1024} MB limit, so something that is not app code got in`);
  }
  let channel = 'stable';
  try { channel = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).channel || 'stable'; } catch {}
  fs.writeFileSync(path.join(stagingDir, 'version.json'), JSON.stringify({ version, channel }, null, 2) + '\n');
  // The notes the running app shows beside "Update available" come from the updates
  // folder, never from inside the zip: latest.json in the app tree is in NEVER_COPY, so
  // an update can only ever replace it by hand.
  void notes;
  return path.join(stagingDir, 'version.json');
}

function psQuote(s) { return String(s).replace(/'/g, "''"); }

// -Path, not -LiteralPath: the latter refuses wildcards, and the call exited 0 with no
// archive at all. So success is judged by the file existing, not by the exit code.
function compress(stagingDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  const ps = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `Compress-Archive -Path '${psQuote(path.join(stagingDir, '*'))}' -DestinationPath '${psQuote(zipPath)}' -Force`,
  ], { windowsHide: true, encoding: 'utf8' });
  if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
    throw new Error(`Compress-Archive produced no archive (exit ${ps.status}): ${String(ps.stderr || '').slice(0, 300)}`);
  }
}

function listEntries(zipPath) {
  const script = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$z = [System.IO.Compression.ZipFile]::OpenRead('${psQuote(zipPath)}')`,
    '$z.Entries | ForEach-Object { "ENTRY:" + $_.FullName }',
    "$e = $z.GetEntry('version.json')",
    'if ($e) { $r = New-Object System.IO.StreamReader($e.Open()); $t = $r.ReadToEnd(); $r.Dispose();',
    '  try { "VERSION:" + ($t | ConvertFrom-Json).version } catch { "VERSION:" } }',
    '$z.Dispose()',
  ].join('\n');
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsHide: true, encoding: 'utf8' });
  if (ps.status !== 0) throw new Error(`could not read the archive back: ${String(ps.stderr || '').slice(0, 200)}`);
  const lines = String(ps.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // version.json is pretty-printed, so its content cannot be found by scanning lines:
  // PowerShell parses it and emits one marker line.
  const versionLine = lines.find(l => l.startsWith('VERSION:'));
  const entries = lines.filter(l => l.startsWith('ENTRY:')).map(l => l.slice('ENTRY:'.length));
  return { entries, version: versionLine ? versionLine.slice('VERSION:'.length) : '' };
}

function verifyArchive({ entries, version }, expected, expectedTopFiles) {
  const problems = [];
  const top = entries.map(e => e.split(/[\/\\]/)[0]);
  if (!entries.includes('server.cjs')) problems.push('server.cjs is not at the root of the archive');
  if (!version) problems.push('version.json is missing or unreadable inside the archive');
  else if (version !== expected) problems.push(`archive reports version ${version}, expected ${expected}`);
  for (const f of expectedTopFiles) if (!entries.includes(f)) problems.push(`${f} did not make it in`);
  // Compress-Archive writes directory members with backslashes on Windows.
  for (const probe of ['public/app.js', 'tools/update.cjs', 'config/mode.cjs', 'storage/index.cjs']) {
    const rx = new RegExp(`^${probe.replace('/', '[\\\\/]')}$`);
    if (!entries.some(e => rx.test(e))) problems.push(`${probe} did not make it in`);
  }
  const leaked = [...new Set(top.filter(n => NEVER_COPY.has(n)))];
  if (leaked.length) problems.push(`archive contains forbidden names: ${leaked.join(', ')}`);
  if (problems.length) throw new Error(`archive verification failed:\n  - ${problems.join('\n  - ')}`);
  return entries.length;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function parseArgs(argv) {
  const out = { dryRun: argv.includes('--dry-run') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version') out.version = argv[++i];
    else if (argv[i] === '--notes') out.notes = argv[++i];
    else if (argv[i] === '--out') out.outDir = argv[++i];
  }
  if (!out.version) {
    const cur = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version; } catch { return ''; } })();
    throw new Error(`--version is required (the tree currently says ${cur || 'nothing'})`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(out.version)) throw new Error(`--version must look like 1.1.0, got ${out.version}`);
  out.outDir = out.outDir || OUT_DIR;
  out.notes = out.notes || '';
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const plan = buildList();
  assertNoForbidden(plan);
  const skipped = fs.readdirSync(ROOT).filter(f => f.endsWith('.cjs') && isTestJunk(f));
  console.log(`[PACK] ${plan.files.length} root files + ${plan.dirs.length} folders -> v${args.version}`);
  console.log(`[PACK]   dirs:  ${plan.dirs.join(', ')}`);
  console.log(`[PACK]   root:  ${plan.files.join(', ')}`);
  if (skipped.length) console.log(`[PACK]   skipped as scratch: ${skipped.join(', ')}`);
  if (args.dryRun) { console.log('[PACK] (dry-run) nothing written'); return; }

  const stagingDir = path.join(ROOT, '.update-pack');
  const zipPath = path.join(args.outDir, ZIP_NAME);
  fs.mkdirSync(args.outDir, { recursive: true });
  stage(plan, stagingDir, args.version, args.notes);
  compress(stagingDir, zipPath);
  const check = listEntries(zipPath);
  const count = verifyArchive(check, args.version, ['server.cjs', 'start-hidden.vbs', 'stop-app.bat', 'package.json', 'version.json']);
  fs.rmSync(stagingDir, { recursive: true, force: true });

  fs.writeFileSync(path.join(args.outDir, 'latest.json'), JSON.stringify({
    version: args.version, notes: args.notes, zip: ZIP_NAME, url: '',
  }, null, 2) + '\n');

  const st = fs.statSync(zipPath);
  console.log(`[PACK] ok: ${zipPath}`);
  console.log(`[PACK]   ${count} entries, ${(st.size / 1024).toFixed(0)} KB, sha256 ${sha256(zipPath).slice(0, 16)}...`);
  console.log(`[PACK]   latest.json -> v${args.version}`);
}

module.exports = { isTestJunk, rootModules, buildList, assertNoForbidden, verifyArchive, parseArgs, ZIP_NAME };

if (require.main === module) {
  try { main(); } catch (e) { console.error(`[PACK] FAILED: ${e.message}`); process.exit(1); }
}
