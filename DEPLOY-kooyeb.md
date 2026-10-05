# Running FB Poster on Koyeb (or any Docker host)

The desktop app and this deployment are not the same product. The installer keeps a
private PostgreSQL beside the app on the owner's PC, watches a folder of videos on that
PC, and binds `127.0.0.1` so nothing outside the machine can reach it. A container has no
folder on your laptop, no local cluster, and is reachable from the internet. This file is
what changes, what you set, and what does not work in this mode.

**Spelling note:** the platform is **Koyeb** (koyeb.com). The app's own docs call the mode
"hosted"; nothing in the code is specific to that vendor — any Docker host works with the
same variables.

---

## Two limits to read before you deploy

**1. The local folder import does not work.** "Pick a folder of videos on my PC" points at
a path on your machine. A container in a data centre cannot see it, and its own disk is
ephemeral — files written to `/data` disappear on the next redeploy or restart. So in this
mode videos have to arrive from somewhere the container can reach. That is exactly the gap
the Telegram media source closes: the videos sit on Telegram, the app pulls them and posts
them, and nothing needs a local folder. Until that feature is built, use the desktop app
for folder-based batches.

**2. The app has no login screen.** On a desktop that is fine because only your machine can
reach the port. Hosted, `/api/queue`, "Post Now", delete, and every settings route would be
callable by whoever finds the URL — they could post to your Facebook pages as you. So the
app refuses to start on a public bind without `PUBLIC_PASSWORD`, and once it starts it
demands HTTP Basic auth on everything except four paths:

| Path | Why it stays open |
|---|---|
| `/health` | The platform's probe. A check that must authenticate fails every deploy for the wrong reason. |
| `/ready` | The database-backed probe; the in-app system report reads it. |
| `/privacy` | Facebook's app review fetches it anonymously. |
| `/terms` | Same. |

`PUBLIC_PASSWORD` empty + `HOST=0.0.0.0` = the process exits with code **4** before it
binds a socket, and prints why. That is deliberate: fail closed, not "up and open".

---

## What you need alongside the app

A hosted PostgreSQL. The image contains no database server — `Dockerfile` installs
`postgresql-client` (for `pg_dump` backups) and `ffmpeg` (for caption frame extraction),
nothing else. Get a Postgres from Koyeb's own database or from Neon/Supabase/Railway, and
copy its connection string.

The Facebook pages, the page tokens, and the Groq API key are entered in the app after it
starts; they live in the database, not in the image.

---

## Build and push the image

```bash
docker build -t fb-poster-hosted .
```

`Dockerfile` copies `*.cjs`, `public/`, and the two legal pages. `.dockerignore` excludes
`.env`, `uploads/`, `backups/`, `logs/`, `frames/`, `tools/`, `installer/`,
`license-server/`, `test*/` and `.git/` — the credentials file and the owner's local state
never enter a published image, and neither does the licence-server operator backend, which
has no business running in a public container.

Two options on Koyeb, from their *Build and deploy* docs:

- **Connect the GitHub repository.** Koyeb finds the `Dockerfile` in the repository (the
  path is configurable) and rebuilds when you push to the production branch. This is the
  path that keeps deploys reproducible.
- **Push to a registry.** Build locally, push `fb-poster-hosted` to Docker Hub or GHCR, and
  point the service at the tag. Use this if the repository stays private in a way Koyeb's
  app install cannot reach.

Koyeb builds on their own infrastructure, so a laptop without Docker also works with option
one.

---

## Service settings

| Setting | Value | Notes |
|---|---|---|
| Port | `8081` | The image sets `PORT=8081` and `HOST=0.0.0.0`. Koyeb routes its public domain to the port the service listens on — confirm the port you declare matches `8081`. |
| Health check | HTTP, path `/health` | Use the platform's HTTP probe on `/health` if it offers one. The `HEALTHCHECK` line in the Dockerfile is a Docker-level instruction and is not what a platform's liveness probe necessarily reads. |
| Instances | 1 | Two instances against one database are refused by design (`acquireInstanceLock` takes a `pg_try_advisory_lock`). Do not scale this app out; scale the posting hours instead. |

### Environment variables

Plain values:

```
NODE_ENV=production
HOST=0.0.0.0
PORT=8081
PUBLIC_USER=admin
FBPOSTER_DATA_DIR=/data
APP_MODE=local
UPDATE_REPO_SLUG=innerlightroom-collab/fb-poster-app
```

Secrets — Koyeb's docs describe these as stored secrets substituted into env vars,
`DB_PASSWORD={{ secret.POSTGRESQL_PASS }}`. The names you store are yours; the mapping is
what matters:

```
DATABASE_URL={{ secret.FBPOSTER_DATABASE_URL }}
PUBLIC_PASSWORD={{ secret.FBPOSTER_PUBLIC_PASSWORD }}
```

`DATABASE_URL` is parsed by `localdb.cjs` (`parseDatabaseUrl`): host, port, user, password,
database, percent-encoded characters decoded, so a password containing `@` or `/` is fine.
An explicit `PG_HOST`/`PG_PASSWORD`/… still wins over the URL, because the desktop installer
writes `PG_*` and a stray URL must never silently repoint an install at someone else's
database.

`UPDATE_FEED_URL` / `UPDATE_REPO_SLUG`: optional, and only meaningful for the desktop app's
banner. In a container the app cannot self-update — the "update available" note is a link
for you, not a download button.

---

## Verify a deploy

```bash
curl -s https://<your-app>.koyeb.app/health                 # -> {"ok":true,...}
curl -s -o /dev/null -w '%{http_code}\n' https://<...>/api/queue            # -> 401
curl -s -u admin:<password> https://<...>/api/queue | head -c 200           # -> the queue
curl -s https://<...>/terms | head -c 120                                   # -> the legal page
```

If `/api/queue` returns 200 without `-u`, the app is open to the internet — treat that as an
incident: rotate the Facebook tokens, then find out whether `PUBLIC_PASSWORD` reached the
container.

Then open `https://<your-app>.koyeb.app/` in a browser, enter the Basic auth credentials,
and connect the Facebook pages. Migration to schema v11 runs on first boot against the
hosted database; watch the deploy logs for `[FB-POSTER] DB init OK`.

---

## What could not be verified from this machine

Being exact, because a wrong field name costs an hour at 2am:

- **No deploy was performed.** There is no Koyeb account, no `docker` daemon, and no
  network-installed image on this machine. The `Dockerfile` is written from the repo's
  real file list but was never built or run here.
- **Koyeb's dashboard field labels** (where the port, the probe path, and the secret
  substitution live in the current UI) are taken from their docs pages, which describe
  `--env`, `{{ secret.NAME }}`, and a configurable Dockerfile path. Screenshots and exact
  widget names in the web console were not readable from here.
- **Whether the free plan allows an external database and outbound connections to
  `graph.facebook.com`.** Facebook's Graph API must be reachable from the container; some
  hosts restrict egress on free tiers. Test it from the UI's Verify button
  (`POST /api/pages/<pageId>/verify-token`) before trusting a schedule.
- **Ephemeral disk.** The docs do not offer a persistent volume for this service type, so
  assume `/data` is lost on redeploy. Uploads, extracted frames, backups, and the hash cache
  are all scratch here. The queue itself lives in Postgres, so scheduled posts survive —
  the videos do not, which is another reason the folder-import flow is unusable hosted.
- **Timezone.** Scheduled times use the OS timezone of the container (`Asia/Karachi` on your
  machine, `UTC` in the image unless the platform injects `TZ`). Re-check Step 1 of the
  guided setup after deploying, or set `TZ` if the base image honours it.
