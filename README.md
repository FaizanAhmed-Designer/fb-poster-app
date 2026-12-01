# Easy FB Poster

Simple web app to publish Facebook Reels/posts. Runs on **localhost** — no cloud, no VPS, **no login**. Everything (queue, settings, Facebook profile) lives in **local PostgreSQL**.

## How it works

1. **Open the app** — no login, straight in.
2. **Connect Facebook** — paste a page token or user token (auto-converts). Multiple pages are saved — pick the posting page from the dropdown.
3. **Settings** — reels per day (default 3, max 4), minimum gap between posts (default 2h), random delay/jitter (default 10–60 min) and pattern times (e.g. 12:00 / 15:00 / 19:00). "Learn from posts" reads the times of already-posted videos and adopts them as the pattern.
4. **Load a folder** — give the app a local folder path (e.g. `D:\videos\batch-1`). It scans `.mp4` files directly (no upload), imports captions from `metadata.json` and skips duplicates by hash. Each page keeps a **rolling window** of at most `Videos in the queue at a time` (default 25) queued videos; the rest of the folder stays put and is admitted automatically as posts clear slots, so a 500-video folder never becomes a 500-row queue.
5. **Start auto-pilot** (the "Start here" card) — one action that saves your times, asks Facebook whether the page token can still post, then puts every queued video on those times. If the token is invalid, missing the `pages_manage_posts` scope, or expired, auto-pilot is refused with the fix named and the setting stays off. Timing detail: each day uses the pattern times with a random 10–60 min delay, never before a slot and never closer than the min gap.
6. The local scheduler posts due videos every 30s while the PC is on (Windows toast on each post/fail). Missed times (PC off overnight) are caught up oldest-first within the daily and hourly limits. A video that fails for a transient reason moves to the **end of that page's schedule** and retries up to 3 times; a video whose file is gone, is unreadable, or whose page/credits are broken is **parked** with a plain-language reason and never retried — press Retry to give it a fresh budget. Per-row: Post Now, Retry, Delete, caption/time edit.

## One Click Run

**Double-click the `FB Poster` icon on the Desktop** (or in the Start Menu). No
terminal, no `npm` command. It starts PostgreSQL if the cluster is down, starts
the server, opens the app in its own chromeless window, and then watches it — if
the server ever exits it is back within 5 seconds.

- Shortcuts: `node tools/create-desktop-app.cjs` (add `--dry-run` to preview what it would write).
- Stop: `stop-app.bat`. Add `--with-db` to stop PostgreSQL too — that is opt-in because the cluster is shared with dev.
- Start at Windows login: `install-autostart.cmd` (off by default) / `uninstall-autostart.cmd`.
- Update: the app tells you. Put `update.zip` + `latest.json` in `D:\FB-Poster-Updates` and a
  banner appears at the top of the page with **Update to v…** — one press, and the launcher
  restarts onto the new version. See [UPDATE.md](UPDATE.md).
- Prefer a source checkout? See [Local Run](#local-run).

## Local Run

> **Just want to install and use it?** See [INSTALL.md](INSTALL.md) for the
> one-click `setup.exe`. The steps below are for running from source.

```bash
npm install
npm start            # http://localhost:8081 (override with PORT env)
```

## Tests

```bash
npm test
```

Runs the unit tests (scheduling, validation, rate-limit detection) with Node's built-in test runner.

## Env Reference

| Var | From | Required |
|---|---|---|
| `PORT` | – | no (default 8081) |
| `PG_HOST` / `PG_PORT` / `PG_USER` / `PG_PASSWORD` / `PG_DATABASE` | local PostgreSQL (defaults: 127.0.0.1:5433, outreachpro/outreachpro, db `fb_poster`) | no (defaults) |

## Notes

- Video files stay in your folders — the app only stores the path. Deleting a queued row removes the DB row, not the file.
- Facebook app must be in **Live mode** (public Privacy Policy URL, e.g. the Netlify static site) for real video posting; dev tokens fail with decryption/permission errors.
- Token expiry is estimated at 60 days from connect (shown in the UI with a warning below 7 days).