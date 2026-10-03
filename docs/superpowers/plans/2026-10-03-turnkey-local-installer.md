# Turnkey Local-Mode Installer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce a single zero-prerequisite Inno Setup `setup.exe` that installs *Easy FB Poster* (local mode) on a clean Windows PC with bundled Node + PostgreSQL + ffprobe, auto-provisions a private database on first run, and keeps user data safe across updates and uninstall.

**Architecture:** Program files install per-user under `%LOCALAPPDATA%\Programs\FBPoster\` (no admin). All mutable state (Postgres cluster, `.env`, uploads, backups, logs) lives in a **separate** data root `%LOCALAPPDATA%\FBPoster\`, so an upgrade replaces only program files and an uninstall never deletes data. A `provision.cmd` runs `initdb` once with a random superuser password and writes the `.env`; a `Start-FBPoster.cmd` (and hidden `.vbs`) launcher ensures Postgres is up, exports `DOTENV_CONFIG_PATH` at the data-dir `.env`, and runs the bundled `node.exe`. Because `require('dotenv').config()` does NOT honor `DOTENV_CONFIG_PATH` on its own (dotenv 17 resolves `.env` from cwd; the env var is only read by the `dotenv/config` preload), `server.cjs` must load it explicitly: `require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH })` (unset → falls back to cwd `.env`, so dev is unchanged). See Ruling 9 in the SDD ledger. An optional one-UAC Scheduled Task provides 24/7.

**Tech Stack:** Windows batch (`.cmd`), VBScript (`.vbs`), Inno Setup 6 (`.iss`), Node.js (`node --test` for contract tests), portable PostgreSQL 16.4, PowerShell (for `initdb` password gen and shortcuts).

**Spec:** `docs/superpowers/specs/2026-10-03-turnkey-local-installer-design.md`

## Global Constraints

- **Local mode only.** `APP_MODE=local`. `license-server\` is NEVER staged into the installer.
- **Per-user, zero-admin base install.** Inno `PrivilegesRequired=lowest`; install dir `%LOCALAPPDATA%\Programs\FBPoster\`. Only the optional 24/7 step elevates.
- **Data root:** `%LOCALAPPDATA%\FBPoster\` (override with env `FBPOSTER_DATA_DIR` for isolated testing). Program files must never write mutable state under the install dir.
- **Postgres defaults:** host `127.0.0.1`, port `5433` (override `PG_PORT`), superuser `outreachpro`, database `fb_poster`, auth `scram-sha-256`, `listen_addresses='127.0.0.1'`. Random 32-char alphanumeric superuser password — **no fixed/weak credential ever ships or is committed.**
- **App port:** `8081` (override `PORT`).
- **Env var contract used across scripts:** `FBPOSTER_DATA_DIR`, `DOTENV_CONFIG_PATH`, `UPLOAD_DIR`, `BACKUP_DIR`, `LOG_DIR`, `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD`, `PG_DATABASE`, `PG_DUMP`, `PG_PSQL`, `APP_MODE`, `PORT`.
- **Shipped scripts contain no hardcoded machine paths.** No `C:\Program Files`, no `D:\...`. Only `%~dp0`-relative, `%LOCALAPPDATA%`, and `%FBPOSTER_DATA_DIR%`. (The **build** script may reference build-machine paths like `PGHOME` — it is not shipped.)
- **Never touch the dev cluster.** The install-test uses `PG_PORT=5434`, a temp `FBPOSTER_DATA_DIR`, and `PORT=8085`. It must not read/write `D:\01-Coding-Projects\outreachpro-data\pgdata`, the real `fb_poster` DB, or port 5433/8081.
- **No secrets committed.** `.env`, generated passwords, `installer/build/`, and `installer/dist/` stay out of git.
- **Backward compatible.** All app code changes default to current `__dirname` behavior when the new env vars are unset (dev/zip users unaffected).
- **Tests:** `npm test` runs `node --test "test/**/*.cjs"`. New contract tests follow the existing file-content-assertion style of `test/pwa.test.cjs`. The suite must stay green (current baseline: 116 tests).

---

## File Structure

**App code changes (env-configurable data roots):**
- `server.cjs` — `UPLOAD_ROOT` (line 52), `BACKUP_ROOT` (line 54) read env with `__dirname` fallback.
- `localdb.cjs` — `BACKUP_DIR` (line 18) reads env with fallback.
- `logger.cjs` — `LOG_DIR` (line 5) reads env with fallback.

**New installer source (committed; binaries staged, not committed):**
- `installer/launcher/provision.cmd` — first-run `initdb` + `.env` writer (idempotent).
- `installer/launcher/ensure-pg.cmd` — starts the bundled cluster if down (calls provision if missing).
- `installer/launcher/Start-FBPoster.cmd` — daily interactive launcher + watchdog.
- `installer/launcher/start-hidden.vbs` — hidden watchdog for the Startup shortcut.
- `installer/launcher/Enable-247-admin.cmd` — optional self-elevating Scheduled Task.
- `installer/launcher/Uninstall-247.cmd` — removes the Scheduled Task.
- `installer/launcher/Check-status.cmd` — bundled health check (no Windows-service assumption).
- `installer/prune-pgsql.cjs` — copies + prunes the PostgreSQL tree (build-time).
- `installer/resolve-node.cjs` — prints the Node version to bundle (build-time; avoids `for /f` escaping of `>`).
- `installer/stamp-latest.cjs` — stamps `version` + `url` into the staged `latest.json` (build-time).
- `installer/build-installer.cmd` — stages runtimes/deps/app files and compiles the `.iss`.
- `installer/FBPoster.iss` — Inno Setup script.
- `installer/README-build.md` — how to build (build-machine prerequisites, `RELEASE_URL`).

**Repo config/docs:**
- `.gitignore` — allow the shipped launcher `.vbs`; ignore `installer/build/`, `installer/dist/`.
- `INSTALL.md` (new) — single end-user guide.
- `README.md` / `RUN-LOCALHOST.md` — point end users to `INSTALL.md`; keep a clearly-separated developer section.

**Tests (new):**
- `test/dataroots.test.cjs` — data-root env overrides exist with fallbacks.
- `test/installer.test.cjs` — contract tests over every shipped script, the `.iss`, `.gitignore`, and the build script's exclusions.

**Deliverable (staged, not committed):**
- `installer/dist/FBPoster-Setup-<version>.exe`.

---

## Task 1: Env-configurable data roots (uploads, backups, logs)

Makes the app write mutable state wherever `.env` points, so the launcher can redirect uploads/backups/logs into the external data root. Backward compatible: unset env → today's `__dirname` behavior.

**Files:**
- Modify: `server.cjs:52-55`
- Modify: `localdb.cjs:18`
- Modify: `logger.cjs:5`
- Test: `test/dataroots.test.cjs` (create)

**Interfaces:**
- Consumes: nothing.
- Produces: env vars `UPLOAD_DIR`, `BACKUP_DIR`, `LOG_DIR` are honored by the app. Later tasks write these into the data-dir `.env` (Task 4 `provision.cmd`).

- [ ] **Step 1: Write the failing test**

Create `test/dataroots.test.cjs`:

```js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('server.cjs UPLOAD_ROOT honors UPLOAD_DIR with a __dirname fallback', () => {
  const s = read('server.cjs');
  assert.match(s, /UPLOAD_ROOT\s*=\s*process\.env\.UPLOAD_DIR\s*\|\|\s*path\.join\(__dirname,\s*'uploads'\)/,
    'UPLOAD_ROOT must be process.env.UPLOAD_DIR || path.join(__dirname, \'uploads\')');
});

test('server.cjs BACKUP_ROOT honors BACKUP_DIR with a __dirname fallback', () => {
  const s = read('server.cjs');
  assert.match(s, /BACKUP_ROOT\s*=\s*process\.env\.BACKUP_DIR\s*\|\|\s*path\.join\(__dirname,\s*'backups'\)/,
    'BACKUP_ROOT must be process.env.BACKUP_DIR || path.join(__dirname, \'backups\')');
});

test('localdb.cjs BACKUP_DIR honors BACKUP_DIR env with a __dirname fallback', () => {
  const s = read('localdb.cjs');
  assert.match(s, /BACKUP_DIR\s*=\s*process\.env\.BACKUP_DIR\s*\|\|\s*path\.join\(__dirname,\s*'backups'\)/,
    'localdb BACKUP_DIR must read process.env.BACKUP_DIR first');
});

test('logger.cjs LOG_DIR honors LOG_DIR env with a __dirname fallback', () => {
  const s = read('logger.cjs');
  assert.match(s, /LOG_DIR\s*=\s*process\.env\.LOG_DIR\s*\|\|\s*path\.join\(__dirname,\s*'logs'\)/,
    'LOG_DIR must read process.env.LOG_DIR first');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — the four `dataroots` assertions fail (current code has no `process.env.*` prefix).

- [ ] **Step 3: Implement — `server.cjs`**

Replace lines 52-55:

```js
const UPLOAD_ROOT = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
const BACKUP_ROOT = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
fs.mkdirSync(BACKUP_ROOT, { recursive: true });
```

- [ ] **Step 4: Implement — `localdb.cjs`**

Replace line 18:

```js
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backups');
```

- [ ] **Step 5: Implement — `logger.cjs`**

Replace line 5:

```js
const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — all `dataroots` tests green and the existing suite (queueCleanup, pwa, etc.) still green.

- [ ] **Step 7: Commit**

```bash
git add server.cjs localdb.cjs logger.cjs test/dataroots.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat: make uploads/backups/logs roots env-configurable for external data dir"
```

---

## Task 2: Repo config — `.gitignore` and `.env.example`

Allow the shipped launcher `.vbs` to be committed, keep staged binaries/build output out of git, and remove the misleading machine-specific path comment from `.env.example`.

**Files:**
- Modify: `.gitignore`
- Modify: `.env.example:14`
- Test: `test/installer.test.cjs` (create — first block)

**Interfaces:**
- Produces: `installer/launcher/*.vbs` is committable; `installer/build/` and `installer/dist/` are ignored.

- [ ] **Step 1: Write the failing test**

Create `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — the negation rule and `installer/build|dist` ignores are absent; `.env.example` still contains `D:/dev/tools/postgresql`.

- [ ] **Step 3: Implement — `.gitignore`**

Add the negation right after the existing `*.vbs` line, and append the build-output ignores. The file must contain these lines:

```
*.vbs
!installer/launcher/*.vbs
```

and, at the end:

```
installer/build/
installer/dist/
```

(Keep every existing line. `tools/bin/` stays ignored — ffprobe is staged by the build, not committed.)

- [ ] **Step 4: Implement — `.env.example:14`**

Replace the comment line

```
# Local PostgreSQL (defaults match this machine: D:/dev/tools/postgresql on 5433)
```

with

```
# Local PostgreSQL. For an installed build these are generated into
# %LOCALAPPDATA%\FBPoster\.env by the installer's provision step.
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — the three `.gitignore`/`.env.example` assertions green.

- [ ] **Step 6: Verify git sees the shipped `.vbs` as addable**

Run: `git check-ignore installer/launcher/start-hidden.vbs; echo "exit=$?"`
Expected: `exit=1` (NOT ignored). Note: the file does not exist yet — `check-ignore` still reports the pattern result. `git check-ignore tools/bin/ffprobe.exe` should print the path (ignored).

- [ ] **Step 7: Commit**

```bash
git add .gitignore .env.example test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "chore: allow shipped launcher vbs, ignore installer build output"
```

---

## Task 3: `provision.cmd` — first-run cluster provisioning

Idempotent script that creates the private Postgres cluster with a random superuser password, pins it to loopback + the configured port, and writes the data-dir `.env`. Runs at end of install and is re-invoked by `ensure-pg.cmd` if the cluster is missing.

**Files:**
- Create: `installer/launcher/provision.cmd`
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Consumes: bundled `runtime\pgsql\bin\initdb.exe`, `pg_ctl.exe` (present after Task 9 build; for the contract test only the text matters).
- Produces: `%DATA_DIR%\.env` containing every env var in the Global Constraints contract; a running cluster on `%PG_PORT%`. `DATA_DIR = %FBPOSTER_DATA_DIR% || %LOCALAPPDATA%\FBPoster`.

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — `provision.cmd` does not exist.

- [ ] **Step 3: Implement — `installer/launcher/provision.cmd`**

```bat
@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  FB Poster - first-run provisioning. Idempotent, zero-admin.
REM  Creates a private PostgreSQL cluster in the external data dir with a
REM  RANDOM superuser password, pins it to loopback, writes .env, starts it.
REM =====================================================================

REM --- Install dir = parent of this launcher folder ---
set "INSTALL_DIR=%~dp0.."
for %%I in ("%INSTALL_DIR%") do set "INSTALL_DIR=%%~fI"

REM --- Data dir (external; survives update/uninstall). Override for tests. ---
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"
set "PGDATA=%DATA_DIR%\data\pgdata"
set "LOGBIN=%DATA_DIR%\logs"
set "PGBIN=%INSTALL_DIR%\runtime\pgsql\bin"

REM --- Connection defaults (overridable so an isolated test cannot collide) ---
set "PG_HOST=127.0.0.1"
if not defined PG_PORT set "PG_PORT=5433"
if not defined PG_USER set "PG_USER=outreachpro"
if not defined PG_DATABASE set "PG_DATABASE=fb_poster"
if not defined PORT set "PORT=8081"

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
if not exist "%LOGBIN%" mkdir "%LOGBIN%"
if not exist "%DATA_DIR%\data" mkdir "%DATA_DIR%\data"

if not exist "%PGBIN%\initdb.exe" (
  echo [PROVISION] ERROR: bundled PostgreSQL not found at "%PGBIN%".
  echo [PROVISION] This launcher must live in ^<install^>\launcher next to runtime\pgsql.
  exit /b 1
)

REM --- Already provisioned? Then just make sure the cluster is running. ---
if exist "%DATA_DIR%\.env" (
  if not exist "%PGDATA%\PG_VERSION" (
    echo [PROVISION] ERROR: .env exists but the cluster at "%PGDATA%" is gone.
    echo [PROVISION] Delete "%DATA_DIR%" to re-provision from scratch.
    exit /b 1
  )
  echo [PROVISION] Already provisioned. Ensuring PostgreSQL is running...
  call "%~dp0ensure-pg.cmd"
  exit /b 0
)

if exist "%PGDATA%\PG_VERSION" (
  echo [PROVISION] ERROR: cluster exists but .env is missing.
  echo [PROVISION] Delete "%PGDATA%" to re-provision ^(this loses that cluster^).
  exit /b 1
)

REM --- 1) Generate a random 32-char alphanumeric superuser password ---
set "PWFILE=%DATA_DIR%\.pgpass.tmp"
powershell -NoProfile -Command "$cs=(48..57)+(65..90)+(97..122); $rb=[byte[]]::new(32); [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($rb); $pw=-join ($rb | ForEach-Object { [char]$cs[$_ %% $cs.Length] }); [System.IO.File]::WriteAllText('%PWFILE%', $pw)"
if not exist "%PWFILE%" (
  echo [PROVISION] ERROR: could not generate a password.
  exit /b 1
)
set /p PG_PASSWORD=<"%PWFILE%"

REM --- 2) initdb (once) ---
echo [PROVISION] Creating a private PostgreSQL cluster at "%PGDATA%" ...
"%PGBIN%\initdb.exe" -D "%PGDATA%" -U "%PG_USER%" --auth-host=scram-sha-256 --auth-local=scram-sha-256 --pwfile="%PWFILE%" -E UTF8 --locale=C >"%LOGBIN%\initdb.log" 2>&1
set "INITRC=%errorlevel%"
del "%PWFILE%" >nul 2>&1
if not "%INITRC%"=="0" (
  echo [PROVISION] ERROR: initdb failed. See "%LOGBIN%\initdb.log".
  type "%LOGBIN%\initdb.log"
  exit /b 1
)

REM --- 3) Pin to loopback + chosen port ---
>>"%PGDATA%\postgresql.conf" echo.
>>"%PGDATA%\postgresql.conf" echo # ---- FB Poster bundled settings ----
>>"%PGDATA%\postgresql.conf" echo listen_addresses='127.0.0.1'
>>"%PGDATA%\postgresql.conf" echo port=%PG_PORT%

REM --- 4) Write .env (the app reads this via DOTENV_CONFIG_PATH) ---
> "%DATA_DIR%\.env" echo # Generated by FB Poster provision.cmd - safe to keep, do not share.
>>"%DATA_DIR%\.env" echo APP_MODE=local
>>"%DATA_DIR%\.env" echo PORT=%PORT%
>>"%DATA_DIR%\.env" echo PG_HOST=127.0.0.1
>>"%DATA_DIR%\.env" echo PG_PORT=%PG_PORT%
>>"%DATA_DIR%\.env" echo PG_USER=%PG_USER%
>>"%DATA_DIR%\.env" echo PG_PASSWORD=%PG_PASSWORD%
>>"%DATA_DIR%\.env" echo PG_DATABASE=%PG_DATABASE%
>>"%DATA_DIR%\.env" echo PG_DUMP=%PGBIN%\pg_dump.exe
>>"%DATA_DIR%\.env" echo PG_PSQL=%PGBIN%\psql.exe
>>"%DATA_DIR%\.env" echo UPLOAD_DIR=%DATA_DIR%\uploads
>>"%DATA_DIR%\.env" echo BACKUP_DIR=%DATA_DIR%\backups
>>"%DATA_DIR%\.env" echo LOG_DIR=%DATA_DIR%\logs
if not exist "%DATA_DIR%\uploads" mkdir "%DATA_DIR%\uploads"
if not exist "%DATA_DIR%\backups" mkdir "%DATA_DIR%\backups"

echo [PROVISION] Wrote "%DATA_DIR%\.env".

REM --- 5) Start the cluster (the app's ensureDatabase() then creates fb_poster + migrates) ---
call "%~dp0ensure-pg.cmd"
echo [PROVISION] Done.
endlocal
exit /b 0
```

> Note: `ensure-pg.cmd` is created in Task 4. This forward reference is intentional — provision delegates "make sure PG is running" to it (DRY). Until Task 4 lands, provision's final `call` is a no-op error; that is fine because both are committed before the build (Task 9).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — the `provision.cmd` contract tests and the "no hardcoded machine paths" test are green.

- [ ] **Step 5: Commit**

```bash
git add installer/launcher/provision.cmd test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(installer): add first-run postgres provisioning script"
```

---

## Task 4: `ensure-pg.cmd`, `Start-FBPoster.cmd`, `start-hidden.vbs` — daily launch

Starts the bundled cluster if down, points the app at the data-dir `.env`, puts bundled `node`/`ffprobe` on `PATH`, and runs the server under a watchdog that treats `exit 2` as fatal. The `.vbs` is the hidden variant for the Startup shortcut.

**Files:**
- Create: `installer/launcher/ensure-pg.cmd`
- Create: `installer/launcher/Start-FBPoster.cmd`
- Create: `installer/launcher/start-hidden.vbs`
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Consumes: `provision.cmd` (Task 3) — called when the cluster is missing; the `.env` it writes.
- Produces: a running server on `http://127.0.0.1:%PORT%`; `ensure-pg.cmd` guarantees the cluster is up. The `.vbs` is the autostart target (Task 6 wires the shortcut).

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — the three files do not exist.

- [ ] **Step 3: Implement — `installer/launcher/ensure-pg.cmd`**

```bat
@echo off
setlocal
REM Ensure the bundled PostgreSQL cluster exists and is running. Idempotent.
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"
set "PGDATA=%DATA_DIR%\data\pgdata"
set "PGCTL=%~dp0..\runtime\pgsql\bin\pg_ctl.exe"

if not exist "%PGDATA%\PG_VERSION" (
  call "%~dp0provision.cmd"
  exit /b %errorlevel%
)
if not exist "%DATA_DIR%\logs" mkdir "%DATA_DIR%\logs"

"%PGCTL%" status -D "%PGDATA%" >nul 2>&1
if errorlevel 1 (
  echo [FB POSTER] Starting PostgreSQL...
  "%PGCTL%" -D "%PGDATA%" -l "%DATA_DIR%\logs\pg.log" -w start
  if errorlevel 1 (
    echo [FB POSTER] ERROR: PostgreSQL failed to start. See "%DATA_DIR%\logs\pg.log".
    exit /b 1
  )
)
endlocal
exit /b 0
```

- [ ] **Step 4: Implement — `installer/launcher/Start-FBPoster.cmd`**

```bat
@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0.."
set "INSTALL_DIR=%CD%"
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"
set "DOTENV_CONFIG_PATH=%DATA_DIR%\.env"

REM --- Make sure the database is provisioned and running ---
call "%~dp0ensure-pg.cmd"
if errorlevel 1 (
  echo [FB POSTER] Cannot start without the database. See the message above.
  pause
  exit /b 1
)

REM --- Load .env into this shell so PORT is known for the browser URL ---
for /f "usebackq tokens=1,* delims==" %%a in ("%DATA_DIR%\.env") do (
  set "k=%%a"
  if not "!k:~0,1!"=="#" if not "%%a"=="" set "%%a=%%b"
)
if not defined PORT set "PORT=8081"

REM --- Bundled node + ffprobe on PATH (ffprobe powers Reel duration/resolution checks) ---
set "PATH=%INSTALL_DIR%\runtime\node;%INSTALL_DIR%\runtime\ffprobe;%PATH%"

REM --- Open the browser once, then run under a watchdog ---
start "" "http://127.0.0.1:%PORT%"

:loop
echo.
echo [FB POSTER] Starting at %date% %time%  ->  http://127.0.0.1:%PORT%
echo [FB POSTER] Close this window to stop the app.
echo.
"%INSTALL_DIR%\runtime\node\node.exe" server.cjs
set "EXITCODE=%errorlevel%"
if "%EXITCODE%"=="2" (
  echo.
  echo [FB POSTER] Startup failed due to a configuration problem ^(see above^).
  echo [FB POSTER] Restarting will not help. Fix it, then run this again.
  echo.
  pause
  exit /b 2
)
echo [FB POSTER] Server exited ^(code %EXITCODE%^). Restarting in 5s...
timeout /t 5 /nobreak >nul
goto loop
```

- [ ] **Step 5: Implement — `installer/launcher/start-hidden.vbs`**

```vbs
' FB Poster - hidden always-on watchdog (Startup-folder target).
' Runs the bundled node with no window; restarts it if it exits.
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

launcherDir = fso.GetParentFolderName(WScript.ScriptFullName)
installDir  = fso.GetParentFolderName(launcherDir)
WshShell.CurrentDirectory = installDir

dataDir = WshShell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\FBPoster"
override = WshShell.ExpandEnvironmentStrings("%FBPOSTER_DATA_DIR%")
If override <> "%FBPOSTER_DATA_DIR%" And Len(override) > 0 Then dataDir = override

WshShell.Environment("Process")("DOTENV_CONFIG_PATH") = dataDir & "\.env"
WshShell.Environment("Process")("FBPOSTER_DATA_DIR") = dataDir
WshShell.Environment("Process")("PATH") = installDir & "\runtime\node;" & installDir & "\runtime\ffprobe;" & WshShell.Environment("Process")("PATH")

If Not fso.FolderExists(dataDir & "\logs") Then fso.CreateFolder(dataDir & "\logs")
logFile = dataDir & "\logs\server.log"
nodeExe = installDir & "\runtime\node\node.exe"
q = Chr(34)

' Ensure the bundled cluster is up before starting node (hidden).
WshShell.Run "cmd /c " & q & installDir & "\launcher\ensure-pg.cmd" & q, 0, True

Do
  inner = q & nodeExe & q & " server.cjs >> " & q & logFile & q & " 2>&1"
  WshShell.Run "cmd /c " & q & inner & q, 0, True
  WScript.Sleep 5000
Loop
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — the three launch-script tests and the "no hardcoded machine paths" test are green.

- [ ] **Step 7: Commit**

```bash
git add installer/launcher/ensure-pg.cmd installer/launcher/Start-FBPoster.cmd installer/launcher/start-hidden.vbs test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(installer): add bundled launchers (interactive + hidden watchdog)"
```

---

## Task 5: Optional 24/7 — `Enable-247-admin.cmd`, `Uninstall-247.cmd`, `Check-status.cmd`

One-UAC Scheduled Task that runs the launcher as the installing user (so it can reach the per-user data dir), plus its removal and a bundled health check that does **not** assume a Windows service.

**Files:**
- Create: `installer/launcher/Enable-247-admin.cmd`
- Create: `installer/launcher/Uninstall-247.cmd`
- Create: `installer/launcher/Check-status.cmd`
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Consumes: `Start-FBPoster.cmd` (Task 4) as the task action; the data-dir `.env`.
- Produces: Scheduled Task `FBPoster247`; `Check-status.cmd` exit 0 when healthy.

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
test('Enable-247-admin.cmd registers a per-user scheduled task and self-elevates', () => {
  assert.ok(exists('installer/launcher/Enable-247-admin.cmd'), 'Enable-247-admin.cmd must exist');
  const s = read('installer/launcher/Enable-247-admin.cmd');
  assert.match(s, /schtasks\s+\/Create/, 'must create a scheduled task');
  assert.match(s, /FBPoster247/, 'task name must be FBPoster247');
  assert.match(s, /Start-FBPoster\.cmd/, 'task action must run the launcher');
  assert.match(s, /RunAs|\/RL\s+HIGHEST|-Verb\s+RunAs/, 'must self-elevate / request highest privileges');
  assert.match(s, /ONSTART|ONLOGON/, 'must offer an at-startup and/or at-logon trigger');
});

test('Uninstall-247.cmd deletes the scheduled task', () => {
  assert.ok(exists('installer/launcher/Uninstall-247.cmd'), 'Uninstall-247.cmd must exist');
  const s = read('installer/launcher/Uninstall-247.cmd');
  assert.match(s, /schtasks\s+\/Delete/, 'must delete the task');
  assert.match(s, /FBPoster247/, 'must target FBPoster247');
});

test('Check-status.cmd does not require a Windows service', () => {
  assert.ok(exists('installer/launcher/Check-status.cmd'), 'Check-status.cmd must exist');
  const s = read('installer/launcher/Check-status.cmd');
  assert.ok(!/sc\s+query\s+postgresql/i.test(s), 'bundled check must not assume a postgresql service');
  assert.match(s, /Test-NetConnection|pg_ctl/, 'must probe the database directly');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — the three files do not exist.

- [ ] **Step 3: Implement — `installer/launcher/Enable-247-admin.cmd`**

```bat
@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Optional 24/7: register a Scheduled Task that starts FB Poster as the
REM  current user. Needs ONE UAC elevation. Two modes:
REM    [1] At startup, runs whether or not you are logged on (Windows will
REM        ask for your password once and store it, protected by the OS).
REM    [2] At logon, no password stored (only runs after you sign in).
REM =====================================================================

REM --- Self-elevate ---
net session >nul 2>&1
if errorlevel 1 (
  echo [24/7] Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "TASK=FBPoster247"
set "LAUNCHER=%~dp0Start-FBPoster.cmd"
if not exist "%LAUNCHER%" (
  echo [24/7] ERROR: cannot find "%LAUNCHER%".
  pause & exit /b 1
)

echo.
echo  Choose how FB Poster should stay running:
echo    [1] At STARTUP - runs even before you log on (asks for your password once)
echo    [2] At LOGON   - runs after you sign in (no password stored)
echo.
choice /c 12 /m "Select 1 or 2"
if errorlevel 2 goto logon

:startup
echo.
echo [24/7] Creating an at-startup task. Windows will prompt for your password.
schtasks /Create /TN "%TASK%" /TR "\"%LAUNCHER%\"" /SC ONSTART /RU "%USERDOMAIN%\%USERNAME%" /RL HIGHEST /F
if errorlevel 1 ( echo [24/7] Failed to create the task. & pause & exit /b 1 )
goto done

:logon
echo.
echo [24/7] Creating an at-logon task (no password stored).
schtasks /Create /TN "%TASK%" /TR "\"%LAUNCHER%\"" /SC ONLOGON /RU "%USERDOMAIN%\%USERNAME%" /RL HIGHEST /F
if errorlevel 1 ( echo [24/7] Failed to create the task. & pause & exit /b 1 )

:done
echo.
echo [24/7] Done. FB Poster will now start automatically.
echo [24/7] To undo, run: Uninstall-247.cmd
pause
endlocal
```

- [ ] **Step 4: Implement — `installer/launcher/Uninstall-247.cmd`**

```bat
@echo off
setlocal
REM Remove the 24/7 scheduled task. Needs elevation.
net session >nul 2>&1
if errorlevel 1 (
  echo [24/7] Requesting administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)
set "TASK=FBPoster247"
schtasks /Query /TN "%TASK%" >nul 2>&1
if errorlevel 1 (
  echo [24/7] No "%TASK%" task found - nothing to remove.
) else (
  schtasks /Delete /TN "%TASK%" /F
  echo [24/7] Removed "%TASK%".
)
pause
endlocal
```

- [ ] **Step 5: Implement — `installer/launcher/Check-status.cmd`**

```bat
@echo off
setlocal enabledelayedexpansion
REM Bundled health check. Makes NO changes. No Windows-service assumption.
if not defined FBPOSTER_DATA_DIR set "FBPOSTER_DATA_DIR=%LOCALAPPDATA%\FBPoster"
set "DATA_DIR=%FBPOSTER_DATA_DIR%"

REM Read PG_PORT / PORT from the data-dir .env (defaults 5433 / 8081).
set "PG_PORT=5433"
set "PORT=8081"
if exist "%DATA_DIR%\.env" (
  for /f "usebackq tokens=1,* delims==" %%a in ("%DATA_DIR%\.env") do (
    set "k=%%a"
    if not "!k:~0,1!"=="#" (
      if "%%a"=="PG_PORT" set "PG_PORT=%%b"
      if "%%a"=="PORT" set "PORT=%%b"
    )
  )
)

echo ============================================================
echo  FB Poster - status
echo ============================================================
set "RC=0"

echo [1] PostgreSQL on 127.0.0.1:%PG_PORT%
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port %PG_PORT% -WarningAction SilentlyContinue).TcpTestSucceeded){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 ( echo     FAIL - database not reachable & set "RC=1" ) else ( echo     PASS )

echo [2] App on 127.0.0.1:%PORT%
powershell -NoProfile -Command "if((Test-NetConnection 127.0.0.1 -Port %PORT% -WarningAction SilentlyContinue).TcpTestSucceeded){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 ( echo     FAIL - app not running & set "RC=1" ) else ( echo     PASS )

echo [3] Autostart
schtasks /Query /TN "FBPoster247" >nul 2>&1
if not errorlevel 1 ( echo     PASS - 24/7 task present ) else (
  if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\FB-Poster.lnk" (
    echo     PASS - starts at logon ^(Startup shortcut^)
  ) else (
    echo     NOTE - no autostart. Run Enable-247-admin.cmd, or add the Startup shortcut.
  )
)

echo.
if "%RC%"=="0" ( echo  Result: PASS ) else ( echo  Result: FAIL - see above )
echo ============================================================
pause
endlocal & exit /b %RC%
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — all three 24/7 tests green; "no hardcoded machine paths" still green.

- [ ] **Step 7: Commit**

```bash
git add installer/launcher/Enable-247-admin.cmd installer/launcher/Uninstall-247.cmd installer/launcher/Check-status.cmd test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(installer): add optional 24/7 scheduled task and bundled status check"
```

---

## Task 6: `FBPoster.iss` — Inno Setup script

Per-user installer that lays program files under `%LOCALAPPDATA%\Programs\FBPoster\`, runs `provision.cmd` post-install, creates shortcuts, and keeps the external data dir on uninstall (with an explicit opt-in to delete it).

**Files:**
- Create: `installer/FBPoster.iss`
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Consumes: everything staged under `installer/build/app/` (produced by Task 8). `#define AppVersion` / `ReleaseUrl` are passed by the build via `/D`.
- Produces: `installer/dist/FBPoster-Setup-<version>.exe`.

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — `FBPoster.iss` does not exist.

- [ ] **Step 3: Implement — `installer/FBPoster.iss`**

```iss
; FB Poster - per-user installer (local mode). Compiled by build-installer.cmd.
#ifndef AppVersion
  #define AppVersion "1.1.0"
#endif
#ifndef ReleaseUrl
  #define ReleaseUrl ""
#endif
#ifndef BuildDir
  #define BuildDir "build\app"
#endif

#define DataDirName "FBPoster"

[Setup]
AppId=EasyFBPoster-Local
AppName=FB Poster
AppVersion={#AppVersion}
AppPublisher=FB Poster
DefaultDirName={autopf}\FBPoster
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=dist
OutputBaseFilename=FBPoster-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64
UninstallDisplayIcon={app}\runtime\node\node.exe
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Additional icons:"
Name: "autostart"; Description: "Start FB Poster when I sign in"; GroupDescription: "Startup:"; Flags: unchecked
Name: "launchapp"; Description: "Launch FB Poster when setup finishes"; Flags: checkedonce

[Files]
; Program files only. The data dir (%LOCALAPPDATA%\FBPoster) is created at runtime
; by provision.cmd and is NEVER listed here, so upgrades/uninstall leave it intact.
Source: "{#BuildDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\FB Poster"; Filename: "{app}\launcher\Start-FBPoster.cmd"; IconFilename: "{app}\runtime\node\node.exe"
Name: "{autoprograms}\FB Poster Status"; Filename: "{app}\launcher\Check-status.cmd"
Name: "{autoprograms}\FB Poster (Enable 24-7)"; Filename: "{app}\launcher\Enable-247-admin.cmd"; IconFilename: "{app}\runtime\node\node.exe"
Name: "{autoprograms}\FB Poster (Remove 24-7)"; Filename: "{app}\launcher\Uninstall-247.cmd"
Name: "{autodesktop}\FB Poster"; Filename: "{app}\launcher\Start-FBPoster.cmd"; Tasks: desktopicon

[Run]
; Provision the private cluster + .env as the current user. Runs after files land.
Filename: "{app}\launcher\provision.cmd"; StatusMsg: "Setting up your private database (first run)..."; Flags: runhidden waituntilterminated
; Optional Startup-folder shortcut (hidden watchdog).
Filename: "{app}\launcher\install-startup.cmd"; Parameters: ""; StatusMsg: "Adding startup shortcut..."; Flags: runhidden waituntilterminated skipifsilent; Tasks: autostart
; Optionally launch the app.
Filename: "{app}\launcher\Start-FBPoster.cmd"; Description: "Launch FB Poster"; Flags: postinstall nowait skipifsilent; Tasks: launchapp

[UninstallDelete]
; Clean only program files and the shortcut. The data dir is handled in [Code].
Type: filesandordirs; Name: "{app}"
Type: files; Name: "{autostartup}\FB-Poster.lnk"

[Code]
// Ask before deleting user data. Default = KEEP. Data lives in
// %LOCALAPPDATA%\FBPoster, outside {app}, so a normal uninstall never touches it.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{localappdata}\{#DataDirName}');
    if DirExists(DataDir) then
    begin
      if MsgBox('Delete your FB Poster data too?' #13#10#13#10 +
                'This permanently removes your database, connected pages/tokens, ' +
                'queued and uploaded videos, and backups in:' #13#10 + DataDir + #13#10#13#10 +
                'Choose NO to keep your data (recommended).',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      begin
        DelTree(DataDir, True, True, True);
      end;
    end;
  end;
end;
```

> `install-startup.cmd` (referenced by the `autostart` task) is a tiny helper that creates the Startup-folder shortcut to `start-hidden.vbs`. Add it in this task:

Create `installer/launcher/install-startup.cmd`:

```bat
@echo off
setlocal
REM Create a Startup-folder shortcut to the hidden watchdog (per-user, no admin).
set "TARGET=%~dp0start-hidden.vbs"
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP%\FB-Poster.lnk"
powershell -NoProfile -Command ^
  "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%SHORTCUT%');" ^
  "$s.TargetPath='wscript.exe';" ^
  "$s.Arguments='\"%TARGET%\"';" ^
  "$s.WorkingDirectory='%~dp0..';" ^
  "$s.WindowStyle=7;" ^
  "$s.Description='FB Poster (always-on)';" ^
  "$s.Save()"
endlocal
exit /b 0
```

- [ ] **Step 4: Add a contract test for `install-startup.cmd`**

Append to `test/installer.test.cjs`:

```js
test('install-startup.cmd targets the bundled hidden watchdog', () => {
  assert.ok(exists('installer/launcher/install-startup.cmd'), 'install-startup.cmd must exist');
  const s = read('installer/launcher/install-startup.cmd');
  assert.match(s, /start-hidden\.vbs/, 'must shortcut the hidden watchdog');
  assert.match(s, /Startup/, 'must write to the Startup folder');
});
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — all `.iss` and `install-startup.cmd` tests green.

- [ ] **Step 6: Commit**

```bash
git add installer/FBPoster.iss installer/launcher/install-startup.cmd test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(installer): add per-user Inno Setup script with data-preserving uninstall"
```

---

## Task 7: `prune-pgsql.cjs` — shrink the bundled PostgreSQL tree

Copies the build machine's `pgsql` tree into staging and drops non-runtime directories/dev artifacts, then reports the size. Verification that the pruned tree actually runs happens in Task 8 (with automatic fallback to a full copy).

**Files:**
- Create: `installer/prune-pgsql.cjs`
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Consumes: `PGHOME` env (default the dev path). Produces: `<dest>/` pruned tree with `bin/initdb.exe`, `bin/pg_ctl.exe`, `bin/postgres.exe`, `bin/pg_dump.exe`, `bin/psql.exe`.
- Signature: `node installer/prune-pgsql.cjs <srcPgsqlDir> <destDir>`; exit 0 on success.

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — file does not exist.

- [ ] **Step 3: Implement — `installer/prune-pgsql.cjs`**

```js
// Copy + prune a portable PostgreSQL tree to what initdb/postgres/pg_ctl/
// pg_dump/psql actually need at runtime. Best-effort size reduction with a
// conservative keep-list; correctness is verified by the build (Task 8).
const fs = require('fs');
const path = require('path');

const DROP_DIRS = new Set(['doc', 'docs', 'include', 'symbols', 'pgadmin', 'pgadmin4', 'pgadmin 4', 'stackbuilder', 'installer']);
const DROP_EXT = new Set(['.pdb', '.lib', '.exp', '.map']);
const REQUIRED_BIN = ['initdb.exe', 'postgres.exe', 'pg_ctl.exe', 'pg_dump.exe', 'psql.exe'];

function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    const base = path.basename(src).toLowerCase();
    if (DROP_DIRS.has(base)) return 0;
    fs.mkdirSync(dest, { recursive: true });
    let bytes = 0;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      bytes += copyTree(path.join(src, entry.name), path.join(dest, entry.name));
    }
    return bytes;
  }
  const ext = path.extname(src).toLowerCase();
  if (DROP_EXT.has(ext)) return 0;
  fs.copyFileSync(src, dest);
  return st.size;
}

function main() {
  const [src, dest] = process.argv.slice(2);
  if (!src || !dest) {
    console.error('usage: node prune-pgsql.cjs <srcPgsqlDir> <destDir>');
    process.exit(2);
  }
  for (const b of REQUIRED_BIN) {
    if (!fs.existsSync(path.join(src, 'bin', b))) {
      console.error(`[prune] source is missing bin/${b}: ${src}`);
      process.exit(1);
    }
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  // Keep the top-level runtime dirs explicitly; skip known-junk top-level dirs.
  let total = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    total += copyTree(path.join(src, entry.name), path.join(dest, entry.name));
  }
  const mb = (total / 1024 / 1024).toFixed(1);
  console.log(`[prune] copied ${mb} MB to ${dest}`);
  // Sanity: the runtime dirs we rely on should survive the prune.
  for (const d of ['bin', 'lib', 'share']) {
    if (!fs.existsSync(path.join(dest, d))) console.warn(`[prune] note: pruned tree has no ${d}/ dir (source layout may differ)`);
  }
  for (const b of REQUIRED_BIN) {
    if (!fs.existsSync(path.join(dest, 'bin', b))) {
      console.error(`[prune] pruned tree lost bin/${b}`);
      process.exit(1);
    }
  }
}

main();
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Smoke-test the pruner against the real tree (no packaging)**

Run:
```bash
PGHOME="D:/01-Coding-Projects/outreachpro-data/postgresql/pgsql"
node installer/prune-pgsql.cjs "$PGHOME" "installer/build/_prunetest/pgsql"
ls "installer/build/_prunetest/pgsql/bin/initdb.exe"
du -sh "installer/build/_prunetest/pgsql"
rm -rf "installer/build/_prunetest"
```
Expected: prints a copied-MB figure well below 960 MB, `initdb.exe` present. Record the number — Task 8 uses the same logic.

- [ ] **Step 6: Commit**

```bash
git add installer/prune-pgsql.cjs test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(installer): add postgres tree pruner"
```

---

## Task 8: `build-installer.cmd` — stage runtimes/deps/app and compile

Orchestrates the whole build: fetch Node, prune+verify Postgres (fallback to full), copy ffprobe, install production deps, copy app files with strict exclusions, stamp `latest.json`, locate/fetch Inno Setup, compile to `dist/`.

**Files:**
- Create: `installer/resolve-node.cjs`
- Create: `installer/stamp-latest.cjs`
- Create: `installer/build-installer.cmd`
- Create: `installer/README-build.md`
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Consumes: `prune-pgsql.cjs` (Task 7), `FBPoster.iss` (Task 6), all launchers (Tasks 3-6), repo app files.
- Produces: `installer/build/app/` (staged tree) and `installer/dist/FBPoster-Setup-<version>.exe`.

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — files do not exist.

- [ ] **Step 3: Implement — helper scripts, then `installer/build-installer.cmd`**

First `installer/resolve-node.cjs` (prints one line: the Node version to bundle):

```js
// Prints the Node version to bundle: NODE_VERSION if set, else the latest LTS
// from nodejs.org. Kept in a file so build-installer.cmd avoids `for /f`
// escaping of the `>` in arrow functions.
const ver = (process.env.NODE_VERSION || '').trim();
if (ver) {
  console.log(ver.startsWith('v') ? ver : `v${ver}`);
  process.exit(0);
}
fetch('https://nodejs.org/dist/index.json')
  .then((r) => r.json())
  .then((rows) => {
    const lts = rows.find((row) => row.lts);
    if (!lts) { console.error('[resolve-node] no LTS release found'); process.exit(1); }
    console.log(lts.version); // already v-prefixed, e.g. v22.14.0
  })
  .catch((e) => { console.error(`[resolve-node] ${e.message}`); process.exit(1); });
```

Then `installer/stamp-latest.cjs` (writes version + release url into the staged copy):

```js
// usage: node stamp-latest.cjs <path-to-latest.json> <version>
// Sets .version and .url (from RELEASE_URL env; empty if unset -> inert link).
const fs = require('fs');
const [file, version] = process.argv.slice(2);
if (!file || !version) { console.error('usage: node stamp-latest.cjs <file> <version>'); process.exit(2); }
const j = JSON.parse(fs.readFileSync(file, 'utf8'));
j.version = version;
j.url = process.env.RELEASE_URL || '';
fs.writeFileSync(file, JSON.stringify(j, null, 2));
console.log(`[stamp] latest.json -> version=${j.version} url=${j.url || '(empty)'}`);
```

Then `installer/build-installer.cmd`:

```bat
@echo off
setlocal enabledelayedexpansion
REM =====================================================================
REM  Build the FB Poster per-user installer. Run from anywhere; resolves
REM  paths relative to this file. Binaries are STAGED here, never committed.
REM
REM  Build-machine prerequisites (dev only, NOT the end user):
REM    - Node.js on PATH (for prune + npm)
REM    - A portable PostgreSQL 16 tree at %PGHOME%
REM    - ffprobe at ..\tools\bin\ffprobe.exe
REM    - Inno Setup 6 (auto-detected; else downloaded per-user)
REM
REM  Overridable env:
REM    PGHOME      (default D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql)
REM    NODE_VERSION (default: latest LTS from nodejs.org)
REM    RELEASE_URL  (default empty -> in-app update link stays inert)
REM =====================================================================
cd /d "%~dp0"
set "HERE=%CD%"
set "REPO=%HERE%\.."
for %%I in ("%REPO%") do set "REPO=%%~fI"
set "BUILD=%HERE%\build"
set "APP=%BUILD%\app"
set "DIST=%HERE%\dist"

if not defined PGHOME set "PGHOME=D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql"
if not defined RELEASE_URL set "RELEASE_URL="

echo [build] Repo:    %REPO%
echo [build] Staging: %APP%
echo [build] PGHOME:  %PGHOME%

REM --- 0) Sanity + disk space ---
where node >nul 2>&1 || ( echo [build] ERROR: node not on PATH & exit /b 1 )
if not exist "%PGHOME%\bin\initdb.exe" ( echo [build] ERROR: PGHOME invalid: %PGHOME% & exit /b 1 )
if not exist "%REPO%\tools\bin\ffprobe.exe" ( echo [build] ERROR: ffprobe not found & exit /b 1 )

REM --- 1) Read app version from package.json ---
for /f "delims=" %%v in ('node -p "require('%REPO:\=/%/package.json').version"') do set "APPVER=%%v"
if not defined APPVER set "APPVER=1.1.0"
echo [build] Version: %APPVER%

REM --- 2) Clean staging ---
if exist "%BUILD%" rmdir /s /q "%BUILD%"
mkdir "%APP%"
mkdir "%APP%\runtime\node"
mkdir "%APP%\runtime\ffprobe"

REM --- 3) Stage Node (official Windows x64). Only node.exe is needed at runtime. ---
if not defined NODE_VERSION (
  echo [build] Resolving latest Node LTS...
  for /f "delims=" %%v in ('node "%HERE%\resolve-node.cjs"') do set "NODE_VERSION=%%v"
)
if not defined NODE_VERSION ( echo [build] ERROR: could not resolve NODE_VERSION & exit /b 1 )
echo [build] Node %NODE_VERSION%
set "NODE_ZIP=%BUILD%\node-%NODE_VERSION%-win-x64.zip"
set "NODE_URL=https://nodejs.org/dist/%NODE_VERSION%/node-%NODE_VERSION%-win-x64.zip"
curl -L --fail -o "%NODE_ZIP%" "%NODE_URL%" || ( echo [build] ERROR: node download failed & exit /b 1 )
powershell -NoProfile -Command "Expand-Archive -LiteralPath '%NODE_ZIP%' -DestinationPath '%BUILD%\nodex' -Force"
copy /y "%BUILD%\nodex\node-%NODE_VERSION%-win-x64\node.exe" "%APP%\runtime\node\node.exe" >nul || ( echo [build] ERROR: node.exe missing & exit /b 1 )

REM --- 4) Stage PostgreSQL (prune, then VERIFY it can initdb+start; else full copy) ---
echo [build] Pruning PostgreSQL...
node "%HERE%\prune-pgsql.cjs" "%PGHOME%" "%APP%\runtime\pgsql"
call :verify_pg "%APP%\runtime\pgsql"
if errorlevel 1 (
  echo [build] Pruned tree failed verification - falling back to FULL copy.
  rmdir /s /q "%APP%\runtime\pgsql"
  xcopy "%PGHOME%" "%APP%\runtime\pgsql\" /e /i /q /y >nul
  call :verify_pg "%APP%\runtime\pgsql"
  if errorlevel 1 ( echo [build] ERROR: even the full tree failed verification & exit /b 1 )
)

REM --- 5) Stage ffprobe ---
copy /y "%REPO%\tools\bin\ffprobe.exe" "%APP%\runtime\ffprobe\ffprobe.exe" >nul

REM --- 6) Copy app files (STRICT exclusions) ---
echo [build] Copying app files...
REM Copy exactly the git-TRACKED root-level *.cjs modules: server.cjs plus its
REM whole require graph (localdb, logger, monitor, scheduler, scheduling, limits,
REM aicaption, accounts, licenseClient, notify, queueHealth, queueCleanup, fb,
REM publisher, backoff, singleflight, validateVideo). Using git ls-files makes the
REM list COMPLETE and automatically excludes gitignored secrets (poster-jwt.cjs,
REM test-publish*.cjs) and every subdir module (license-server\, test\).
REM Filter is deterministic: git prints paths with "/"; a path whose "/"-stripped
REM form equals itself has NO slash => it is a root-level module => copy it.
REM (A prior `findstr /r "/"` version spammed "Bad command line" and was locale-
REM fragile; subdir files were only skipped because copy then failed on their path.)
for /f "delims=" %%F in ('git -C "%REPO%" ls-files "*.cjs"') do (
  set "CF=%%F"
  if "!CF:/=!"=="!CF!" copy /y "%REPO%\!CF!" "%APP%\" >nul
)
xcopy "%REPO%\public" "%APP%\public\" /e /i /q /y >nul
copy /y "%REPO%\latest.json" "%APP%\latest.json" >nul
if exist "%REPO%\privacy-policy.html" copy /y "%REPO%\privacy-policy.html" "%APP%\" >nul
if exist "%REPO%\terms.html" copy /y "%REPO%\terms.html" "%APP%\" >nul
REM toast.ps1 is required by notify.cjs (tools\toast.ps1). tools\bin is NOT copied.
mkdir "%APP%\tools"
if exist "%REPO%\tools\toast.ps1" copy /y "%REPO%\tools\toast.ps1" "%APP%\tools\toast.ps1" >nul
REM Launchers
xcopy "%HERE%\launcher" "%APP%\launcher\" /e /i /q /y >nul
REM EXCLUDED on purpose: license-server\, test\, _archive\, node_modules (dev),
REM   .env, backups\, uploads\, logs\, *.log, any pgdata, all dev *.cmd/*.bat/*.vbs.

REM --- 7) Production deps into the staged app ---
echo [build] Installing production dependencies...
copy /y "%REPO%\package.json" "%APP%\package.json" >nul
if exist "%REPO%\package-lock.json" copy /y "%REPO%\package-lock.json" "%APP%\package-lock.json" >nul
pushd "%APP%"
if exist package-lock.json ( call npm ci --omit=dev --no-audit --no-fund ) else ( call npm install --omit=dev --no-audit --no-fund )
set "NPMRC=!errorlevel!"
popd
if not "!NPMRC!"=="0" ( echo [build] ERROR: npm dependency install failed & exit /b 1 )

REM --- 8) Stamp latest.json (version + release url) ---
node "%HERE%\stamp-latest.cjs" "%APP%\latest.json" "%APPVER%"
if "%RELEASE_URL%"=="" echo [build] WARNING: RELEASE_URL empty - in-app update link will be inert.

REM --- 9) Locate or fetch Inno Setup (build-machine only) ---
set "ISCC="
where ISCC >nul 2>&1 && set "ISCC=ISCC"
if not defined ISCC if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not defined ISCC if exist "%BUILD%\inno\ISCC.exe" set "ISCC=%BUILD%\inno\ISCC.exe"
if not defined ISCC (
  echo [build] Inno Setup not found. Downloading a per-user copy...
  set "INNO_URL=https://files.jrsoftware.org/is/6/innosetup-6.4.3.exe"
  curl -L --fail -o "%BUILD%\innosetup.exe" "!INNO_URL!" || ( echo [build] ERROR: could not download Inno Setup. Install Inno Setup 6 manually and re-run. & exit /b 1 )
  "%BUILD%\innosetup.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /PRIVILEGESREQUIRED=lowest /DIR="%BUILD%\inno"
  if exist "%BUILD%\inno\ISCC.exe" ( set "ISCC=%BUILD%\inno\ISCC.exe" ) else (
    echo [build] ERROR: Inno Setup install failed. Install Inno Setup 6 ^(https://jrsoftware.org/isdl.php^) once, then re-run. & exit /b 1
  )
)
echo [build] Using ISCC: %ISCC%

REM --- 10) Compile ---
if not exist "%DIST%" mkdir "%DIST%"
"%ISCC%" /Qp /O"%DIST%" /DAppVersion="%APPVER%" /DReleaseUrl="%RELEASE_URL%" "%HERE%\FBPoster.iss"
if errorlevel 1 ( echo [build] ERROR: ISCC compile failed & exit /b 1 )

echo.
echo [build] SUCCESS. Installer:
dir /b "%DIST%\FBPoster-Setup-*.exe"
for %%F in ("%DIST%\FBPoster-Setup-%APPVER%.exe") do echo [build] Size: %%~zF bytes
endlocal
exit /b 0

:verify_pg
REM %1 = pgsql root. Prove the pruned tree can initdb + start + answer, on a
REM throwaway port/dir, then tear it down. Returns errorlevel 1 on any failure.
set "VP=%~1"
set "VROOT=%BUILD%\_verify"
set "VDATA=%VROOT%\data"
set "VPORT=5499"
if exist "%VROOT%" rmdir /s /q "%VROOT%"
mkdir "%VDATA%"
set "VPWFILE=%VROOT%\pw"
powershell -NoProfile -Command "[IO.File]::WriteAllText('%VPWFILE%','Verify1234567890Verify1234567890')"
"%VP%\bin\initdb.exe" -D "%VDATA%" -U outreachpro --auth-host=scram-sha-256 --auth-local=scram-sha-256 --pwfile="%VPWFILE%" -E UTF8 --locale=C >"%VROOT%\initdb.log" 2>&1
if errorlevel 1 ( echo [verify] initdb FAILED & type "%VROOT%\initdb.log" & exit /b 1 )
>>"%VDATA%\postgresql.conf" echo port=%VPORT%
>>"%VDATA%\postgresql.conf" echo listen_addresses='127.0.0.1'
"%VP%\bin\pg_ctl.exe" -D "%VDATA%" -l "%VROOT%\pg.log" -w start
if errorlevel 1 ( echo [verify] start FAILED & type "%VROOT%\pg.log" & "%VP%\bin\pg_ctl.exe" -D "%VDATA%" stop -m immediate >nul 2>&1 & exit /b 1 )
set "PGPASSWORD=Verify1234567890Verify1234567890"
"%VP%\bin\psql.exe" -h 127.0.0.1 -p %VPORT% -U outreachpro -d postgres -c "select 1" >"%VROOT%\q.log" 2>&1
set "VQ=!errorlevel!"
set "PGPASSWORD="
"%VP%\bin\pg_ctl.exe" -D "%VDATA%" stop -m immediate >nul 2>&1
rmdir /s /q "%VROOT%" >nul 2>&1
if not "%VQ%"=="0" ( echo [verify] query FAILED & exit /b 1 )
echo [verify] pruned PostgreSQL OK ^(initdb+start+query^)
exit /b 0
```

- [ ] **Step 4: Implement — `installer/README-build.md`**

```markdown
# Building the FB Poster installer (developer/build machine only)

End users do NOT need any of this — they just run `setup.exe`. This is how a
maintainer produces that `setup.exe`.

## Prerequisites (one-time, on the build machine)
- **Node.js** on `PATH` (used by the pruner and `npm install --omit=dev`).
- A **portable PostgreSQL 16** tree. Set `PGHOME` to its `pgsql` folder
  (default: `D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql`).
- **ffprobe** at `..\tools\bin\ffprobe.exe`.
- **Inno Setup 6** — auto-detected; if missing the build tries a per-user
  download. Installing it once from https://jrsoftware.org/isdl.php is the most
  reliable path.

## Build
```
set RELEASE_URL=https://your-host/path/FBPoster-Setup-1.1.0.exe
installer\build-installer.cmd
```
Output: `installer\dist\FBPoster-Setup-<version>.exe`.

## Variables
- `PGHOME` — source PostgreSQL tree.
- `NODE_VERSION` — pin Node (default: latest LTS from nodejs.org).
- `RELEASE_URL` — where the installer will be hosted. Stamped into `latest.json`
  so the in-app "update available" banner links to it. If left empty the banner
  link stays inert (safe, but users can't auto-navigate to the download).

## What is excluded from the payload
`license-server\` (operator backend), `test\`, `_archive\`, dev `node_modules`,
`.env`, `backups\`, `uploads\`, `logs\`, any `pgdata`, and every dev-only
`*.cmd`/`*.bat`/`*.vbs` in the repo root. Only the bundled launchers under
`installer\launcher\` ship.

## Size
Staged payload is ~0.5-1.2 GB; the compressed installer is typically
~250-500 MB depending on how much PostgreSQL pruning succeeds. The pruner is
verified (initdb + start + query) and falls back to the full tree if needed.
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test`
Expected: PASS — all build/README tests green.

- [ ] **Step 6: Commit**

```bash
git add installer/resolve-node.cjs installer/stamp-latest.cjs installer/build-installer.cmd installer/README-build.md test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(installer): add build pipeline (stage node/pg/ffprobe/deps, compile iss)"
```

---

## Task 9: End-user docs (`INSTALL.md`) + retire conflicting guides

One plain-English end-user guide; developer instructions clearly separated; the two conflicting run guides point to it.

**Files:**
- Create: `INSTALL.md`
- Modify: `README.md` (top "run" section)
- Modify: `RUN-LOCALHOST.md` (top pointer)
- Test: `test/installer.test.cjs` (append)

**Interfaces:**
- Produces: `INSTALL.md` referenced by the repo docs.

- [ ] **Step 1: Write the failing test**

Append to `test/installer.test.cjs`:

```js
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — `INSTALL.md` missing.

- [ ] **Step 3: Implement — `INSTALL.md`**

Write a plain-English guide with these sections (real prose, no placeholders):

```markdown
# Installing FB Poster (Windows)

FB Poster is a self-contained app. You do **not** need to install Node.js,
PostgreSQL, or anything else first — the installer includes everything.

## 1. Install
1. Download `FBPoster-Setup-<version>.exe`.
2. Double-click it. If Windows SmartScreen appears (the app is not code-signed
   yet), click **More info → Run anyway**.
3. Wait for it to finish. On first run it creates a small private database for
   you automatically — this happens once and takes a few seconds.
4. When it's done, FB Poster opens in your browser at **http://127.0.0.1:8081**.

No administrator rights are needed for the normal install.

## 2. Use it
- Start it any time from the **FB Poster** shortcut (Start Menu or desktop).
- Connect your Facebook pages inside the app (Pages → Connect). Your page tokens
  are stored only on your PC, in your private database.
- To have it start automatically when you sign in, tick "Start FB Poster when I
  sign in" during install, or run **Enable 24-7** later (see below).

## 3. Keep it running 24/7 (optional)
Run **Enable 24-7 (admin)** from the FB Poster Start Menu folder. It asks for
administrator approval once. Choose:
- **At startup** — runs even before you log on (Windows stores your password,
  protected by the OS), or
- **At logon** — no password stored; runs after you sign in.

To turn this off, run **Uninstall 24-7**.

## 4. Your data
Everything you add — connected pages and tokens, queued videos, uploads,
settings, and backups — is stored in `%LOCALAPPDATA%\FBPoster`, **separate from
the program files**.

## 5. Update
Download the new `FBPoster-Setup-<version>.exe` and run it. It replaces the
program files and **keeps all your data**. If the app shows an "update
available" banner, it links to the new installer.

## 6. Uninstall
Uninstall from Windows Settings → Apps → FB Poster. By default your data is
**kept**. You'll be asked whether to also delete your data; choose **No** unless
you want everything gone permanently.

## Troubleshooting
- Run **FB Poster Status** (Start Menu) to see whether the database and app are
  up.
- If the app won't start, look at `%LOCALAPPDATA%\FBPoster\logs\`.

---
### Developers
This project can also be run from source without the installer:
`npm install && npm start` (needs Node 20+ and a PostgreSQL server; set `PG_*`
in a root `.env`). See `RUN-LOCALHOST.md`.
```

- [ ] **Step 4: Implement — point the old guides at `INSTALL.md`**

At the very top of `RUN-LOCALHOST.md`, insert:

```markdown
> **End users:** install with `setup.exe` instead — see [INSTALL.md](INSTALL.md).
> This page is for running from source (developers).
```

In `README.md`, in the section that currently says to run `npm install && npm start` (or double-click `start-local.cmd`), add a line above it:

```markdown
> **Just want to install and use it?** See [INSTALL.md](INSTALL.md) for the
> one-click `setup.exe`. The steps below are for running from source.
```

(Read each file first to place the note at the correct heading; do not delete the existing developer instructions.)

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add INSTALL.md README.md RUN-LOCALHOST.md test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "docs: add end-user INSTALL.md and point run guides at it"
```

---

## Task 10: Build the real installer (in this workspace)

Actually run the pipeline and produce `dist\FBPoster-Setup-<version>.exe`. Heavy network + disk step; run inline with the user available.

**Files:**
- Produces (untracked): `installer/build/`, `installer/dist/FBPoster-Setup-1.1.0.exe`

**Interfaces:**
- Consumes: Tasks 1-9. Produces: a real installer to test in Task 11.

- [ ] **Step 1: Preflight — disk + inputs**

Run:
```bash
df -h /d | tail -1
ls -d "D:/01-Coding-Projects/outreachpro-data/postgresql/pgsql/bin"
ls -la tools/bin/ffprobe.exe
```
Expected: ≥ 4 GB free on D:, PGHOME `bin` present, ffprobe present. If disk < 4 GB, stop and tell the user.

- [ ] **Step 2: Run the build**

Run:
```bash
cmd //c "installer\build-installer.cmd"
```
(Use `cmd //c` from Git Bash, or run the `.cmd` from a normal cmd prompt.) Expected tail output: `[verify] pruned PostgreSQL OK`, `[build] SUCCESS. Installer:` and a `FBPoster-Setup-1.1.0.exe` line with a byte size.

- [ ] **Step 3: Record the artifact**

Run:
```bash
ls -la installer/dist/
```
Expected: one `FBPoster-Setup-1.1.0.exe`. Note its size (report to the user; expected ~250-500 MB).

- [ ] **Step 4: Sanity-check the payload contains no secrets / no license-server**

Run:
```bash
ls installer/build/app | sort
echo "--- must be empty: ---"
find installer/build/app -iname '*.env' -o -iname 'pgdata' -o -ipath '*license-server*' 2>/dev/null
```
Expected: `installer/build/app` has `server.cjs`, `public/`, `node_modules/`, `runtime/`, `launcher/`, `latest.json`, `tools/toast.ps1`, `package.json`. The find command returns **nothing** (no `.env`, no `pgdata`, no `license-server`).

- [ ] **Step 5: Confirm staged `latest.json` is stamped**

Run:
```bash
cat installer/build/app/latest.json
```
Expected: `"version": "1.1.0"` and `"url"` equal to `RELEASE_URL` (empty if unset). Must NOT contain a fabricated URL.

- [ ] **Step 6: No commit** (build/ and dist/ are gitignored). Verify:

Run: `git status --short installer/`
Expected: only tracked source under `installer/` (already committed); no `build/` or `dist/` entries.

---

## Task 11: Isolated install-test + live verification (spec §11)

Install the real `setup.exe` into throwaway locations on **test port 5434** and **app port 8085** with a **temp data dir**, then prove provisioning, boot, UI/PWA, ffprobe, status, and uninstall behavior. **Never** touches the dev cluster (5433), the real `%LOCALAPPDATA%\FBPoster`, or the real `fb_poster` DB.

**Files:** none (verification only).

**Interfaces:**
- Consumes: `installer/dist/FBPoster-Setup-1.1.0.exe`.

- [ ] **Step 1: Set isolation env and silently install**

Run (single cmd session so env carries into `[Run] provision.cmd`):
```bat
set "FBPOSTER_DATA_DIR=%TEMP%\fbp-test-data"
set "PG_PORT=5434"
set "PORT=8085"
if exist "%TEMP%\fbp-test-data" rmdir /s /q "%TEMP%\fbp-test-data"
if exist "%TEMP%\fbp-test-app" rmdir /s /q "%TEMP%\fbp-test-app"
"installer\dist\FBPoster-Setup-1.1.0.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="%TEMP%\fbp-test-app"
```
Expected: exit 0; `%TEMP%\fbp-test-app` populated; `%TEMP%\fbp-test-data\.env` exists.

- [ ] **Step 2: Assert first-run provisioning**

Run:
```bash
DATA="$TEMP/fbp-test-data"
test -f "$DATA/data/pgdata/PG_VERSION" && echo "cluster OK"
grep -E '^(PG_PORT|PG_USER|PG_DATABASE|UPLOAD_DIR|BACKUP_DIR|LOG_DIR)=' "$DATA/.env"
grep -c 'PG_PASSWORD=..' "$DATA/.env"   # password present, length>1, NOT the weak default
grep -q 'PG_PASSWORD=outreachpro' "$DATA/.env" && echo "FAIL weak pw" || echo "pw OK"
```
Expected: `cluster OK`; `.env` shows `PG_PORT=5434`, `UPLOAD_DIR/BACKUP_DIR/LOG_DIR` under the temp data dir; `pw OK` (random password, not `outreachpro`).

- [ ] **Step 3: Assert the cluster is listening on 5434 and `fb_poster` was created + migrated**

Run:
```bat
set "PGBIN=%TEMP%\fbp-test-app\runtime\pgsql\bin"
set "PGPASSWORD=<the value from .env>"
"%PGBIN%\psql.exe" -h 127.0.0.1 -p 5434 -U outreachpro -d postgres -c "select datname from pg_database where datname='fb_poster'"
"%PGBIN%\psql.exe" -h 127.0.0.1 -p 5434 -U outreachpro -d fb_poster -c "select max(version) from schema_version"
```
Expected: `fb_poster` row returned; `schema_version` max equals the latest migration index (9). Read the password from `.env` for `PGPASSWORD` — do not echo it.

- [ ] **Step 4: Assert app boot reaches "listening" (exit 0 path, not exit 2)**

Run:
```bat
set "FBPOSTER_DATA_DIR=%TEMP%\fbp-test-data"
"%TEMP%\fbp-test-app\launcher\Start-FBPoster.cmd"
```
Watch for `[FB-POSTER] listening on http://127.0.0.1:8085` and `Scheduler started OK` / `Monitor started OK`. Then leave it running for the browser step. (If it exits 2, capture the printed cause — that's a real failure to fix, not to suppress.)

- [ ] **Step 5: Assert UI + PWA in the live browser (browser-use MCP)**

Using the `browser-use` MCP tools (`mcp_call` with `mcp__browser-use__*`):
1. `navigate_page` to `http://127.0.0.1:8085`.
2. `list_console_messages` — assert no errors.
3. `evaluate_script`: `navigator.serviceWorker.getRegistration().then(r => !!(r && r.active))` → `true` (SW active).
4. `evaluate_script`: `navigator.serviceWorker.controller !== null` → controlling.
5. `evaluate_script` fetch the manifest and assert content type:
   `fetch('/manifest.webmanifest').then(r=>r.headers.get('content-type'))` → contains `application/manifest+json`.
6. Range/206 through the SW: `fetch('/api/health', {headers:{Range:'bytes=0-1'}}).then(r=>r.status)` — if `/api/health` isn't rangeable, instead assert a static asset returns 200 and that `/uploads/` is guarded by reading `sw.js`. (Do NOT fabricate queue data.)
Expected: SW active + controlling, manifest content-type correct, no console errors.

> Note: real video 206-through-SW was already proven in the prior PWA task. Here the queue is empty, so assert SW/manifest/no-errors and the `/uploads/` guard rather than inventing a video row.

- [ ] **Step 6: Assert ffprobe is on the launcher PATH**

Run:
```bat
set "PATH=%TEMP%\fbp-test-app\runtime\ffprobe;%PATH%"
ffprobe -version
```
Expected: prints an ffprobe version banner (proves the bundled binary runs). Also confirm `Start-FBPoster.cmd` prepends `runtime\ffprobe` (Task 4 test already asserts this).

- [ ] **Step 7: Assert `Check-status.cmd` reports PASS for the bundled setup**

Run:
```bat
set "FBPOSTER_DATA_DIR=%TEMP%\fbp-test-data"
"%TEMP%\fbp-test-app\launcher\Check-status.cmd"
```
Expected: `[1] PostgreSQL on 127.0.0.1:5434 PASS`, `[2] App on 127.0.0.1:8085 PASS`, `Result: PASS`.

- [ ] **Step 8: Stop the test app and cluster**

Run:
```bat
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*fbp-test-app*server.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
"%TEMP%\fbp-test-app\runtime\pgsql\bin\pg_ctl.exe" -D "%TEMP%\fbp-test-data\data\pgdata" stop -m fast
```
Expected: node stopped; `pg_ctl` reports stopped.

- [ ] **Step 9: Uninstall test — data kept by default**

Run:
```bat
"%TEMP%\fbp-test-app\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
```
When the "Delete your FB Poster data too?" prompt appears, answer **NO** (default). In silent mode the `[Code]` MsgBox defaults to NO/keep.
Then assert:
```bash
test -d "$TEMP/fbp-test-data/data/pgdata" && echo "data KEPT (correct)"
test -d "$TEMP/fbp-test-app" && echo "app dir still present" || echo "app removed"
```
Expected: `data KEPT (correct)`. Program files under `fbp-test-app` removed (or only the uninstaller stub remains).

> The "also delete data" branch is interactive (MsgBox YES). Verify it manually once: re-install, uninstall **interactively** (no `/VERYSILENT`), click **Yes**, and confirm `%TEMP%\fbp-test-data` is gone. Record the result.

- [ ] **Step 10: Cleanup — remove all test residue**

Run:
```bash
rm -rf "$TEMP/fbp-test-app" "$TEMP/fbp-test-data"
schtasks /Query /TN "FBPoster247" >/dev/null 2>&1 && schtasks /Delete /TN "FBPoster247" /F
rm -f "$APPDATA/Microsoft/Windows/Start Menu/Programs/Startup/FB-Poster.lnk"
```
Expected: no `fbp-test-*` dirs, no `FBPoster247` task, no test Startup shortcut. **Confirm the dev cluster on 5433 was never touched** — `git status` clean, and the app's real data intact.

- [ ] **Step 11: Full regression**

Run: `npm test`
Expected: all tests green (baseline 116 + the new dataroots/installer contracts). Record the final count.

- [ ] **Step 12: Report results to the user**

Summarize: installer size, provision OK, boot OK, PWA OK, ffprobe OK, status PASS, uninstall-keeps-data OK, delete-data OK (manual), cleanup done, `npm test` count. Note anything that fell back (e.g., full PG copy if pruning failed to verify).

---

## Self-Review

**Spec coverage (§ by §):**
- §1 Problem / §2 Goals → whole plan; local-only + zero-admin enforced in Global Constraints and Tasks 6/8.
- §3 Locked decisions 1-8 → hybrid startup (Tasks 4/5), local mode + license-server excluded (Task 8), Inno per-user (Task 6), build+verify here (Tasks 10/11), external data dir (Tasks 1/3/4/6), Scheduled Task as user (Task 5), uninstall keeps data (Task 6 `[Code]`), English docs (Task 9). Decision 8's Hinglish option remains a user call at execution — plan defaults to English per spec.
- §4 Architecture / layout → Tasks 3-8 produce exactly this tree.
- §5 First-run provisioning → Task 3 (initdb, scram, random pw, loopback, port, `.env`, ensureDatabase handoff).
- §6 Daily launch → Task 4 (relative paths, ensure PG, `DOTENV_CONFIG_PATH`, PATH node+ffprobe, watchdog, exit-2 fatal, browser open, hidden vbs).
- §7 Optional 24/7 → Task 5 (Scheduled Task as user, startup vs logon, password prompt, removal).
- §8 Build pipeline → Tasks 7-8 (stage Node, prune+verify PG with fallback, ffprobe, `--omit=dev`, strict exclusions, ISCC, size notes).
- §9 Repo changes → Task 2 (`.gitignore`, `.env.example`), Task 8/9 (`latest.json` stamping via `RELEASE_URL` instead of a hardcoded URL — a deliberate, safer refinement of the spec's "populate url", since no host exists yet), Task 9 (docs). `setup-postgres-service.cmd`/`run-poster.cmd` are **dev-only and excluded from the payload** (spec's "retire" path) — left in the repo untouched.
- §10 Updates → Task 6 fixed `AppId` + external data dir; Task 9 §5 update prose; `latest.json` stamped (Task 8).
- §11 Verification → Tasks 10-11 map 1:1 to the 10 verification items (build, isolated install, provisioning, boot, PWA, ffprobe, status, uninstall keep/delete, cleanup, regression).
- §12 Risks → mitigations embedded: prune verify+fallback (Task 8), isolated test port (Task 11), unsigned/SmartScreen (Task 9 INSTALL.md), 24/7 password (Task 5), large size (Task 8 pruning + README).
- §13 Deliverables → produced by Tasks 2-11.

**Placeholder scan:** No "TBD"/"add error handling"/"similar to Task N". Every created file has full content. Two intentional forward references are called out inline (provision→ensure-pg in Task 3; the `PGPASSWORD` note in Task 8's `:verify_pg`).

**Type/name consistency:** Env var names (`FBPOSTER_DATA_DIR`, `DOTENV_CONFIG_PATH`, `UPLOAD_DIR`, `BACKUP_DIR`, `LOG_DIR`, `PG_*`, `PORT`), launcher filenames (`provision.cmd`, `ensure-pg.cmd`, `Start-FBPoster.cmd`, `start-hidden.vbs`, `Enable-247-admin.cmd`, `Uninstall-247.cmd`, `Check-status.cmd`, `install-startup.cmd`), task name `FBPoster247`, data root `%LOCALAPPDATA%\FBPoster`, and staged path `installer/build/app` are used identically across Tasks 1-11. Test-port/port overrides (5434/8085/5499) are consistent.

**Deviation flagged for the executor:** the spec's illustrative filenames with spaces/parentheses ("Start FB Poster.cmd", "Enable 24-7 (admin).cmd") are implemented as space-free equivalents (`Start-FBPoster.cmd`, `Enable-247-admin.cmd`) for batch/Inno robustness; shortcut *labels* remain user-friendly ("FB Poster"). This is an implementation detail, not a design change.
```
