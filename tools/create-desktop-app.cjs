// Creates the "FB Poster" shortcuts that make this feel like an installed app:
// one on the Desktop, one in Start Menu -> Programs, and one in Start Menu ->
// Programs -> Startup. All three are per-user locations, so no administrator
// rights are needed.
//
// They run node.exe on supervisor.cjs, which starts PostgreSQL and the server if
// needed, opens the app window, and then keeps it running -- so a double-click is
// the whole launch, no terminal and no npm command.
//
// This used to be wscript.exe on start-hidden.vbs. It is not any more because
// antivirus kept quarantining that .vbs by file hash and took the app down with it;
// see the header of supervisor.cjs.
//
// Run with --dry-run to print exactly what would be created without writing.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SUPERVISOR = path.join(ROOT, 'supervisor.cjs');
const ICON = path.join(ROOT, 'public', 'icon.ico');
const NAME = 'FB Poster';

// Absolute, so a shortcut fired at Windows login works before PATH is settled.
const NODE_EXE = fs.existsSync('C:\\Program Files\\nodejs\\node.exe')
  ? 'C:\\Program Files\\nodejs\\node.exe' : 'node.exe';

const dryRun = process.argv.includes('--dry-run');

function psQuote(s) {
  // Single-quoted PowerShell strings escape a quote by doubling it.
  return `'${String(s).replace(/'/g, "''")}'`;
}

function targets() {
  const desktop = path.join(process.env.USERPROFILE || '', 'Desktop', `${NAME}.lnk`);
  const programs = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const startMenu = path.join(programs, `${NAME}.lnk`);
  const startup = path.join(programs, 'Startup', `${NAME}.lnk`);
  const launch = 'FB Poster — starts the database and server, then opens the app';
  return [
    { path: desktop, desc: launch },
    { path: startMenu, desc: launch },
    { path: startup, desc: 'FB Poster — starts on login and keeps posting' },
  ];
}

function buildScript(links) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '$Wsh = New-Object -ComObject WScript.Shell',
    // $Args is a PowerShell automatic variable; a parameter of that name is
    // silently shadowed by it, so this one is deliberately called $LnkArgs.
    'function New-FbLink($Path, $Target, $LnkArgs, $Icon, $WorkDir, $Desc) {',
    '  $dir = Split-Path $Path -Parent',
    '  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '  $s = $Wsh.CreateShortcut($Path)',
    '  $s.TargetPath = $Target',
    '  $s.Arguments = $LnkArgs',
    '  $s.IconLocation = $Icon',
    '  $s.WorkingDirectory = $WorkDir',
    '  $s.Description = $Desc',
    '  $s.Save()',
    '  Write-Output ("created: " + $Path)',
    '}',
  ];
  for (const t of links) {
    lines.push(
      `New-FbLink ${psQuote(t.path)} ${psQuote(t.target)} ${psQuote(t.args)} ` +
      `${psQuote(t.icon)} ${psQuote(t.workdir)} ${psQuote(t.desc)}`,
    );
  }
  return lines.join('\n');
}

function main() {
  if (!fs.existsSync(SUPERVISOR)) throw new Error(`${SUPERVISOR} is missing — the shortcut would launch nothing`);
  if (!fs.existsSync(ICON)) {
    if (dryRun) {
      console.log(`[DESKTOP] (dry-run) icon missing, would run: node ${path.relative(ROOT, path.join(__dirname, 'make-icon.cjs'))}`);
    } else {
      const r = spawnSync(process.execPath, [path.join(__dirname, 'make-icon.cjs')], { stdio: 'inherit' });
      if (r.status !== 0) throw new Error('make-icon.cjs failed — cannot set a shortcut icon');
    }
  }

  const links = targets().map(t => ({
    path: t.path,
    desc: t.desc,
    target: NODE_EXE,
    args: `"${SUPERVISOR}"`,
    icon: `${ICON},0`,
    workdir: ROOT,
  }));

  for (const l of links) {
    const exists = fs.existsSync(l.path);
    console.log(`${dryRun ? '(dry-run) would create' : 'target'}: ${l.path}${exists ? '  [already exists — will be overwritten]' : ''}`);
    console.log(`    TargetPath       = ${l.target}`);
    console.log(`    Arguments        = ${l.args}`);
    console.log(`    IconLocation     = ${l.icon}`);
    console.log(`    WorkingDirectory = ${l.workdir}`);
  }
  if (dryRun) {
    console.log('[DESKTOP] (dry-run) no files written');
    return;
  }

  const script = buildScript(links);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (out) console.log(out.split(/\r?\n/).map(l => `    ${l}`).join('\n'));
  if (r.status !== 0) throw new Error(`PowerShell exited ${r.status} while creating shortcuts`);

  for (const l of links) {
    if (!fs.existsSync(l.path)) throw new Error(`shortcut was not created: ${l.path}`);
  }
  console.log('[DESKTOP] shortcuts created. Double-click "FB Poster" to launch.');
}

main();
