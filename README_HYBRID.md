# FB Poster — Hybrid (local desktop + hosted container)

One codebase, two ways to run it, picked by `APP_MODE`:

| | `APP_MODE=local` (default) | `APP_MODE=hosted` |
|---|---|---|
| Where it runs | Windows desktop (installer / `npm start`) | Any Docker host (HF Space, Koyeb, …) |
| Database | Portable PostgreSQL on `127.0.0.1:5433` | `DATABASE_URL` (Neon, free 0.5 GB, scales to zero) |
| Videos | A folder on this PC (`FolderSync`) | Cloudinary, an S3-compatible bucket (`FBPOSTER_STORAGE=s3`), or a persistent disk volume (`FBPOSTER_STORAGE=disk`) |
| Bind address | `127.0.0.1:8081` | `0.0.0.0:$PORT` |
| Auth | none needed (loopback only) | HTTP Basic via `PUBLIC_USER`/`PUBLIC_PASSWORD` |
| AI key | Settings screen (or `GROQ_API_KEY` env) | `GROQ_API_KEY` env → falls back to `settings.ai_api_key` |

Nothing in the desktop path changes: same install, same portable PG, same FolderSync.
The old `APP_MODE=server` selling mode has been removed; that value now behaves as local,
so an old install will keep working with its own Facebook tokens.

## Env vars (hosted)

Set these in the container/Space settings — never commit them:

| Var | Required | Notes |
|---|---|---|
| `APP_MODE=hosted` | yes | anything else stays desktop |
| `DATABASE_URL` | yes | `postgres://user:pass@host/db?sslmode=require` — Neon's pooled URL, percent-encode `@` in the password |
| `PORT` | yes | the platform's port (HF Space: 7860, Koyeb: 8080) |
| `PUBLIC_USER` | no | defaults to `admin` |
| `PUBLIC_PASSWORD` | yes | the app **refuses to start (exit 4)** on a public bind without it |
| `CLOUDINARY_URL` | one of | `cloudinary://api_key:api_secret@cloud_name` — free plan, no card |
| `S3_ENDPOINT` `S3_BUCKET` `S3_KEY` `S3_SECRET` `S3_PUBLIC_BASE` | one of | any S3-compatible bucket (Cloudflare R2, Backblaze B2, MinIO). `S3_PUBLIC_BASE` is the bucket's public url (`https://pub-….r2.dev`), because a row stores the video's url and a post can run days later |
| `FBPOSTER_STORAGE` | one of | `s3` or `disk`; `auto` picks Cloudinary, then the bucket. `disk` keeps videos on the VM and needs an absolute `UPLOAD_DIR` on a persistent volume |
| `STORAGE_QUOTA_GB` | no | cap on hosted storage, default **10** for `s3` (R2's free tier) and off elsewhere. An upload that would cross it is refused with HTTP 507 before a byte is stored; `0` disables the cap. The home page's Storage card shows the same number |
| `FBPOSTER_ALLOW_FOLDER` | no | `1` re-enables folder import on a self-hosted VM (e.g. an SFTP inbox) |
| `GROQ_API_KEY` | no | env fallback; a key saved in Settings wins over it |
| `DATABASE_SSL_NO_VERIFY` | no | `1` only if your provider's cert fails Node's verify. Default is **verify ON** |

`sslmode` semantics match `psql` (see `localdb.cjs sslOf`): `require` encrypts but does
not verify, `verify-ca`/`verify-full` verify, and a hosted run with no `sslmode` at all
verifies by default.

## Migrating your data to Neon (one time)

`tools/migrate-data.cjs` copies your local portable-PG data (port 5433) into the hosted
database. It supports a `DATABASE_URL` target with TLS:

1. Put the Neon connection string in a file, e.g. `neon.env` (keep it out of git):
   ```
   DATABASE_URL=postgres://user:pass@ep-xxx-pooler.region.aws.neon.tech/fbposter?sslmode=require
   ```
2. Dry run first — it prints the plan and copies nothing:
   ```
   node tools/migrate-data.cjs --target-env neon.env
   ```
3. Apply:
   ```
   node tools/migrate-data.cjs --target-env neon.env --apply
   ```

Notes:
- Source defaults to `127.0.0.1:5433` (read from the repo `.env` if present). Use
  `--source-env other.env` to point it elsewhere.
- Local file paths do not carry over meaningfully to hosted — rows still point at
  `D:\...` paths and will show as *file missing* until each video is re-uploaded
  through the browser, which puts it in Cloudinary. Accounts, pages, settings,
  captions and posted history do carry over.
- The tool backs up the target before writing; with `--force` it merges into a
  non-empty target, `--replace` overwrites on conflict.
- Passwords and `DATABASE_URL` are scrubbed from any error output.

## How hosted posting works (Option B, range-streaming)

Facebook's reels upload is a resumable byte pump: reserve the size, POST 8 MB chunks
with an `Offset` header, retry from where Facebook says it stopped. Nothing in that
protocol cares where the bytes come from, so:

- `mediaSource.cjs` exposes `{ size, open, read(offset, len), close }`. Local rows open
  the file (`fs.readSync`, byte-for-byte unchanged); hosted rows read HTTP **Range**
  windows (`bytes=offset-offset+len-1`) off Cloudinary's CDN, validating the `206`
  status and `Content-Range` at every window so a truncated or replaced asset fails
  loudly instead of publishing corruption.
- The queue's `file_size` column (schema v12) records the byte size at upload time and
  is what the `start` phase reserves.
- Assets are deleted from Cloudinary when their queue row is deleted
  (`queueCleanup.cjs`), so the free 25 GB does not fill up silently.

## Constraints worth knowing

- **One instance.** `localdb.cjs` takes a Postgres advisory lock at startup and the
  scheduler keeps a global single-flight lock while uploading. Scale the hosted app to
  exactly **1 replica**; a second instance starts and then exits on the lock.
- **ffmpeg is in the image** (apt), used for caption frame extraction. On Windows the
  installer pins its own pair — that part is desktop-only.
- Neon free tier: 0.5 GB is enough for the app's 12 tables (videos never live there).
  Cloudinary free tier: 25 GB, no card. Object storage on Neon stays OFF.
