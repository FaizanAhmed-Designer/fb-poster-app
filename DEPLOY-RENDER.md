# DEPLOY — Render (free web service) + Cloudflare R2

The Dockerfile in this repo is the deployment; Render only adds a port, TLS and a domain.
Architecture and env-var meanings are in [README_HYBRID.md](README_HYBRID.md); this file is
the checklist for this particular host.

## What the free plans decide

| Fact | Consequence |
|---|---|
| 750 instance-hours/month per workspace | keep **one** service awake, not two (730 h is constant uptime) |
| no persistent disk on a free web service | videos cannot live in the container → R2 bucket |
| sleeps after 15 min without traffic | `/health` ping every 5 min from Uptime Kuma keeps it up |
| free Render Postgres expires after 30 days | Neon instead (`DATABASE_URL`, pooled, `?sslmode=require`) |
| bucket is 10 GB free, then billed | `STORAGE_QUOTA_GB=10` refuses the upload that would cross it |

## 1. Bucket (once)

1. Cloudflare dashboard → R2 → **Create bucket** `fb-poster-videos`, location *Automatic*.
2. Bucket → Settings → **Public access → r2.dev subdomain: Allow**, copy `https://pub-….r2.dev`.
3. R2 → **Manage R2 API Tokens** → Create token, permission **Object Read & Write**.
   Copy the Access Key ID and Secret now; the secret is shown once.

The token does not need `ListBucket`: the quota report then falls back to the queue's own
sum instead of the bucket listing, and the Storage card says which number it used.

## 2. Service

**Blueprint:** Render Dashboard → New → Blueprint → this repo. `render.yaml` asks once for
the values it cannot know: `DATABASE_URL`, `PUBLIC_PASSWORD`, `S3_ENDPOINT`, `S3_KEY`,
`S3_SECRET`, `S3_PUBLIC_BASE`.

**Manual instead:** New → Web Service → Docker → plan *Free*, region *Singapore*, health
check path `/health`, then set the same variables:

```
APP_MODE=hosted
DATABASE_URL=postgres://…?sslmode=require
PUBLIC_USER=admin
PUBLIC_PASSWORD=<long random>
FBPOSTER_STORAGE=s3
S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
S3_BUCKET=fb-poster-videos
S3_REGION=auto
S3_KEY=…
S3_SECRET=…
S3_PUBLIC_BASE=https://pub-….r2.dev
STORAGE_QUOTA_GB=10
```

`PORT` is set by Render; the app reads it and binds `0.0.0.0`. Deploys are automatic on a
push to the branch the service tracks.

## 3. First-deploy checks

1. `https://<service>.onrender.com/health` → `{"ok":true,…}` **without** a password.
2. Log in with `PUBLIC_USER` / `PUBLIC_PASSWORD`; the home **Storage** card shows a disk
   meter and, under it, `<used> of 10 GB in the bucket` plus `measured from the bucket`
   (or `estimated from the queue` when the token cannot list).
3. Upload one short video; it appears in the queue and plays in the preview.
4. Post it. Then check R2: the object is gone (`delete_after_post` is on by default) and the
   bucket meter drops back down.
5. Logs should show `storage=s3` at boot.

## 4. Keep-alive

Uptime Kuma → HTTP(s) monitor → `https://<service>.onrender.com/health`, interval 5 min,
retries 2. Without it the service sleeps and a scheduled post runs at the next wake, late.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Upload refused, HTTP 507 `Hosted storage is nearly full` | quota reached | delete posted videos, or raise `STORAGE_QUOTA_GB` |
| Upload works, posting fails 403 | bucket public access off | re-enable the r2.dev subdomain |
| `The video could not be stored: … 403` | token lacks Object Write | create a new token |
| Posting fails with a `RANGE_*` code | public url does not serve Range | `S3_PUBLIC_BASE` must be the bucket root, not a proxy that strips Range |
| Queue runs late after idle periods | service slept | add the Uptime Kuma monitor |
| Login loop / 401 everywhere | wrong `PUBLIC_PASSWORD`, or it contains a `$` the platform expanded | reset it, avoid `$` in the value |
