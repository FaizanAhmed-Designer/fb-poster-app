> End users should use the installer instead — see [INSTALL.md](INSTALL.md).
> This page is for running the app from source.

# Running FB Poster from source

The app has one posting model: you connect your own Facebook page token and the app
posts from this machine. There is no account login and no per-post credit system.

## Local run

1. Start PostgreSQL on port 5433 with the `fb_poster` database available.
   See [INSTALL.md](INSTALL.md) for a packaged install that sets this up for you.
2. Copy `.env.example` to `.env` and set `PG_PASSWORD`.
3. Run `npm start`.
4. Open http://127.0.0.1:8081

To run without scheduled posts or background checks (useful for inspecting the queue),
set `FBPOSTER_AUTOMATION=0` before starting.

## Hosted run

Use `APP_MODE=hosted` with `DATABASE_URL`, `PUBLIC_PASSWORD`, and videos either in
Cloudinary (`CLOUDINARY_URL`) or on a persistent disk (`FBPOSTER_STORAGE=disk`).
See [README_HYBRID.md](README_HYBRID.md), [DEPLOY.md](DEPLOY.md), and — for a 24/7 VM —
[ORACLE.md](ORACLE.md).

## Verification

`npm test` runs the unit suite. `npm run test:integration` runs the route suite against
a scratch PostgreSQL database; it needs `FBPOSTER_AUTOMATION=0` and never posts to
Facebook.
