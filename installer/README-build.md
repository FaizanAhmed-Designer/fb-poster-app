# Building the FB Poster installer (developer/build machine only)

End users do NOT need any of this — they just run `setup.exe`. This is how a
maintainer produces that `setup.exe`.

## Prerequisites (one-time, on the build machine)
- **Node.js** on `PATH` (used by the pruner and `npm install --omit=dev`).
- A **portable PostgreSQL 16** tree. Set `PGHOME` to its `pgsql` folder
  (default: `D:\01-Coding-Projects\outreachpro-data\postgresql\pgsql`).
- **ffmpeg + ffprobe** — you do not install these. `installer\fetch-ffmpeg.cmd`
  downloads the official FFmpeg Windows build into `..\tools\bin` at build time and
  verifies it (byte count against the server's, SHA-256 against the digest pinned in
  the repo and the digest the publisher publishes, the zip's central directory, then
  both binaries' own digests, then both actually running). `tools\bin` is
  git-ignored, so the binaries are never committed; where they come from and their
  digests are recorded in `tools\bin\SOURCES.md`. If any check fails the build stops
  rather than shipping an installer without frame decoding.
- **When a pin stops matching** — `ffmpeg-release-essentials.zip` is a moving alias, so
  an abort with "archive sha256 … is not the digest pinned in this repo" means the publisher
  pointed that alias at a new build: fetch
  `https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256` by hand, confirm it
  against the publisher's own build page, decide whether that is the build you intend to ship,
  and only then update all three pins in `installer\fetch-ffmpeg.cmd` **and** the digests in
  `tools\bin\SOURCES.md` together — never change a pin just to make a build go green.
- **Inno Setup 6** — auto-detected; if missing the build tries a per-user
  download. Installing it once from https://jrsoftware.org/isdl.php is the most
  reliable path.

## Build
```
set RELEASE_URL=https://your-host/path/FBPoster-Setup-1.1.0.exe
installer\build-installer.cmd
```
Output: `installer\dist\FBPoster-Setup-<version>.exe`.

## Publishing the feed
The build writes two different `latest.json` files, because an installer cannot
contain a checksum of itself:

- the copy **inside** the app — version, notes and download url only. It is stamped
  before ISCC runs, so a fresh install always has an answer, even offline.
- `installer\dist\latest.json` — stamped **after** compiling, and it additionally
  carries `fileName`, `size` and `sha256` of the finished exe. **Upload this one next
  to the release** (or host it and set `UPDATE_FEED_URL` to it). It is what lets the
  app tell a user "your download is 8 MB short" instead of letting them run a broken file.

GitHub also publishes both numbers on the release asset, so pointing the app at
GitHub Releases works without uploading a feed at all.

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

What is deliberately **included** and worth noticing: `tools\bin\ffmpeg.exe` and
`tools\bin\ffprobe.exe`. Caption grounding decodes frames out of the video, and an
installed app may not download or install anything, so the pair the build verified is
copied into `{app}\tools\bin\` — which is exactly where `frameExtract.cjs` looks before
it looks on `PATH`. The `.sha256` sidecars the fetcher writes stay in the repo's
git-ignored `tools\bin`; they are not staged.

## Size
Staged payload is ~0.5-1.2 GB; the compressed installer is typically
~250-500 MB depending on how much PostgreSQL pruning succeeds. The pruner is
verified (initdb + start + query) and falls back to the full tree if needed.
