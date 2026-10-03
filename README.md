# Easy FB Poster

Simple web app to publish Facebook Reels/posts. Runs on **localhost** — no cloud, no VPS, **no login**. Everything (queue, settings, Facebook profile) lives in **local PostgreSQL**.

## How it works

1. **Open the app** — no login, straight in.
2. **Connect Facebook** — paste a page token or user token (auto-converts). Multiple pages are saved — pick the posting page from the dropdown.
3. **Settings** — reels per day (default 3, max 4), minimum gap between posts (default 2h), random delay/jitter (default 10–60 min) and pattern times (e.g. 12:00 / 15:00 / 19:00). "Learn from posts" reads the times of already-posted videos and adopts them as the pattern.
4. **Load a folder** — give the app a local folder path (e.g. `D:\videos\batch-1`). It scans `.mp4` files directly (no upload), imports captions from `metadata.json` and skips duplicates by hash. Videos land as **drafts** with no posting time, so nothing goes out on its own. Give them times with **Spread All Queued** (each day the same pattern times with a random 10–60 min delay; never before a slot, never closer than the min gap) or send them one-by-one with **Post All Now**. Tick **Auto-schedule on folder load** in Settings to have imports timed automatically.
5. The local scheduler posts due videos every 30s while the PC is on (Windows toast on each post/fail). Per-row: Post Now, Retry, Delete, caption/time edit.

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