# Turnkey Local-Mode Installer — Design

- **Date:** 2026-10-03
- **Status:** Approved design, pending spec review
- **Owner:** Faizan ahmed
- **Scope:** Make *Easy FB Poster* installable by a non-technical user on a clean
  Windows PC with **zero prerequisites** — no separate Node.js, no separate
  PostgreSQL, no manual DB setup. Delivered as a single Inno Setup `setup.exe`.

## 1. Problem

The app runs today only because it sits on the developer's machine, which
happens to have: Node on `PATH`, a hand-placed portable PostgreSQL 16.4 cluster
at `D:\01-Coding-Projects\outreachpro-data\...` with a pre-created `outreachpro`
role and both databases, `ffprobe.exe` in `tools\bin`, and `start-hidden.vbs`
present. A first-run/onboarding audit found the cold-start path breaks for
anyone else:

| # | Blocker | Evidence |
|---|---------|----------|
| 1 | Node.js not bundled | `start-local.cmd:44` runs bare `node`; `run-poster.cmd:6-7` and `start-hidden.vbs:7` hardcode `C:\Program Files\nodejs\node.exe` (this machine's Node is actually at `AppData\Local\Programs\nodejs`). No `node.exe` in repo. |
| 2 | Postgres not provisioned | `localdb.cjs:52-87` `ensureDatabase()` creates the *database* + migrations but only **connects to an existing server**; nothing runs `initdb` or creates the `outreachpro` role. No server → `server.cjs:1548-1574` prints a cause and `exit 2`; `start-local.cmd:20-36` dead-ends "start your PostgreSQL service manually". |
| 3 | Hardcoded dev paths | `setup-postgres-service.cmd:26-27` pins `PGHOME=D:\01-Coding-Projects\...`; `.env.example:14` says `D:/dev/tools/postgresql`. Both machine-specific and mutually inconsistent. |
| 4 | `.gitignore` drops shipped files | `*.vbs` ignored (`.gitignore:5`) so `start-hidden.vbs` — the autostart target of `install-autostart.cmd:10` — is absent from any git/zip bundle; `tools/bin/` ignored (`.gitignore:12`) so `ffprobe.exe` is absent. |
| 5 | Operator backend would leak | `license-server/` (licensing + Stripe) is tracked and not ignored; it must not ship to local-mode users. |
| 6 | Docs conflict / assume dev context | `README.md` "Local Run" = `npm install && npm start` (developer path that also skips the ffprobe PATH); `RUN-LOCALHOST.md` = double-click `start-local.cmd` and asserts both DBs already exist. Partly Hinglish. |

What is already solid and will be preserved: DB auto-create + idempotent
migrations (`localdb.cjs`), loopback-only binding (`server.cjs:1527`), `exit 2`
fail-fast on config errors, watchdog restart, and `check-247.cmd`.

## 2. Goals / Non-goals

**Goals**
- One double-clickable `setup.exe`; no admin for the base install; no
  prerequisites.
- App runs fully on **bundled** Node + Postgres + ffprobe.
- First run provisions a private Postgres cluster and role automatically.
- User data (database, settings, uploads, backups) survives app updates and is
  not deleted by default on uninstall.
- Optional one-UAC "always-on (24/7)" step for power users.
- Reproducible build from the repo via `installer\build-installer.cmd`.

**Non-goals (out of scope for this spec)**
- Server/selling mode and any `license-server` deployment (users run **local
  mode** only).
- Code signing of the installer (noted as a follow-up; unsigned SmartScreen
  warning is expected).
- Cross-platform (Windows x64 only).
- Changing app feature code; behavior parity with the current local mode.

## 3. Locked decisions

1. **Startup model:** Hybrid — zero-admin default (Postgres as a user process)
   plus an optional one-UAC 24/7 step.
2. **App mode:** Local (free, self-posting). `license-server/` excluded.
3. **Package format:** Inno Setup installer, **per-user**
   (`PrivilegesRequired=lowest`).
4. **Build:** Assemble and compile the real installer in this workspace, then
   install-test it.
5. **Data location:** `%LOCALAPPDATA%\FBPoster\` — **external to the install
   dir** so updates/uninstall never touch it.
6. **24/7 mechanism:** Windows **Scheduled Task running as the user** (not a
   LocalSystem service), so it can reach the per-user data dir. See §7.
7. **Uninstall:** keeps user data by default; offers an explicit "also delete my
   data" choice.
8. **Docs language:** end-user guide in plain **English**. *(Open: a Hinglish
   variant can be added if the audience prefers it — confirm at spec review.)*

## 4. Architecture

### 4.1 Install layout (per-user, no admin)

Program files → `%LOCALAPPDATA%\Programs\FBPoster\` (Inno `{autopf}` under a
`lowest`-privilege per-user install):

```
FBPoster\
  server.cjs, *.cjs            app code (loopback server, scheduler, monitor)
  public\                      UI + PWA (index.html, app.js, sw.js, manifest, icons)
  node_modules\                pruned PRODUCTION deps only (express, pg, multer, dotenv)
  runtime\
    node\node.exe              bundled Node (LTS)
    pgsql\                     bundled PostgreSQL 16.4 (pruned; see §8)
    ffprobe\ffprobe.exe        bundled ffprobe
  launcher\
    Start FB Poster.cmd        daily zero-admin launcher
    start-hidden.vbs           hidden watchdog for the Startup folder
    provision.cmd              first-run cluster provisioning (idempotent)
    Enable 24-7 (admin).cmd    optional always-on scheduled task
    Uninstall 24-7.cmd         removes the scheduled task
  latest.json                  in-app update metadata (url must be populated)
```

### 4.2 User data (external, preserved across updates)

`%LOCALAPPDATA%\FBPoster\`:

```
FBPoster\
  .env                         generated at provision time (PG creds, ports)
  data\pgdata\                 the Postgres cluster (created by initdb)
  data\run\                    postmaster.pid, sockets/log
  backups\                     pg_dump output (auto + pre-update)
  logs\                        server.log
  uploads\                     app-managed files
```

Rationale: an Inno upgrade replaces program files under
`...\Programs\FBPoster\` but must never write to `...\FBPoster\`. Keeping them
as sibling roots under `%LOCALAPPDATA%` guarantees the queue/settings survive
reinstall and update.

### 4.3 Control flow

```
setup.exe (per-user, no admin)
  -> lays down program files + runtime
  -> [Run] launcher\provision.cmd  (as current user, post-install)
        initdb (once) -> start pg_ctl (if down) -> write .env
  -> [Icons] desktop + Start Menu shortcuts -> Start FB Poster.cmd
  -> optionally launch the app

Start FB Poster.cmd (daily)
  -> ensure bundled PG up (pg_ctl status; start if down)
  -> set APP_MODE/PORT/PG_* from .env; PATH += runtime\node, runtime\ffprobe
  -> runtime\node\node.exe server.cjs   (watchdog; honor exit 2 as fatal)
  -> open http://127.0.0.1:8081
```

## 5. First-run provisioning (`provision.cmd`)

Runs at end of install and is re-run (guarded) by the launcher if the cluster is
missing. Must be **idempotent**.

1. Resolve paths relative to the install dir; data root =
   `%LOCALAPPDATA%\FBPoster`.
2. **If `data\pgdata` does not exist:**
   - Generate a random superuser password (no fixed weak credential ships).
   - `runtime\pgsql\bin\initdb.exe -D "<data>\pgdata" -U outreachpro
     --auth-host=scram-sha-256 --auth-local=scram-sha-256 --pwfile=<tmp>
     -E UTF8 --locale=C`
   - Append to `postgresql.conf`: `port=5433`, `listen_addresses='127.0.0.1'`.
   - Delete `<tmp>` immediately.
3. **If PG is not listening on 127.0.0.1:5433:** `pg_ctl -D "<data>\pgdata"
   -l "<data>\logs\pg.log" -w start`.
4. **Write `%LOCALAPPDATA%\FBPoster\.env`** (only if absent): `APP_MODE=local`,
   `PORT=8081`, `PG_HOST=127.0.0.1`, `PG_PORT=5433`, `PG_USER=outreachpro`,
   `PG_PASSWORD=<generated>`, `PG_DATABASE=fb_poster`,
   `PG_DUMP`/`PG_PSQL` → bundled `runtime\pgsql\bin\...`.
5. The app's existing `ensureDatabase()` then creates `fb_poster` and runs all
   migrations (`localdb.cjs`) — unchanged.

Notes: `listen_addresses='127.0.0.1'` + scram auth keeps the cluster
local-only. `gen_random_uuid()` used by migrations is core in PG 13+, so no
extensions are required. The cluster is `initdb`'d directly at its final
per-user path (never relocated), avoiding baked-in absolute paths.

## 6. Daily launch (`Start FB Poster.cmd`, `start-hidden.vbs`)

- All paths relative to `%~dp0` / the install dir — **no** `C:\Program Files`
  or `D:\...` references.
- Ensure bundled PG is up before starting Node (prevents the `exit 2`
  ECONNREFUSED path).
- Load `.env` from the data root; export `PG_*`, `APP_MODE=local`, `PORT=8081`.
- Prepend `runtime\node` and `runtime\ffprobe` to `PATH` (so ffprobe-based Reel
  duration/resolution checks run).
- Run `runtime\node\node.exe server.cjs`. Watchdog restart on non-2 exit;
  on `exit 2`, show the app's startup-failed message and stop (no loop).
- `start-hidden.vbs` = same, window hidden, for the Startup-folder shortcut
  (`install-autostart.cmd` retargeted to the bundled launcher).
- After start, open the default browser to `http://127.0.0.1:8081`.

## 7. Optional 24/7 (`Enable 24-7 (admin).cmd`)

- Requires one UAC elevation (self-elevating; refuses cleanly if denied).
- Registers a **Scheduled Task** `FBPoster247` that runs
  `Start FB Poster.cmd` **as the installing user**, trigger = *at startup*,
  "run whether user is logged on or not", highest privileges.
- Tradeoff (explicit): "run whether logged on or not" requires Task Scheduler
  to store the user's password (standard Windows behavior, protected by the
  OS). The script prompts for it once. A no-credential alternative — trigger
  *at logon* — is offered but only runs after the user logs in.
- Why a Scheduled Task and not a LocalSystem service: the cluster lives in the
  user's `%LOCALAPPDATA%`; a LocalSystem service cannot cleanly reach a
  per-user profile path. Choosing a service would force the data dir to
  machine-wide `%PROGRAMDATA%`, splitting where data lives. The task keeps one
  data location. `Uninstall 24-7.cmd` removes the task.

## 8. Build pipeline (`installer\build-installer.cmd`)

Produces `dist\FBPoster-Setup-<version>.exe` from repo source + fetched
binaries. **Binaries are staged, not committed.**

1. **Stage runtimes** into `installer\build\`:
   - Node: download the official Windows x64 LTS zip from nodejs.org, extract
     `node.exe` (pin the exact version in the script for reproducibility).
   - PostgreSQL: copy from a configurable `PGHOME` (default
     `D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql`). **Prune** to a
     minimal runtime (see below), then *verify the pruned tree still `initdb`s
     and starts* before packaging.
   - ffprobe: copy `tools\bin\ffprobe.exe`.
2. **Deps:** `npm install --omit=dev` into the staged app (or copy + `npm prune
   --omit=dev`) so only express/pg/multer/dotenv ship.
3. **App files:** copy `*.cjs`, `public\`, launchers, `latest.json`
   (with `url` populated — see §9). Exclude `license-server\`, `test\`,
   `_archive\`, `.env`, `backups\`, `uploads\`, `logs\`, `server.log`,
   `node_modules` (dev), `tools\` (except the ffprobe already staged).
4. **Compile:** run Inno Setup `ISCC.exe` on `installer\FBPoster.iss`
   (LZMA2/solid compression). Inno Setup is fetched by the build script
   (portable/per-user; no admin) if not already present.

**Postgres pruning (size control).** The as-is `pgsql` tree is **960 MB**
(locales, docs, unused contrib extensions, symbols). Prune to what
`initdb`/`postgres`/`pg_ctl`/`pg_dump`/`psql` actually load: required `bin\*.exe`
+ their DLL deps, `lib\` essentials, and the `share\` files initdb needs
(`postgresql.bki`, `system_views.sql`, `information_schema.sql`,
`sql_features.txt`, `pg_hba.conf.sample`, time-zone data). Target ≈ 250-350 MB.
**Fallback:** if pruning cannot be verified to run reliably, ship the full
`pgsql` (accept the larger installer). Pruning is validated by the §11 test, not
assumed.

**Estimated payload:** PG ~250-960 MB + ffprobe 168 MB + Node ~80 MB + deps
~15 MB ⇒ staged ~0.5-1.2 GB; compressed installer ≈ **250-500 MB** depending on
pruning. This is large; §12 lists mitigations.

## 9. Repo changes

- **Add** `installer\`: `FBPoster.iss`, `build-installer.cmd`, `provision.cmd`,
  `Start FB Poster.cmd`, `start-hidden.vbs`, `Enable 24-7 (admin).cmd`,
  `Uninstall 24-7.cmd`, `README-build.md`.
- **`.gitignore`:** stop ignoring the shipped launcher VBS (replace blanket
  `*.vbs` with an allowlist, or ignore only scratch VBS). Keep ignoring the
  large staged binaries and build output — per §8 everything is staged under
  `installer\build\` and emitted to `installer\dist\`, so add those two paths.
  `tools/bin/` stays ignored (ffprobe is staged by the build, not committed).
- **Remove hardcoded dev paths** from `setup-postgres-service.cmd` (retire or
  rewrite it to the bundled path), `start-hidden.vbs`, `.env.example`.
- **`latest.json`:** populate `url` with the installer download location so the
  in-app update banner ("How to update") actually leads somewhere. Today
  `url:""`.
- **Docs:** replace the two conflicting run guides with one end-user
  `INSTALL.md` (download → run `setup.exe` → it opens the app) and keep a
  short developer section (`npm install && npm start`) clearly separated. Note
  the update flow = "run the new `setup.exe`; your data is kept."
- `license-server\` remains in the repo for the operator but is **excluded from
  the installer**.

## 10. Updates

- New release = user downloads and runs the new `setup.exe`. Inno matches the
  fixed `AppId`, upgrades program files in place, and leaves
  `%LOCALAPPDATA%\FBPoster\` (data) untouched.
- The in-app update banner (driven by `latest.json`) points users to the new
  installer; the manual `update-app.bat` file-copy flow is superseded for
  installed users (kept only for dev/zip users). Its DB-backup step concept is
  preserved: the installer can run a `pg_dump` to `backups\` before upgrading
  (stretch; not required for v1).

## 11. Verification (performed in this workspace)

1. **Build:** run `build-installer.cmd`; assert `dist\FBPoster-Setup-*.exe`
   exists and record its size.
2. **Isolated install-test:** silently install into a throwaway location and
   point it at a **test port (e.g. 5434) and a fresh temp data dir**, because
   this machine already runs the dev cluster on 5433 — the test must not
   collide with or touch `D:\01-Coding-Projects\...\pgdata` or the real
   `fb_poster` DB.
3. **Assert first-run provisioning:** `data\pgdata` created; role `outreachpro`
   exists; PG accepts connections on the test port; `fb_poster` created;
   migrations at latest version.
4. **Assert app boot:** `node server.cjs` reaches "listening on ..." (exit 0,
   not 2); scheduler/monitor start.
5. **Assert UI + PWA in the live browser** (via the working `browser-use` MCP):
   page loads with no errors; service worker activates and controls; manifest
   served as `application/manifest+json`; a Range request returns `206`.
6. **Assert ffprobe path:** a queued-video validation uses the bundled ffprobe
   (PATH set by the launcher).
7. **Assert `check-247.cmd`** reports PASS for the bundled setup.
8. **Uninstall test:** uninstall, confirm program files removed and
   `%LOCALAPPDATA%\FBPoster\` data **kept** by default; confirm the
   "delete data" choice removes it.
9. **Cleanup:** stop/remove the throwaway cluster, temp data dir, and test
   install so no residue remains on this machine.
10. **Regression:** `npm test` (116 tests) still green.

## 12. Risks & mitigations

| Risk | Mitigation |
|------|------------|
| Installer is large (250-500 MB) | Prune Postgres (§8); LZMA2/solid; consider dropping ffprobe to an optional download if size is critical (follow-up). |
| Pruned Postgres misses a runtime file | Verify initdb+start on the pruned tree before packaging; fallback to full `pgsql`. |
| Test install collides with dev PG on 5433 | Test on port 5434 + temp data dir (§11); never touch dev cluster. |
| Unsigned installer → SmartScreen warning | Document "More info → Run anyway"; code signing is a follow-up. |
| 24/7 task needs stored password | Explicit prompt + documented no-credential at-logon alternative (§7). |
| ffprobe redistribution (GPL, 168 MB) | Confirm license/ redistribution rights; option to swap a smaller LGPL build. |
| Per-user install path length / AV flags on bundled binaries | Keep paths short; document AV allow-list if needed. |

## 13. Deliverables

- `installer\` source (iss + scripts + build script + build README).
- `.gitignore`, launcher, `.env.example`, `latest.json`, docs changes (§9).
- A verified `dist\FBPoster-Setup-<version>.exe` and the §11 test results.
