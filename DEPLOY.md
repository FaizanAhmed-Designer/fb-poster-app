# DEPLOY — running FB Poster hosted

The reader of this file has already read [README_HYBRID.md](README_HYBRID.md) for the
architecture. This is the operational checklist.

> Running 24/7 on your own VM? Use **[ORACLE.md](ORACLE.md)** instead: one Docker Compose
> stack (app + PostgreSQL + Caddy) with automatic TLS, persistent video storage, backups
> and a watchdog. The managed-platform steps below remain valid for HuggingFace/Kooyeb.
>
> On **Render**? Use **[DEPLOY-RENDER.md](DEPLOY-RENDER.md)** instead: one free web
> service, Neon for the database and a Cloudflare R2 bucket for the videos, with the exact
> env list and first-deploy checks. `render.yaml` deploys it as a blueprint.

> Build verification on this dev machine could not run `docker build` (no Docker
> here). The image layout it documents is asserted by `test/hosted.test.cjs` (COPY
> list, USER node, no `COPY .`), and the exit-4 guard is asserted directly on the
> source. Run the two commands in step 4 on your first deploy to confirm live.

## 1. Prerequisites

- A Neon project (free 0.5 GB, scales to zero, 2 CU max, object storage OFF) → copy the
  **pooled** connection string, it must end in `?sslmode=require`.
- A Cloudinary account (free 25 GB, no card) → copy `CLOUDINARY_URL` from the dashboard.
- A strong password for the app's Basic auth.

## 2. One-time data migration

```
node tools/migrate-data.cjs --target-env neon.env   # dry run
node tools/migrate-data.cjs --target-env neon.env --apply
```

`neon.env` contains one line: `DATABASE_URL=postgres://…?sslmode=require`. See
[README_HYBRID.md](README_HYBRID.md) for flags and caveats.

## 3. HuggingFace Space (Docker SDK) steps

1. Create a Space → **Docker** SDK → blank template.
2. Push this repo to the Space's git remote:
   ```
   git remote add space https://huggingface.co/spaces/<user>/<space>
   git push space main
   ```
   (Authenticate with a token that has *write* scope. The Space builds the
   Dockerfile at the repo root.)
3. Space → **Settings → Variables and secrets** — add every hosted var as a
   *secret*:
   ```
   APP_MODE=hosted
   DATABASE_URL=postgres://…?sslmode=require
   PORT=7860
   PUBLIC_USER=admin
   PUBLIC_PASSWORD=<strong>
   CLOUDINARY_URL=cloudinary://…@…
   # optional:
   GROQ_API_KEY=gsk_…
   ```
   `PORT` must match what HF exposes (7860).
4. The Space builds (~2 min) and runs `node server.cjs` as the unprivileged `node`
   user with the healthcheck hitting `/health`.

## 4. Post-deploy checks (do these every deploy)

```
curl -s https://<space-url>/health          # -> {"ok":true...}, no auth
curl -s https://<space-url>/ready           # -> DB-backed probe
curl -s -o /dev/null -w '%{http_code}\n' https://<space-url>/api/queue
# -> 401. A 200 here means PUBLIC_PASSWORD never reached the container:
#    treat as an incident, rotate FB tokens, then fix the env.
```

And the exit-4 guard, verifiable anywhere Docker runs:

```
docker run --rm -e APP_MODE=hosted -e DATABASE_URL=postgres://x -e PORT=8080 fbposter
# prints the refusal and exits 4 before binding a socket
docker run --rm -e APP_MODE=hosted -e DATABASE_URL=postgres://x -e PORT=8080 \
  -e PUBLIC_PASSWORD=pw fbposter   # starts, binds 0.0.0.0:8080
```

## 5. Operating notes

- **Scale = 1 replica, always.** The Postgres advisory lock plus the scheduler's
  single-flight lock assume one process; a second replica exits on the lock.
- Migrations run on first boot (schema v12 today). They are append-only; never edit
  an applied migration.
- `sslmode=require` on Neon is encrypted but unverified; that is the same posture as
  `psql`. Flip to `?sslmode=verify-full` for certificate verification, or set
  `DATABASE_SSL_NO_VERIFY=1` only as a last resort.
- Logs go to stdout; HF's container log viewer is the log. Nothing sensitive is
  printed (tokens and URLs are scrubbed).
- Local mode is untouched throughout: `APP_MODE=local npm start` → `127.0.0.1:8081`,
  portable PG on 5433, FolderSync, keep-awake.
