# Updating FB Poster (v1.0.0 and later)

The app updates itself from a zip you drop in a folder. No cloud, no credits, no
admin rights. Your data — the Postgres cluster, `uploads/`, `backups/`, `.env` — is
never touched by an update.

## Shipping an update (v1.1.0 and later)

```bash
node tools/pack-update.cjs --version 1.1.1 --notes "what the owner gets"
```

That builds `D:\FB-Poster-Updates\update.zip` and the matching `latest.json`. Use it
instead of typing a zip command, for three reasons that each cost a broken release once:

- **Do not edit `version.json` first.** The packer stamps the version into the archive.
  If the tree already says 1.1.1, the package claims the version that is installed, and
  `--require-newer` correctly refuses to "update" to the version you already have.
- `zip` is not installed on this machine, and GNU tar cannot write a zip either, so the
  archive is built with PowerShell's `Compress-Archive` and then **read back** to prove
  `server.cjs`, the stamped `version.json`, `start-hidden.vbs`, `stop-app.bat`,
  `public/`, `tools/`, `config/` and `storage/` all really went in.
- A root `*.cjs` glob sweeps in scratch (`live-upload-test.cjs`), and `tools/` contains
  `bin/` — 201 MB of local ffmpeg/ffprobe. Anything the updater would refuse to install
  (`.env`, `uploads/`, `latest.json`, `pgdata/`, …) is refused here, at the build
  machine, rather than minutes after an update has already stopped the app.

**Never include**: `pgdata/`, `uploads/`, `backups/`, `.env`, `node_modules/`,
`.freebuff/`, `logs/`, `server.log`, `latest.json`. The refusal is the safety net —
do not fight it by hand-packing.

## Updating: press the button

Since v1.1.0 the app notices the package itself. With `update.zip` + `latest.json` in
`D:\FB-Poster-Updates`, the banner at the top of the page appears within five minutes
and says **"Update to v…"**:

1. Press it. `POST /api/update/apply` validates the package and writes one file,
   `.update-request.json`. Nothing else happens yet, and nothing is stopped.
2. The launcher (`start-hidden.vbs`, the thing that keeps the app alive) sees the
   request on its next 5-second tick, claims it by renaming it, and runs
   `node tools/update.cjs --zip … --no-restart --require-newer --status .update-status.json`.
3. The updater dumps the database, unpacks, stops the app, swaps code and migrates.
4. The launcher starts the new version. The page reloads itself and says "Updated to
   v…". The banner is gone because `/api/version` now reports itself as current.

**The app never updates itself while you are not looking, and never downloads
anything.** `applyAvailable` is true only for a zip already on this disk; a newer
version the feed knows about is a link, as it always was. If the request file names a
package that is not there, or one that is not newer, the endpoint refuses (400) and no
file is written.

The launcher is deliberately the one doing the stopping: the process that answers
`/api/update/status` cannot also be the process that kills itself. Because the
supervisor owns the restart, `--no-restart` makes the updater never call `startApp` —
not even when it rolls back — so exactly one process brings node up and the
advisory-lock fight stays impossible.

## Updating by hand

```bash
stop-app.bat            # first, every time - see below
node tools/update.cjs
```

**Run `stop-app.bat` before `node tools/update.cjs`.** The watchdog relaunches node
five seconds after it exits, so an updater that stops the app on its own is racing the
supervisor: whichever node loses the per-database advisory lock exits code 3, and if
that is the supervisor's, it retries every five seconds for the rest of the session and
can leave the old code running while the updater reports success. The button path above
has no such race, because the supervisor is the one running the update.

Useful variants:

```bash
node tools/update.cjs --zip D:\FB-Poster-Updates\update.zip   # explicit package
node tools/update.cjs --dry-run                               # validate a zip, change nothing
node tools/update.cjs --env D:\path\to\.env                   # pick the .env explicitly
node tools/update.cjs --restart                               # reload on-disk code, no zip
node tools/update.cjs --no-restart --require-newer            # the caller starts the app
```

`--restart` is for when the working tree is already current (after a git pull or an
in-place edit) and the *running* process is stale. It backs up, gracefully stops the
app on its APP_ENV port, relaunches `node server.cjs` (logging preserved to
`server.log`), and verifies `/api/health`. Migrations run at boot, so it does not
re-run them separately. No files are swapped, so there is nothing to roll back.

On success it now logs the version the **running server** reports, not the one the
package claimed: those two differ when something else is holding the port and the new
code never actually booted.

## The desktop shortcut and one-click launcher

The `FB Poster` shortcuts (Desktop and Start Menu) run
`wscript.exe "D:\fb-poster-app-clean\start-hidden.vbs"` — a pointer into the working
tree, not a copy of anything. **An update never breaks them:**

- The updater only copies entries that are present in `update.zip`. It deletes
  nothing, so `start-hidden.vbs`, `stop-app.bat`, `tools/open-app.cjs` and
  `tools/create-desktop-app.cjs` stay exactly where the shortcuts expect them. There
  is no root `launcher/` folder to protect and `NEVER_COPY` needs no new entry: files
  the zip does not mention are simply left alone.
- Shipping a launcher fix: `start-hidden.vbs` is tracked (`.gitignore` carries an
  exception for it) and `tools/pack-update.cjs` puts it, `stop-app.bat` and the
  `tools/*.cjs` helpers into every package, so a launcher change reaches prod the same
  way any other file does.
- Two more things live in the launcher now, by design. `launcher.log` records what it
  did (PG attempts, restarts, update handoffs) and `update.log` records the updater's
  own output; both are separate files because two appenders on one path is how
  `pg-startup.log` went missing once. Before the first successful boot a failure raises
  a dialog with those paths in it; after that, restarts are logged silently, because a
  dialog every five seconds is not an error report.
- If an update fails after the app was stopped, the updater restores the files it
  overwrote from its snapshot — the launcher scripts included.
- The `.lnk` files live in `%USERPROFILE%\Desktop` and the Start Menu, outside the app
  folder. The updater never looks there.

If you move the app folder, re-run `node tools/create-desktop-app.cjs`: it rewrites
both shortcuts against the new path, and rebuilds `public/icon.ico` from
`public/icons/icon-192.png` if that file is missing. `--dry-run` prints the target,
arguments, icon and working directory of each link without writing anything.

### The app window

`tools/open-app.cjs` waits for `/api/health` and then opens the app in a chromeless
window. Two ways to get such a window:

1. **Edge or Chrome `--app=` — the default, nothing to install.** This is what the
   launcher uses: `msedge.exe --app=http://127.0.0.1:8081 --window-size=1200,800`
   gives no tabs and no address bar, with its own taskbar entry, so it behaves like a
   desktop app. Edge ships with Windows 10, so there is no download and no admin
   rights involved. If Edge is missing, the same flags are tried against Chrome, and
   failing both the URL is opened in the default browser.
2. **Nativefier (`npx nativefier <url> --platform windows`) — optional, not used
   here.** It produces a real standalone `.exe` with the app icon baked in, but it
   downloads Electron (~200 MB), needs network access, and the project is archived
   upstream. Only reach for it if you need an exe to copy onto a machine that has no
   Chromium-based browser at all.

## Dev + prod on one machine

- **Prod**: `npm start` → port 8081, database `fb_poster`. This is the copy that posts.
- **Dev**: `npm run dev` → port 8099, database `fb_poster_dev` (created on first boot).

They can run at the same time. Two guards keep them from interfering:

- Each instance holds a per-database advisory lock at boot (a second instance on the
  same database refuses to start, exit code 3).
- The scheduler takes a posting advisory lock around each upload, so even a dev
  instance mistakenly pointed at prod's database cannot double-post a reel.

Update prod with the updater (it stops/starts the prod port). Dev just restarts to
pick up new code — or run the updater against `APP_ENV=development` to update the
dev copy in place.

## Recovering from a bad update

- The pre-update dump is in `backups/` with the timestamp in the name. Restore into
  an empty database: `psql -f backups/fb_poster_<stamp>.sql <db>`.
- The queue JSON next to it lists every queued row at update time, readable by hand.
- Rollback of *code* is automatic (step 7 above). Rollback of *data* is manual by
  design — an update never writes to your data directories in the first place.
