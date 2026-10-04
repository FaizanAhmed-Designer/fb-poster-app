# Bundled binaries in `tools/bin`

Everything in this folder is fetched at build time by `installer/fetch-ffmpeg.cmd`.
The `.exe` files are **not committed** — `tools/bin/` is git-ignored, and the build
that needs them is what puts them here. This file is the one exception: it is
committed with `git add -f` so provenance travels with the clone.

Both binaries come from **one verified archive**, which is the point: ffprobe answers
"how long is this clip and how wide", ffmpeg answers "what does this frame look like",
and those two answers have to describe the same video in the same terms. Before this
file existed they did not (see "What was replaced" below).

Fetched on 2026-10-05 by `installer/fetch-ffmpeg.cmd`, run in this working tree.

---

## The archive

Publisher: Gyan Dhillon, the FFmpeg project's listed Windows build host.

- Requested URL (a moving alias):
  `https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip`
- Resolved artifact the alias pointed at:
  `https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip`
- Size the server declared (`Content-Length`): 114768076 bytes
- Size actually on disk before verification: 114768076 bytes
- Bytes curl reported receiving, and how many retries it took: 114768076 bytes over 0 retries
- Central directory: parsed, 49 members; `bin/ffmpeg.exe` and `bin/ffprobe.exe` were both
  taken out of it, and only then was the archive deleted from `%TEMP%`

Archive SHA-256:

60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba

**External anchor: yes.** The same host publishes that digest as a file next to the
archive, at
`https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256`, and
`fetch-ffmpeg.cmd` compares against it on every fetch as well as against the copy
pinned in the script. Being honest about the limit of that: the artifact and its
digest arrive over the same TLS channel from the same host, so the published digest
anchors *this machine's download* — it rules out a truncated, corrupted, or
silently-swapped file, which is the failure that actually happened here once. It does
not independently attest that the build is free of anything else, and there is no
signature to check against: the builds page links only `.sha256` beside each artifact,
and `…zip.sig`, `…zip.asc`, `…zip.gpg`, `…zip.md5`, `…zip.sha1` and `…zip.sha512` all
answer 404 (probed 2026-10-05). No per-binary digest is published either, which is why
the two below are labelled self-asserted.

---

## `ffmpeg.exe` — frame decoding

Archive member: `ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe`

- Size: 105423872 bytes
- SHA-256:

3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec

- `ffmpeg.exe -version`, first line:
  `ffmpeg version 9.0.2-essentials_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers`

**Self-asserted.** The host publishes no per-binary checksum, so nothing outside this
machine can confirm that digest. It is computed here by `certutil` and cross-checked
by a second, unrelated SHA-256 implementation (GNU coreutils `sha256sum`), which
agrees — that guards against a broken hasher, not against the publisher. Recording it
still buys something real: it turns "the file in `tools\bin` is still the one we
verified" into a check the build performs on every rebuild, instead of a sentence in
this file.

## `ffprobe.exe` — duration and pixel measurement

Archive member: `ffmpeg-9.0.2-essentials_build/bin/ffprobe.exe`

- Size: 105221120 bytes
- SHA-256:

f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52

- `ffprobe.exe -version`, first line:
  `ffprobe version 9.0.2-essentials_build-www.gyan.dev Copyright (c) 2007-2026 the FFmpeg developers`

**Self-asserted**, for the same reason as above.

Both digests are pinned in `installer/fetch-ffmpeg.cmd` (`FFMPEG_SHA256_PIN`,
`FFPROBE_SHA256_PIN`), so a rebuild that finds different bytes stops rather than
shipping them.

---

## What was replaced, and why this file was needed

| binary | before | after |
| --- | --- | --- |
| `ffmpeg.exe` | 9.0.2-essentials_build-www.gyan.dev, carved out of a truncated download | same build, taken from a complete verified archive; digest unchanged |
| `ffprobe.exe` | `N-127054-g9d3f0f2c58-20261001`, a BtbN build from a different toolchain (168075264 bytes, SHA-256 `b9278f9bb7c296f41bc531c6c4ed88971578a0f27313fd15019e104201803604`) | `9.0.2-essentials_build-www.gyan.dev` from the same archive as ffmpeg.exe |

Two things went wrong before, and both are now gated:

1. A download was cut in half and **reported success**, because the shell pipeline's
   exit status stood in for curl's. The archive had no end-of-central-directory record,
   so only one member could be salvaged from it — which is why one binary ended up
   carved from it and the other borrowed from elsewhere. `fetch-ffmpeg.cmd` now compares
   the byte count against the server's declared length, hashes the whole archive against
   a digest pinned in the repo and the digest the publisher publishes, and refuses to
   parse-check-extract anything that fails. A truncated archive also simply has no
   central directory to open.
2. Duration probing and pixel measurement were coming from **two different
   publishers**. The script now extracts both members from one archive, requires each to
   match its own pinned digest, runs each one, and requires both to report the *same*
   build tag — `mixed publishers` is a build failure, with both tags printed.

## Rules for this folder

- Never commit a binary here. `git status` must show no `.exe` staged.
- If an archive digest stops matching, the alias moved to a new build. Verify the new
  digest against the publisher's own `.sha256` by hand, decide whether that is the build
  to ship, and only then update all three pins here and in `fetch-ffmpeg.cmd` together.
  Never update a pin just to make a build go green.
- The `.sha256` sidecars the fetcher writes next to each binary (`ffmpeg-win64.sha256`,
  `ffprobe-win64.sha256`) are notes for whoever is debugging a machine; they are
  git-ignored and are not staged into the installer payload.
