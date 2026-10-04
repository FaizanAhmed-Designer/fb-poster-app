# Video-grounded AI captions — design

**Date:** 2026-10-04
**Status:** awaiting owner review
**Replaces:** nothing; it retires two instructions inside `aicaption.cjs` that are the source of the current problem.

## Goal

A caption that describes the clip it is attached to, with 3-5 hashtags drawn from what is actually in the frame — and a hard rule that the app never writes a caption it cannot support.

## Why the current output reads generic

Two lines in `aicaption.cjs` are the machine that produces fiction:

- `buildPrompt` line 17: *"No context was provided. Infer a plausible, specific topic from the file name and write a rich caption around it."* For filmed or sourced footage there is no context at all, so the model is instructed to invent a subject from `video-13.mp4` and then write 700-1200 characters of confident description about a video it has never seen.
- `buildPrompt` lines ~30-38: *"produce 20 to 25 relevant hashtags"* — a hashtag wall appended to invented prose, which is what reads as spam.

The owner's clips are filmed/sourced footage, so nothing on disk describes them. The only way to be relevant is to look at the video.

## Verified facts (measured, not assumed)

1. **Vision works on the owner's existing Groq account.** `qwen/qwen3.8-27b` accepted a base64 `image_url` data URL and answered `{"background":"magenta","shape":"green"}` for a synthetic test image with those exact properties — one call, made with the owner's consent, using the key already stored in `app_config`. The reply arrived wrapped in ```` ```json ```` fences.
2. **The configured default model is unavailable on that account.** `GET /v1/models` returns 11 ids: `allam-2-7b`, `canopylabs/orpheus-arabic-saudi`, `canopylabs/orpheus-v1-english`, `meta-llama/llama-prompt-guard-2-22m`, `meta-llama/llama-prompt-guard-2-86m`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `openai/gpt-oss-safeguard-20b`, `qwen/qwen3.8-27b`, `whisper-large-v3`, `whisper-large-v3-turbo`. Neither `llama-3.3-70b-versatile` (the value hardcoded in `localdb.cjs` and offered first in Settings) nor the settings default is in it. Every caption so far has been produced by the silent `FALLBACK_MODEL`, `openai/gpt-oss-120b`.
3. **`ffmpeg.exe` does not exist on this machine.** Checked: PATH, `tools/bin/` (which holds only `ffprobe.exe`, 168,075,264 bytes), the portable Postgres tool folder, and Downloads. `ffprobe` reads metadata; it cannot decode a frame.
4. **The installer does not ship `tools/bin`** — `installer/build-installer.cmd` copies root-level `.cjs`, `public/`, `launcher/` and `tools/toast.ps1`, and says so explicitly in a comment.
5. Groq documentation reached through the CLI proxy states a ceiling of 3 images per request and ~2048 tokens per image, and requires the `data:image/<type>;base64,` prefix. Fetched through a summarising proxy, so the *limits* are treated as design constraints, not as verified API guarantees; the request shape itself is verified by fact 1.

## Correction to something I said during approval

In the design walkthrough I said auto-pilot would refuse to post a row whose caption failed grounding. That is wrong and I am changing it here: these reels are the content, and silently stopping the autopilot because a *caption* could not be written would cost the owner reach they never asked to lose. The rule is instead: **never write an ungrounded caption.** When grounding fails the row keeps an empty caption, shows why, and posts without one — exactly as rows without captions already do today.

## Architecture

Three new units, each independently testable, plus edits at the existing call sites. Nothing in the posting path learns to call the AI.

```
queue row ──> frameExtract.cjs ──> aicaption.cjs (transport) ──> captionGrounding.cjs (pure) ──> queue row
                  │                                                     │
             ffmpeg + ffprobe                                     seen / caption / tags
```

### `frameExtract.cjs` (new)

One job: turn a video file into at most three small JPEGs, or say why it could not.

- `locateBinaries({ env, platform })` → `{ ffmpeg, ffprobe, reason }`. Order: `FBPOSTER_FFMPEG`/`FBPOSTER_FFPROBE`, then `<repo>/tools/bin`, then PATH. Never installs, never downloads at runtime.
- `probeDuration(ffprobe, filePath)` → seconds, using the JSON output path the app already relies on in `validateVideo.cjs`.
- `frameTimestamps(duration)` → pure function, `[0.2, 0.5, 0.8] × duration`, collapsing to one frame under 4 s and dropping duplicates within 0.5 s. Testable with no binary.
- `extractFrames({ ffmpeg, filePath, dir })` → writes `f0.jpg …` via `-ss <t> -i <file> -frames:v 1 -vf scale=-2:720 -q:v 3`, returns `{ files, bytes }`, times out per frame, and deletes its own temp files when the caller finishes.
- Output goes under the data dir (`FBPOSTER_DATA_DIR`), never beside the owner's videos.

### `captionGrounding.cjs` (new, pure — no I/O, no network)

The anti-fiction layer, and the part that can be tested exhaustively offline.

- `buildVisionPrompt({ pageName, niche, ownerNote, customPrompt, frameCount })` → instructions that require the model to answer in two stages: `seen` (only what is objectively in the frames — subject, action, setting, light, on-screen text), then `caption` and `tags` which may use **nothing** that is not in `seen` or in the owner's own words. Explicit banned openers ("In today's fast-paced world", "Look no further", "This is the ultimate"), hook in line one, 2-3 short lines, no hashtag wall.
- `checkGrounding({ seen, caption, tags })` → `{ ok, reasons }`. Rules: `seen` must be non-empty; the caption must share enough content words with `seen` (stopwords and the owner's own note excluded); tags must be 3-5, each derived from a token present in `seen`; length bounds on the caption. A caption full of specifics that never appeared in `seen` is the failure this exists to catch.
- `normaliseParsed(raw)` → tolerates fenced JSON, non-array tags, a `#`-less tag list, and stray whitespace, and produces `{ seen, caption, tags }` or a rejection.
- `assemble({ caption, tags })` → hook line, blank line, body, one tag line. Replaces today's `formatCaption` for vision rows.

### `aicaption.cjs` (existing — reduced to transport)

- Keep `callGroq`/retry/fallback mechanics; add `images` to the message as `content` parts, so a caption request is `[{type:'text', …}, {type:'image_url', …} × ≤3]`.
- Delete the filename-invention instruction and the 20-25 hashtag instruction.
- **No silent model substitution.** If the requested model errors, the reply says which model was asked and what it answered; the fallback is reported in the response body rather than hidden.
- New setting consumed: `ai_vision_model`, default `qwen/qwen3.8-27b`.

### Call sites

`server.cjs:675` (folder import), `:1242` (single row), `:1269` (generate for all) each currently hand-roll the same call. They become three lines around one helper, `composeCaptionForRow(row, settings, deps)`, which extracts frames, calls the model, runs the grounding check, and writes `caption`, `seen`, `caption_source`, `caption_grounded`, `caption_reason`. One behaviour, three triggers.

`deps` is `{ extractFrames, callProvider }`, defaulting to the real implementations. This is not abstraction for its own sake: without it the integration suite cannot exercise the caption path at all, because the only alternative is spending the owner's API quota and needing the internet to test a router. Routes wire the real deps; tests wire stubs that return a canned `{ seen, caption, tags }` and a fake frame set.

## Schema (migration v10, applied 2026-10-04)

```sql
alter table queue          add column if not exists seen             text not null default '';
alter table queue          add column if not exists caption_source    text not null default '';   -- 'vision' | 'owner' | ''
alter table queue          add column if not exists caption_grounded  boolean not null default false;
alter table queue          add column if not exists caption_reason    text not null default '';   -- no-ffmpeg | no-vision-model | provider-error | not-grounded
alter table page_settings  add column if not exists ai_vision_model   text not null default 'qwen/qwen3.8-27b';
```

`caption_source` distinguishes an AI caption that was checked from a line the owner typed, which is always trusted. `caption_reason` is what the row shows instead of a caption, and it is why the reason has to live on the row rather than only in the log: the owner reads it in the queue, not in a file. Retention/prune and the existing per-page uniqueness work are untouched.

## Data flow

1. Owner imports a folder (or presses "AI Captions" on one row, or on all).
2. For each row: extract ≤3 frames → one vision call → parse → `checkGrounding`.
3. Grounded: write caption + `seen`, `caption_source='vision'`, `caption_grounded=true`.
4. Not grounded: write nothing to `caption`, set `caption_source=''`, `caption_grounded=false`, and store the reason (`no-ffmpeg`, `no-vision-model`, `provider-error`, `not-grounded`) on the row.
5. The queue row then offers a single-line box: "what is this clip about?" — whatever the owner types there is saved as `caption_source='owner'` and posts as-is.
6. The reel posts either way. A missing caption never blocks a post.

## Cost and latency

Roughly 2-6 s and ~6k input tokens per clip at 3 frames, so a 25-clip batch is a couple of minutes of background work, not instant. Generation stays async and per-row, as it is now; the UI shows each row's state. Frames are cached the way content hashes already are — keyed on file size + mtime — so re-running captions on the same folder does not re-decode video.

## Bundling ffmpeg

Owner approved bundling into `setup.exe`.

- Source: the official FFmpeg Windows build from gyan.dev — `https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip`, which redirects to a versioned `packages/ffmpeg-<ver>-essentials_build.zip` (observed redirect: `ffmpeg-9.0.2-essentials_build.zip`).
- `tools/bin/` is git-ignored (`git check-ignore` proves it) and `ffprobe.exe` is not in the repository either — so the binary is **not committed**. Committing a 90 MB executable would bloat every clone forever for an artifact that can be re-fetched. Instead `installer/build-installer.cmd` fetches it, verifies it against a pinned SHA-256, and stages it into the payload; a missing or mismatched file fails the build with a plain message.
- The pinned digest, the resolved version and the source URL live in `tools/bin/SOURCES.md`, next to the binary they describe, so the build and any later audit find them together.
- `installer/FBPoster.iss` needs no change: its `[Files]` section already stages `{#BuildDir}\*` recursively, so anything the build places in the staged app dir ships.
- `installer/build-installer.cmd` stops excluding `tools/bin` for `ffmpeg.exe`/`ffprobe.exe`, and `FBPoster.iss` stages them next to Node.
- `installer/stamp-latest.cjs` already refuses to stamp a suspiciously small installer, which matters here because the payload changes size: the published `sha256`/`size` reflect the bigger file automatically.
- Expected download growth: roughly +80-100 MB.

## Error handling

- ffmpeg missing at runtime → `no-ffmpeg` on the row, one plain sentence in the UI naming the folder it looked in. No dialog, no download, no crash.
- Vision model unavailable on the account → `no-vision-model`, and the settings field shows the model list the account actually returned rather than a hardcoded dropdown that lies.
- Provider error / timeout → `provider-error`, retried with the existing backoff, then reported with the provider's own message.
- Model returns a caption that doesn't match `seen` → `not-grounded`; the caption is discarded, `seen` is kept on the row so the owner can see what the app observed.
- Nothing in this path can post to Facebook, so no caption failure can ever produce a duplicate or partial post.

## Testing

- **Unit (hermetic, `npm test`)** — `frameExtract`: `frameTimestamps` edges (0, 3 s, 4 s, 600 s), binary resolution order, refusal when ffmpeg is absent. `captionGrounding`: a caption containing a specific that never appeared in `seen` is rejected; tag count 3-5; fenced-JSON and `#`-less tag normalisation; banned openers. Plus a contract test that `aicaption.cjs` no longer contains either of the two offending instructions.
- **Stub provider** — the vision request body is asserted (≤3 `image_url` parts, correct data-URL prefix) without a network call.
- **Integration (`npm run test:integration`)** — a real 2-second test-pattern clip generated with ffmpeg, asserting frames are extracted and the row reaches `caption_grounded=true` or a named reason, using a stubbed provider so no key or network is needed. The routes' permission/validation paths (no key, unconnected page, bad row id) are asserted over HTTP.
- **Not offline-testable, done once with the owner present** — the actual caption quality on their real footage, and the token cost per clip.

## Out of scope

- Per-page voice profiles. The owner's problem is caption-to-video relevance, not page-to-page tone, and this feature is what drifted the first design toward inventing detail.
- Any metrics loop (views, reach) and any Facebook feed reading.
- Text-only captioning improvements that do not involve the video.
- The emoji→SVG icon replacement is tracked separately as its own bounded task.
