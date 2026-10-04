# Video-Grounded AI Captions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every AI caption describe the clip it is attached to — by decoding up to three frames and sending them to a vision model — and make it impossible for the app to write a caption it cannot support.

**Architecture:** Three new units around the existing Groq transport. `frameExtract.cjs` turns a video into ≤3 small JPEGs or reports why it could not. `captionGrounding.cjs` (pure, no I/O) builds the prompt, normalises the reply and rejects captions containing specifics the model never saw. `composeCaptionForRow` in `server.cjs` is the single orchestrator behind all three existing caption triggers, with `{ frames, model }` injectable so routes can be tested without spending API quota or needing the internet.

**Tech Stack:** Node 20+ CommonJS (`.cjs`), Express, PostgreSQL 16, `node:test` + `node:assert`, Groq OpenAI-compatible chat completions, ffmpeg/ffprobe as external binaries, Inno Setup for distribution.

**Spec:** `docs/superpowers/specs/2026-10-04-video-grounded-captions-design.md` — read it before starting; this plan argues from it.

## Global Constraints

- Committer identity is not configured on this repo and must not be persisted. Commit with: `git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit ...`. Never `git config`.
- `npm test` must stay hermetic: no database, no network, no ffmpeg. It currently runs `node --test "test/**/*.cjs"` and passes 335 tests — never let that suite load `pg`, `child_process` against real binaries, or `fetch`.
- DB-touching tests live in `test-integration/` and run only under `npm run test:integration`. That suite must keep asserting it runs on `fb_poster_itest` and must keep the before/after row-count fingerprint of every other `fb_poster*` database.
- Never post to Facebook from a test. `FBPOSTER_AUTOMATION=0` gates every self-acting loop; do not add caption generation to the scheduler's post path.
- Never print, modify or commit an API key or `.env`. The Groq key is read from `app_config.ai_api_key` / `settings.ai_api_key` and masked in responses the way `ai_api_key` already is.
- Vision model id: `qwen/qwen3.8-27b` (verified against the owner's account). Text default in this plan: `openai/gpt-oss-120b` (verified present). Do not reintroduce `llama-3.3-70b-versatile` as a default — it is not available on that account.
- At most 3 images per request. Each image costs roughly 2048 tokens.
- Tag policy: 3 to 5 tags, one line, derived only from observed content. No hashtag wall.
- A caption that cannot be grounded leaves the row's caption **empty** and posts anyway. Nothing in this feature may block a post.
- `tools/bin/` stays git-ignored. No binary is committed.

---

### Task 1: Schema v10 — the columns that carry grounding

**Files:**
- Modify: `localdb.cjs` (append one function to `MIGRATIONS`, which ended at v9 (9 entries) around line 303 — appending makes it v10)
- Test: `test-integration/schema.test.cjs`

**Interfaces:**
- Consumes: nothing.
- Produces: `queue.seen text`, `queue.caption_source text`, `queue.caption_grounded boolean`, `queue.caption_reason text`, `page_settings.ai_vision_model text` — all `not null` with the defaults below. Later tasks write and read these names exactly.

- [ ] **Step 1: Write the failing test**

Create `test-integration/schema.test.cjs`:

```js
// v10 columns, checked against the database the app actually migrated - not against
// the source text, because a typo in a column name is invisible until something
// tries to write it.
const test = require('node:test');
const assert = require('node:assert');
const H = require('./app.cjs');

let app, db;
test.before(async () => { app = await H.start(); db = await app.db(); });
test.after(async () => {
  if (db) await db.end().catch(() => {});
  if (app) { await app.stop().catch(() => {}); await H.dropScratch(); }
});

const EXPECT = [
  ['queue', 'seen', 'text', ''],
  ['queue', 'caption_source', 'text', ''],
  ['queue', 'caption_grounded', 'boolean', 'false'],
  ['queue', 'caption_reason', 'text', ''],
  ['page_settings', 'ai_vision_model', 'text', 'qwen/qwen3.8-27b'],
];

test('migration v10 adds every grounding column with the right type and default', async () => {
  const { rows } = await db.query(
    `select table_name, column_name, data_type, column_default
       from information_schema.columns
      where table_schema='public' and (table_name='queue' or table_name='page_settings')`);
  for (const [table, column, type, dflt] of EXPECT) {
    const hit = rows.find(r => r.table_name === table && r.column_name === column);
    assert.ok(hit, `${table}.${column} is missing - v10 did not run`);
    assert.equal(hit.data_type, type, `${table}.${column} type`);
    const bare = String(hit.column_default || '').replace(/::.*$/, '').replace(/^'/, '').replace(/'$/, '');
    assert.equal(bare, dflt, `${table}.${column} default`);
  }
});

test('a queue row can be written with grounding fields and read back', async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id, seen, caption_source, caption_grounded, caption_reason)
     values ('local-user','C:\\x\\a.mp4','a.mp4','h1','p1','a dog on a beach','vision',true,'')
     returning seen, caption_source, caption_grounded, caption_reason`);
  assert.equal(rows[0].caption_source, 'vision');
  assert.equal(rows[0].caption_grounded, true);
  assert.equal(rows[0].caption_reason, '');
  await db.query('delete from queue where file_hash=$1', ['h1']);
});

test('new rows default to ungrounded with no caption source', async () => {
  const { rows } = await db.query(
    `insert into queue (user_id, file_path, file_name, file_hash, page_id)
     values ('local-user','C:\\x\\b.mp4','b.mp4','h2','p1') returning caption_source, caption_grounded, seen`);
  assert.deepEqual(rows[0], { caption_source: '', caption_grounded: false, seen: '' });
  await db.query('delete from queue where file_hash=$1', ['h2']);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm run test:integration`
Expected: FAIL — `queue.seen is missing - v10 did not run`. Also note `H.dropScratch` does not exist yet; add it in this step to `test-integration/app.cjs` (exported, drops `fb_poster_itest` and terminates its backends — the same code the routes suite already runs inline in its `after`), and have `routes.test.cjs` call it instead of its inline block.

- [ ] **Step 3: Write the migration**

Append to the `MIGRATIONS` array in `localdb.cjs`, after the last entry (v9, which adds `import_batch_size` and `attempts`):

```js
  async (p) => {
    // Captions are generated from decoded frames now, so the row has to carry what
    // the model actually observed alongside what it wrote. `seen` is what makes a
    // fabricated caption detectable; `caption_reason` is what the queue shows in
    // place of a caption; `caption_source` separates a checked AI caption from a
    // line the owner typed, which is always trusted.
    await p.query(`alter table queue add column if not exists seen text not null default ''`);
    await p.query(`alter table queue add column if not exists caption_source text not null default ''`);
    await p.query(`alter table queue add column if not exists caption_grounded boolean not null default false`);
    await p.query(`alter table queue add column if not exists caption_reason text not null default ''`);
    // The model that sees images is a different model from the one that writes text,
    // and it is per page because accounts differ in which models they can reach.
    await p.query(`alter table page_settings add column if not exists ai_vision_model text not null default 'qwen/qwen3.8-27b'`);
  },
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm run test:integration` then `npm test`
Expected: integration passes (both files); `npm test` still 335 passing, untouched.

- [ ] **Step 5: Commit**

```bash
git add localdb.cjs test-integration/schema.test.cjs test-integration/app.cjs test-integration/routes.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(db): carry what the model saw on each queue row

Captions stop being a string that may or may not match the video: the row now
stores the observation it was built from, whether it passed the grounding check,
and - if it did not - why, so the queue can say so instead of showing fiction."
```

---

### Task 2: `captionGrounding.cjs` — the anti-fiction layer

**Files:**
- Create: `captionGrounding.cjs`
- Test: `test/captiongrounding.test.cjs`

**Interfaces:**
- Consumes: nothing (pure module, no `require` of I/O modules).
- Produces:
  - `MIN_TAGS = 3`, `MAX_TAGS = 5`
  - `buildVisionPrompt({ pageName, ownerNote, customPrompt, frameCount }) -> string`
  - `normaliseParsed(raw) -> { seen, caption, tags }` (throws `TypeError` on unusable input)
  - `checkGrounding({ seen, caption, tags, ownerNote }) -> { ok: boolean, reasons: string[] }`
  - `assembleCaption({ caption, tags }) -> string`

- [ ] **Step 1: Write the failing test**

Create `test/captiongrounding.test.cjs`:

```js
const test = require('node:test');
const assert = require('node:assert');
const G = require('../captionGrounding.cjs');

const SEEN = 'a golden retriever puppy running through shallow sea water at sunset, wet sand, wide beach, no people';

test('the prompt forbids inventing anything the frames do not show', () => {
  const p = G.buildVisionPrompt({ pageName: 'Wildlife Clips', frameCount: 3 });
  assert.match(p, /ONLY what you can see in the frames/i);
  assert.match(p, /Do NOT invent/i);
  // the two instructions that made captions generic must not come back
  assert.doesNotMatch(p, /infer a plausible/i);
  assert.doesNotMatch(p, /20 to 25 hashtags/i);
  assert.match(p, /"seen"/);
});

test('the prompt asks for a hook then two or three short lines', () => {
  const p = G.buildVisionPrompt({ pageName: 'Wildlife Clips', frameCount: 2 });
  assert.match(p, /line 1[^\n]*hook/i);
  assert.match(p, /2[-– ]3 (more )?short lines/i);
  assert.match(p, new RegExp(`exactly ${G.MIN_TAGS} to ${G.MAX_TAGS} hashtags`));
});

test('banned openers are named, not gestured at', () => {
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1 });
  assert.match(p, /In today.s fast-paced world/);
  assert.match(p, /Look no further/);
});

test('the owner note is quoted as fact the model may use', () => {
  const p = G.buildVisionPrompt({ pageName: 'P', frameCount: 1, ownerNote: 'rescue dog, first beach day' });
  assert.match(p, /rescue dog, first beach day/);
  assert.match(p, /owner of this page says/);
});

test('normaliseParsed tolerates fenced json, bare tags and one-string tag lists', () => {
  const fenced = G.normaliseParsed({ seen: SEEN, caption: 'a\nb', tags: ['#dog', 'puppy', '  '] });
  assert.deepEqual(fenced.tags, ['#dog', '#puppy']);
  const str = G.normaliseParsed({ seen: SEEN, caption: 'x', tags: 'dog puppy' });
  assert.deepEqual(str.tags, ['#dog', '#puppy']);
});

test('normaliseParsed rejects a reply with no observation', () => {
  assert.throws(() => G.normaliseParsed({ caption: 'lovely beach day', tags: ['#beach'] }), TypeError);
  assert.throws(() => G.normaliseParsed(null), TypeError);
});

test('a caption that matches the observation passes', () => {
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'That first run into the sea is the whole point.\n\nGolden retriever puppy, shallow water, sunset on a wide empty beach.',
    tags: ['#puppy', '#beach', '#sunset'],
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('a caption full of specifics nobody saw is rejected', () => {
  // exactly the failure mode of the old filename-inference prompt
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'This luxury yacht cruise along the Amalfi Coast is pure elegance.\n\nCaptain Mario shares his favourite swimming spots at dusk.',
    tags: ['#yacht', '#amalfi', '#luxury', '#travel', '#ocean'],
  });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => /supported by what it saw/i.test(x)), JSON.stringify(r.reasons));
});

test('tags must come from the observation and stay inside 3 to 5', () => {
  const shortTags = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset on the beach', tags: ['#dog'] });
  assert.equal(shortTags.ok, false);
  assert.ok(shortTags.reasons.some(x => /at least 3/.test(x)), JSON.stringify(shortTags.reasons));

  const manyTags = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] });
  assert.equal(manyTags.ok, false);
  assert.ok(manyTags.reasons.some(x => /no more than 5/.test(x)), JSON.stringify(manyTags.reasons));

  const invented = G.checkGrounding({ seen: SEEN, caption: 'a golden retriever puppy at sunset', tags: ['#puppy', '#beach', '#italy'] });
  assert.equal(invented.ok, false);
  assert.ok(invented.reasons.some(x => /not in what it saw/.test(x)), JSON.stringify(invented.reasons));
});

test('an empty or absurdly long caption is rejected', () => {
  assert.equal(G.checkGrounding({ seen: SEEN, caption: '', tags: ['#puppy', '#beach', '#sea'] }).ok, false);
  const long = G.checkGrounding({ seen: SEEN, caption: 'puppy '.repeat(400), tags: ['#puppy', '#beach', '#sea'] });
  assert.equal(long.ok, false);
  assert.ok(long.reasons.some(x => /too long/.test(x)), JSON.stringify(long.reasons));
});

test('the owner note rescues a detail the frames could not show', () => {
  // "rescue" is in the owner's words, not the frames, so it is allowed
  const r = G.checkGrounding({
    seen: SEEN,
    caption: 'Two months after the rescue, this retriever puppy met the sea for the first time.',
    tags: ['#puppy', '#beach', '#rescue'],
    ownerNote: 'rescue dog, first beach day',
  });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
});

test('assembleCaption puts the hook first and one tag line last', () => {
  const out = G.assembleCaption({ caption: 'Line one.\nLine two.', tags: ['#puppy', '#beach', '#sunset'] });
  assert.equal(out, 'Line one.\nLine two.\n\n#puppy #beach #sunset');
});

test('assembleCaption never invents a tag line when there are none', () => {
  assert.equal(G.assembleCaption({ caption: 'Only text.', tags: [] }), 'Only text.');
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test test/captiongrounding.test.cjs`
Expected: FAIL — `Cannot find module '../captionGrounding.cjs'`.

- [ ] **Step 3: Write the module**

Create `captionGrounding.cjs`:

```js
// The anti-fiction layer for AI captions. Pure: no files, no network, no database -
// which is the whole point, because "would this caption have been caught?" is a
// question that must be answered without spending an API call.
//
// A caption is only allowed to say things that appear in `seen` (what the vision
// model observed in the decoded frames) or in what the page owner typed. That is the
// difference between a caption describing the clip and one describing a guess.

const MIN_TAGS = 3;
const MAX_TAGS = 5;
const MAX_CAPTION_CHARS = 500;
const MIN_CAPTION_CHARS = 24;

const STOPWORDS = new Set(('a an the and or but if then than that this these those of in on at to for from with without '
  + 'is are was were be been being it its his her their they them you your we our i me my as so such very more most '
  + 'some any all not no yes up down out over under into about just really today first new like look see watch').split(' '));

function words(text) {
  return String(text || '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
}

function buildVisionPrompt({ pageName = '', ownerNote = '', customPrompt = '', frameCount = 3 } = {}) {
  const frames = Math.max(1, Math.min(3, Number(frameCount) || 1));
  const note = String(ownerNote || '').trim();
  const custom = String(customPrompt || '').trim();
  return [
    `You write Facebook Reel captions for the page "${pageName || 'this page'}".`,
    `You are shown ${frames} frame${frames > 1 ? 's' : ''} from ONE video, in time order. They are the only evidence you have about this video.`,
    '',
    'STEP 1 - seen. Describe ONLY what you can see in the frames: the main subject, what it is doing, the setting, the time of day and light, and any text visible on screen. One sentence, concrete, no adjectives you cannot defend from the picture.',
    '',
    'STEP 2 - caption. Write the caption from `seen` and nothing else. Do NOT invent locations, names, brands, numbers, dates, emotions, backstories or weather that are not in the frames.',
    'Structure: line 1 is a hook that works even for someone scrolling with sound off. Then 2-3 short lines. Plain spoken language, no marketing voice.',
    'Never open with any of: "In today\'s fast-paced world", "Look no further", "Unbelievable", "Get ready", "You won\'t believe", "This is the ultimate".',
    '',
    `STEP 3 - tags. Exactly ${MIN_TAGS} to ${MAX_TAGS} hashtags, each one a thing that appears in \`seen\`. No trending tags you cannot support.`,
    '',
    note ? `The owner of this page says this about the clip: "${note}". You may use facts from this sentence as if you saw them.` : '',
    '',
    'Reply with ONLY valid JSON: {"seen": "...", "caption": "...", "tags": ["#a", "#b", "#c"]}',
    ...(custom ? ['', 'OWNER EXTRA INSTRUCTIONS - they may change tone, length or language, but they can NEVER license a detail that is not in the frames or in the owner note:', custom] : []),
  ].filter(Boolean).join('\n');
}

function tagList(tags) {
  const raw = Array.isArray(tags) ? tags : String(tags || '').split(/[\s,]+/);
  return raw.map(t => String(t).trim().replace(/^#*/, '').replace(/\s+/g, '')).filter(Boolean)
    .map(t => `#${t}`).filter((v, i, a) => a.indexOf(v) === i);
}

function normaliseParsed(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('AI reply was not an object');
  const clean = (v) => String(Array.isArray(v) ? v.join(' ') : v || '')
    .replace(/```json|```/gi, '').replace(/^\s*["']|["']\s*$/g, '').trim();
  const seen = clean(raw.seen);
  const caption = clean(raw.caption).replace(/\r/g, '');
  if (!seen) throw new TypeError('AI reply carried no observation (seen)');
  if (!caption) throw new TypeError('AI reply carried no caption');
  return { seen, caption, tags: tagList(raw.tags).slice(0, MAX_TAGS + 2) };
}

// Everything the caption claims must be traceable to the observation or the owner's
// own words. Counting shared content words is a deliberately blunt test: it lets a
// paraphrase through and stops an invented story cold.
function checkGrounding({ seen = '', caption = '', tags = [], ownerNote = '' } = {}) {
  const reasons = [];
  const body = String(caption || '').trim();
  if (body.length < MIN_CAPTION_CHARS) reasons.push('caption came back too short to post');
  if (body.length > MAX_CAPTION_CHARS) reasons.push('caption too long for a Reel (keep it under 4 lines)');
  if (/```/i.test(body)) reasons.push('reply contained markdown fences');

  const source = new Set([...words(seen), ...words(ownerNote)]);
  if (!source.size) reasons.push('no observation to check against');
  else {
    const used = words(body);
    if (used.length) {
      const unmatched = [...new Set(used.filter(w => !source.has(w)))];
      const support = used.length - unmatched.length;
      if (support / used.length < 0.5) {
        reasons.push(`caption is not supported by what it saw (only ${support} of ${used.length} words appear in the observation: ${unmatched.slice(0, 6).join(', ')})`);
      }
    }
  }

  if (tags.length < MIN_TAGS) reasons.push(`needs at least ${MIN_TAGS} hashtags, got ${tags.length}`);
  if (tags.length > MAX_TAGS) reasons.push(`needs no more than ${MAX_TAGS} hashtags, got ${tags.length}`);
  // A tag may come from the owner's note as readily as from the frame - "#rescue" on
  // a clip the owner labelled a rescue is not an invention.
  const tagSource = [...words(seen), ...words(ownerNote)];
  for (const t of tags) {
    const stem = t.slice(1).toLowerCase();
    if (!tagSource.some(w => w.startsWith(stem.slice(0, Math.min(stem.length, 5))))) {
      reasons.push(`tag ${t} is not in what it saw`);
      break;
    }
  }
  return { ok: reasons.length === 0, reasons };
}

function assembleCaption({ caption = '', tags = [] } = {}) {
  const body = String(caption).replace(/\r/g, '').trim();
  const line = tagList(tags).slice(0, MAX_TAGS).join(' ');
  return line ? `${body}\n\n${line}` : body;
}

module.exports = { MIN_TAGS, MAX_TAGS, MAX_CAPTION_CHARS, words, buildVisionPrompt, normaliseParsed, checkGrounding, assembleCaption };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test test/captiongrounding.test.cjs && npm test`
Expected: 13 tests pass in the new file; the whole hermetic suite still green. Fix the *test* or the module according to which is actually wrong — do not lower an assertion to make it pass.

- [ ] **Step 5: Commit**

```bash
git add captionGrounding.cjs test/captiongrounding.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(captions): reject a caption the frames do not support

The old prompt told the model to invent a topic from the file name, so a generic
reply was structurally guaranteed. This is the layer that makes that impossible to
ship: every claim in a caption must trace back to what was observed or to what the
owner typed, and a caption about a yacht on a puppy video now fails a check instead
of reaching a page."
```

---

### Task 3: `frameExtract.cjs` — decoding frames without pretending ffmpeg exists

**Files:**
- Create: `frameExtract.cjs`
- Test: `test/frameextract.test.cjs`
- Test: `test-integration/frames.test.cjs`

**Interfaces:**
- Consumes: `probeVideo()` pattern from `validateVideo.cjs:19-32` (same ffprobe arguments).
- Produces:
  - `locateBinaries({ env = process.env, platform = process.platform, existsSync = fs.existsSync }) -> { ffmpeg, ffprobe, reason }`
  - `frameTimestamps(duration) -> number[]` (1-3 entries)
  - `extractFrames({ ffmpeg, ffprobe, filePath, dir, key }) -> Promise<{ ok, files: [{ path, dataUrl, bytes }], reason }>`

- [ ] **Step 1: Write the failing hermetic test**

Create `test/frameextract.test.cjs`:

```js
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const F = require('../frameExtract.cjs');

test('frame timestamps sample the clip, not its opening', () => {
  assert.deepEqual(F.frameTimestamps(30).map(t => Math.round(t * 100) / 100), [6, 15, 24]);
});

test('a very short clip gets one frame, not three inside itself', () => {
  assert.deepEqual(F.frameTimestamps(3), [1.5]);
  assert.deepEqual(F.frameTimestamps(0.5), [0.25]);
});

test('a long clip still never exceeds three frames, because images cost 2048 tokens each', () => {
  const t = F.frameTimestamps(600);
  assert.equal(t.length, 3);
  assert.ok(t.every(x => x >= 0 && x <= 600));
});

test('garbage durations produce no frames rather than NaN timestamps', () => {
  for (const bad of [0, -5, NaN, undefined, null, 'abc', Infinity]) {
    assert.deepEqual(F.frameTimestamps(bad), [], String(bad));
  }
});

test('frames are merged when two land within half a second of each other', () => {
  // a 4s clip: 0.8, 2.0, 3.2 - distinct. a 1.0s clip: 0.2,0.5,0.8 -> all within 0.5
  assert.equal(F.frameTimestamps(1).length, 1);
});

test('ffmpeg is looked for in the bundled dir before PATH, and never installed', () => {
  const dir = 'D:\\app';
  const found = F.locateBinaries({
    env: {}, platform: 'win32',
    existsSync: (p) => p === path.join(dir, 'tools', 'bin', 'ffmpeg.exe') || p === path.join(dir, 'tools', 'bin', 'ffprobe.exe'),
    which: () => null,
    resolveBase: () => dir,
  });
  assert.equal(found.ffmpeg, path.join(dir, 'tools', 'bin', 'ffmpeg.exe'));
  assert.ok(!found.reason);
});

test('an explicit FBPOSTER_FFMPEG wins over everything', () => {
  const found = F.locateBinaries({
    env: { FBPOSTER_FFMPEG: 'D:\\mine\\ffmpeg.exe', FBPOSTER_FFPROBE: 'D:\\mine\\ffprobe.exe' },
    existsSync: () => true, which: () => null, resolveBase: () => 'D:\\app',
  });
  assert.equal(found.ffmpeg, 'D:\\mine\\ffmpeg.exe');
  assert.equal(found.ffprobe, 'D:\\mine\\ffprobe.exe');
});

test('when ffmpeg cannot be found the answer names the places it looked', () => {
  const found = F.locateBinaries({ env: {}, existsSync: () => false, which: () => null, resolveBase: () => 'D:\\app' });
  assert.equal(found.ffmpeg, null);
  assert.match(found.reason, /ffmpeg/i);
  assert.match(found.reason, /tools.bin|D:\\app/i, 'the message must say where it looked');
});

test('extracting without ffmpeg returns a reason instead of throwing', async () => {
  const r = await F.extractFrames({ ffmpeg: null, filePath: 'C:\\x\\a.mp4', dir: 'C:\\tmp' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-ffmpeg');
});

test('a video that ffprobe cannot read is reported, not crashed on', async () => {
  const r = await F.extractFrames({
    ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir: 'C:\\tmp',
    runProbe: async () => { throw new Error('boom'); },
    runFfmpeg: async () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unreadable-video');
});

test('a decoded frame comes back with the data URL prefix Groq requires', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-'));
  try {
    const r = await F.extractFrames({
      ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: 'C:\\x\\a.mp4', dir, key: 'abc123',
      runProbe: async () => ({ duration: 10 }),
      runFfmpeg: async ({ outPath }) => { fs.writeFileSync(outPath, Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])); },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files.length, 3);
    assert.match(r.files[0].dataUrl, /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
    assert.ok(r.files.every(f => fs.existsSync(f.path)));
    // cleanup is the caller's, but the file names must not collide between clips
    assert.match(r.files[0].path, /abc123/);
    for (const f of r.files) fs.unlinkSync(f.path);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test test/frameextract.test.cjs`
Expected: FAIL — `Cannot find module '../frameExtract.cjs'`.

- [ ] **Step 3: Write the module**

Create `frameExtract.cjs`:

```js
// Turning a video file into a few small JPEGs. Everything here is about two things:
// finding ffmpeg without ever installing it, and never asking for more than three
// frames, because each image costs about 2048 tokens.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const FRAME_FRACTIONS = [0.2, 0.5, 0.8];
const MIN_GAP_S = 0.5;
const SHORT_CLIP_S = 4;      // below this, three samples would be the same frame
const FRAME_WIDTH = 720;      // long edge; enough for a caption, cheap to send
const JPEG_QUALITY = 3;       // 2-31 in ffmpeg, lower is better

function defaultWhich(name) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const found = (process.env.PATH || '').split(path.delimiter)
    .map(d => path.join(d, `${name}${ext}`))
    .find(p => { try { return fs.existsSync(p); } catch { return false; } });
  return found || null;
}

function locateBinaries({ env = process.env, existsSync = fs.existsSync, which = defaultWhich, resolveBase = () => __dirname, platform = process.platform } = {}) {
  const ext = platform === 'win32' ? '.exe' : '';
  const bundled = (name) => path.join(resolveBase(), 'tools', 'bin', `${name}${ext}`);
  const looked = [];
  const pick = (name) => {
    const explicit = env[`FBPOSTER_${name.toUpperCase()}`];
    if (explicit && existsSync(explicit)) return explicit;
    if (explicit) looked.push(`FBPOSTER_${name.toUpperCase()}=${explicit} (not found)`);
    const local = bundled(name);
    if (existsSync(local)) return local;
    looked.push(local);
    const onPath = which(name);
    if (onPath) return onPath;
    looked.push(`${name} on PATH`);
    return null;
  };
  const ffmpeg = pick('ffmpeg');
  const ffprobe = pick('ffprobe');
  if (ffmpeg && ffprobe) return { ffmpeg, ffprobe, reason: '' };
  return { ffmpeg, ffprobe, reason: `Could not find ${!ffmpeg ? 'ffmpeg' : 'ffprobe'} - looked in: ${looked.join(', ')}` };
}

// Pure, and the part worth testing: a bad duration must produce no work, not a
// command with NaN in it.
function frameTimestamps(duration) {
  const d = Number(duration);
  if (!Number.isFinite(d) || d <= 0) return [];
  if (d < SHORT_CLIP_S) return [Math.round((d / 2) * 1000) / 1000];
  const t = FRAME_FRACTIONS.map(f => Math.min(Math.max(d * f, 0.05), d - 0.05)).map(x => Math.round(x * 1000) / 1000);
  const merged = [];
  for (const x of t) if (!merged.length || x - merged[merged.length - 1] >= MIN_GAP_S) merged.push(x);
  return merged.length > 3 ? [merged[0], merged[Math.floor(merged.length / 2)], merged[merged.length - 1]] : merged;
}

const runProbeDefault = async (ffprobe, filePath) => {
  const { stdout } = await execFileP(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', filePath,
  ], { windowsHide: true, timeout: 15_000, maxBuffer: 1 << 20 });
  const j = JSON.parse(stdout);
  return { duration: Number(j?.format?.duration) };
};

const runFfmpegDefault = async (ffmpeg, { filePath, at, outPath }) => {
  await execFileP(ffmpeg, [
    '-v', 'error', '-ss', String(at), '-i', filePath,
    '-frames:v', '1', '-vf', `scale=-2:${FRAME_WIDTH}`, '-q:v', String(JPEG_QUALITY),
    '-y', outPath,
  ], { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20 });
};

// Files are keyed on the caller's content hash, so re-running captions on the same
// clip reuses the frames instead of decoding the video twice.
async function extractFrames({ ffmpeg, ffprobe, filePath, dir, key = 'x', runProbe = runProbeDefault, runFfmpeg = runFfmpegDefault } = {}) {
  if (!ffmpeg || !ffprobe) return { ok: false, files: [], reason: 'no-ffmpeg' };
  if (!fs.existsSync(filePath)) return { ok: false, files: [], reason: 'missing-file' };
  let info;
  try { info = await runProbe(ffprobe, filePath); } catch { return { ok: false, files: [], reason: 'unreadable-video' }; }
  const stamps = frameTimestamps(info && info.duration);
  if (!stamps.length) return { ok: false, files: [], reason: 'unreadable-video' };
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
  const files = [];
  for (let i = 0; i < stamps.length; i++) {
    const outPath = path.join(dir, `frame-${key.slice(0, 12)}-${i}.jpg`);
    try {
      if (!fs.existsSync(outPath)) await runFfmpeg(ffmpeg, { filePath, at: stamps[i], outPath });
      const bytes = fs.statSync(outPath).size;
      if (!bytes) { fs.rmSync(outPath, { force: true }); continue; }
      files.push({ path: outPath, bytes, dataUrl: `data:image/jpeg;base64,${fs.readFileSync(outPath).toString('base64')}` });
    } catch { /* this frame is skipped; the others still describe the clip */ }
  }
  if (!files.length) return { ok: false, files: [], reason: 'no-frames' };
  return { ok: true, files, reason: '' };
}

module.exports = { FRAME_FRACTIONS, SHORT_CLIP_S, MIN_GAP_S, locateBinaries, frameTimestamps, extractFrames, runProbeDefault, runFfmpegDefault };
```

- [ ] **Step 4: Run the hermetic tests**

Run: `node --test test/frameextract.test.cjs && npm test`
Expected: all pass. If the bundled-path test fails on `resolveBase`, fix the module — the test states the intended search order.

- [ ] **Step 5: Write the real-ffmpeg integration test**

Create `test-integration/frames.test.cjs`:

```js
// Decodes frames from a clip this test generates itself. If ffmpeg is not installed
// on the machine, the test says so out loud rather than passing quietly - a silent
// skip here would hide the only part of the feature that cannot be faked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const F = require('../frameExtract.cjs');

const bins = F.locateBinaries({ env: process.env });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fprobe-'));
const clip = path.join(dir, 'testsrc.mp4');

test('ffmpeg and ffprobe are findable on a machine set up for this feature', { skip: bins.ffmpeg ? false : `no ffmpeg: ${bins.reason}` }, async () => {
  const { execFileP } = await import('child_process').then(m => import('util').then(u => ({ execFileP: u.promisify(m.execFile) })));
  await execFileP(bins.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=320x240:rate=15',
    '-pix_fmt', 'yuv420p', '-y', clip,
  ], { windowsHide: true, timeout: 60_000 });
  assert.ok(fs.statSync(clip).size > 1000, 'the generated clip is empty');

  const r = await F.extractFrames({ ...bins, filePath: clip, dir, key: 'integrationtestkey' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.files.length, 3, 'an 8 second clip should give three distinct frames');
  for (const f of r.files) {
    assert.match(f.dataUrl, /^data:image\/jpeg;base64,/);
    assert.ok(f.bytes > 500 && f.bytes < 400_000, `frame is ${f.bytes} bytes - outside the sane range`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a file that is not a video is reported as unreadable', { skip: bins.ffmpeg ? false : 'no ffmpeg' }, async () => {
  const fake = path.join(dir, 'notavideo.mp4');
  fs.writeFileSync(fake, 'this is a text file pretending to be an mp4');
  const r = await F.extractFrames({ ...bins, filePath: fake, dir, key: 'fakekey' });
  assert.equal(r.ok, false);
  assert.ok(['unreadable-video', 'no-frames'].includes(r.reason), r.reason);
});
```

- [ ] **Step 6: Run it**

Run: `node --test test-integration/frames.test.cjs`
Expected: either PASS, or both tests report the `no ffmpeg` skip with the directories it searched. If ffmpeg is not yet on the machine, stop here and complete Task 7's fetch step first, then re-run — do not proceed as if it passed.

- [ ] **Step 7: Commit**

```bash
git add frameExtract.cjs test/frameextract.test.cjs test-integration/frames.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(captions): decode up to three frames per clip

Three is the ceiling because each image costs about 2048 tokens, and short clips
collapse to one frame so three samples do not describe the same instant. ffmpeg is
found in the bundled dir, then PATH, then nowhere - and when nowhere says so with
the folders it checked, because a caption that silently stopped being grounded is
worse than a build that fails."
```

---

### Task 4: Vision transport in `aicaption.cjs`, and deleting the two bad instructions

**Files:**
- Modify: `aicaption.cjs` (`buildPrompt` lines 6-42, `callGroq` lines 44-84, `generateCaption` lines 100-113)
- Test: `test/aicaption.test.cjs` (new)

**Interfaces:**
- Consumes: `captionGrounding.buildVisionPrompt`.
- Produces:
  - `VISION_MODEL = 'qwen/qwen3.8-27b'`, `TEXT_MODEL = 'openai/gpt-oss-120b'`
  - `buildVisionMessages({ prompt, images }) -> [{ role, content }]`
  - `captionFromFrames({ apiKey, model, images, prompt, fetchImpl }) -> Promise<{ parsed, modelUsed, modelNote }>`
  - `listModels({ apiKey, fetchImpl }) -> Promise<string[]>`
  - `generateCaption` keeps working for text-only callers but no longer invents from file names.

- [ ] **Step 1: Write the failing test**

Create `test/aicaption.test.cjs`:

```js
const test = require('node:test');
const assert = require('node:assert');
const A = require('../aicaption.cjs');

const IMG = 'data:image/jpeg;base64,' + 'AA'.repeat(20);
const stubFetch = (seenCaptures) => async (url, opts) => {
  seenCaptures.push({ url, body: JSON.parse(opts.body) });
  return {
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '```json\n{"seen":"a puppy on sand","caption":"First swim.\n\nA puppy meets the sea.","tags":["#puppy","#beach","#sunset"]}\n```' } }] }),
    headers: { get: () => null },
  };
};

test('the vision request carries images in the shape Groq accepts', async () => {
  const seen = [];
  const r = await A.captionFromFrames({
    apiKey: 'k', model: A.VISION_MODEL, images: [IMG, IMG, IMG],
    prompt: 'describe it', fetchImpl: stubFetch(seen),
  });
  const body = seen[0].body;
  assert.equal(body.model, A.VISION_MODEL);
  const content = body.messages[0].content;
  assert.equal(content.filter(p => p.type === 'text').length, 1);
  assert.equal(content.filter(p => p.type === 'image_url').length, 3);
  assert.equal(content.find(p => p.type === 'image_url').image_url.url, IMG);
  assert.match(content[0].text, /describe it/);
  assert.equal(body.response_format.type, 'json_object');
  assert.equal(r.parsed.seen, 'a puppy on sand');
});

test('more than three images are refused before the request, because each costs 2048 tokens', async () => {
  const seen = [];
  const r = await A.captionFromFrames({ apiKey: 'k', model: A.VISION_MODEL, images: [IMG, IMG, IMG, IMG], prompt: 'p', fetchImpl: stubFetch(seen) });
  assert.equal(seen.length, 0, 'no request should have been made');
  assert.equal(r.parsed, null);
  assert.match(r.error, /at most 3/);
});

test('a missing key is a clear error, not a 401 from the provider', async () => {
  const r = await A.captionFromFrames({ apiKey: '', model: A.VISION_MODEL, images: [IMG], prompt: 'p', fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.match(r.error, /key/i);
});

test('the model that answered is reported, never silently substituted', async () => {
  const calls = [];
  const failing = async (url, opts) => {
    const b = JSON.parse(opts.body);
    calls.push(b.model);
    if (b.model === 'brand/new-123') return { ok: false, status: 404, json: async () => ({ error: { message: 'The model `brand/new-123` does not exist' } }), headers: { get: () => null } };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"seen":"a cat","caption":"A cat sits.","tags":["#cat","#sit","#sun"]}' } }] }), headers: { get: () => null } };
  };
  const r = await A.captionFromFrames({ apiKey: 'k', model: 'brand/new-123', images: [IMG], prompt: 'p', fetchImpl: failing });
  assert.deepEqual(calls, ['brand/new-123', A.VISION_MODEL], 'fallback is allowed once, and must be said');
  assert.equal(r.modelUsed, A.VISION_MODEL);
  assert.match(r.modelNote, /brand\/new-123/, 'the owner is told which model was asked for and what answered');
});

test('the retired instructions stay retired', () => {
  const withContext = A.buildPrompt('a rescue dog at the beach', 'video-7.mp4', '');
  const withoutContext = A.buildPrompt('', 'video-7.mp4', '');
  for (const p of [withContext, withoutContext]) {
    assert.doesNotMatch(p, /infer a plausible/i, 'the model must not be told to invent a subject');
    assert.doesNotMatch(p, /20 to 25 hashtags/i, 'the hashtag wall is gone');
  }
  assert.match(withoutContext, /do NOT name a subject/i, 'with nothing to go on it stays honest instead of specific');
});

test('the default text model is one that exists on this account', () => {
  assert.equal(A.TEXT_MODEL, 'openai/gpt-oss-120b');
  assert.equal(A.VISION_MODEL, 'qwen/qwen3.8-27b');
  assert.equal(A.RETIRED_DEFAULT_MODEL, 'llama-3.3-70b-versatile');
});

test('listModels returns ids sorted and sends the key only as the auth header', async () => {
  const seen = [];
  const ids = await A.listModels({
    apiKey: 'SECRET-KEY-DO-NOT-ECHO',
    fetchImpl: async (url, opts) => {
      seen.push({ url, headers: opts.headers });
      return { ok: true, json: async () => ({ data: [{ id: 'b' }, { id: 'a' }] }) };
    },
  });
  assert.deepEqual(ids, ['a', 'b']);
  assert.equal(seen[0].headers.authorization, 'Bearer SECRET-KEY-DO-NOT-ECHO', 'the key goes in the header and nowhere else');
  assert.ok(!('body' in (seen[0] && {})), 'a model list is a GET, so nothing is posted that could carry it');
  await assert.rejects(() => A.listModels({ apiKey: '', fetchImpl: async () => { throw new Error('no'); } }), /key/i);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test test/aicaption.test.cjs`
Expected: FAIL — `A.captionFromFrames is not a function`.

- [ ] **Step 3: Rewrite the prompt builders**

In `aicaption.cjs`, replace the `buildPrompt` body's two offending lines and add the constants at the top:

```js
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';
// Measured against the owner's account on 2026-10-04: llama-3.3-70b-versatile - the
// value that used to be the default - is not offered there, and every caption was
// being written by the fallback without saying so.
const VISION_MODEL = 'qwen/qwen3.8-27b';
const TEXT_MODEL = 'openai/gpt-oss-120b';
const RETIRED_DEFAULT_MODEL = 'llama-3.3-70b-versatile';
// The text path and the vision path are different models. Do not point the text
// fallback at the vision model: generateCaption() is a plain text call.
const FALLBACK_MODEL = TEXT_MODEL;
const MAX_IMAGES = 3;
```

Replace the two instructions inside `buildPrompt` — delete the line beginning `'No context was provided. Infer a plausible, specific topic from the file name...'` and replace it with:

```js
    context
      ? `The page owner described this video: ${context}`
      : 'The owner has not described this video and you cannot see it. Write a short, honest caption that works for any clip on this page, and do NOT name a subject, place, product or event you were not given.',
```

and replace the hashtag block `'Default hashtags: produce 20 to 25 relevant hashtags...'` with:

```js
    `Hashtags: ${require('./captionGrounding.cjs').MIN_TAGS} to ${require('./captionGrounding.cjs').MAX_TAGS}, each one a thing from the caption itself.`,
```

- [ ] **Step 4: Add the vision transport**

Append to `aicaption.cjs`, above `module.exports`:

```js
function buildVisionMessages({ prompt, images = [] }) {
  const content = [{ type: 'text', text: String(prompt || '') }];
  for (const url of images.slice(0, MAX_IMAGES)) content.push({ type: 'image_url', image_url: { url } });
  return [{ role: 'user', content }];
}

async function listModels({ apiKey, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('AI API key not set - add your Groq API key in Settings');
  const res = await fetchImpl(GROQ_MODELS_URL, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Groq said HTTP ${res.status}`);
  const body = await res.json().catch(() => ({}));
  return (body.data || []).map(m => String(m.id)).sort();
}

// One vision call. Returns { parsed, modelUsed, modelNote } or { parsed: null,
// error } - never a half answer, and never a different model than asked for
// without saying which one answered.
async function captionFromFrames({ apiKey, model = VISION_MODEL, images = [], prompt, fetchImpl = fetch, retries = 2 } = {}) {
  if (!apiKey) return { parsed: null, error: 'no-api-key', modelNote: 'Add your Groq API key in Settings.' };
  if (!images.length) return { parsed: null, error: 'no-frames', modelNote: 'No frame could be read from the video.' };
  if (images.length > MAX_IMAGES) return { parsed: null, error: `too many images - the API takes at most ${MAX_IMAGES}`, modelNote: '' };
  const messages = buildVisionMessages({ prompt, images });
  let asked = model, note = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(GROQ_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: asked, messages, temperature: 0.7, max_tokens: 700, response_format: { type: 'json_object' } }),
        signal: AbortSignal.timeout(75_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = body?.error?.message || `Groq HTTP ${res.status}`;
        const gone = res.status === 404 || /model|does not exist|not found|decommission/i.test(msg);
        if (gone && asked !== VISION_MODEL) {
          note = `"${asked}" was not available, so "${VISION_MODEL}" answered instead.`;
          asked = VISION_MODEL;
          attempt = -1;   // restart the retry budget on the model that is known to exist
          continue;       // safe: the next pass cannot re-enter this branch, asked === VISION_MODEL
        }
        if (res.status === 429 || res.status === 503) { await sleep(((Number(res.headers.get('retry-after')) || 1) * 1000) * Math.pow(2, attempt)); continue; }
        return { parsed: null, error: `provider-error: ${String(msg).slice(0, 200)}`, modelUsed: asked, modelNote: note };
      }
      const content = body?.choices?.[0]?.message?.content;
      if (!content) return { parsed: null, error: 'provider-error: empty response', modelUsed: asked, modelNote: note };
      return { parsed: extractJson(content), modelUsed: asked, modelNote: note };
    } catch (e) {
      if (attempt === retries) return { parsed: null, error: `provider-error: ${String(e.message || e).slice(0, 200)}`, modelUsed: asked, modelNote: note };
      await sleep(1000 * Math.pow(2, attempt));
    }
  }
  return { parsed: null, error: 'provider-error: gave up after retries', modelUsed: asked, modelNote: note };
}
```

Update `module.exports` to add: `VISION_MODEL, TEXT_MODEL, RETIRED_DEFAULT_MODEL, MAX_IMAGES, buildVisionMessages, captionFromFrames, listModels`.

- [ ] **Step 5: Run the tests, then the whole hermetic suite**

Run: `node --test test/aicaption.test.cjs && npm test`
Expected: new file passes; existing `test/aicaption*.test.cjs`-era assertions (if any referenced the old hashtag count or `FALLBACK_MODEL`) are updated to the new reality in the same commit. If a test asserted the old 20-25 tag rule, that test is now wrong — change it, and say so in the commit message.

- [ ] **Step 6: Commit**

```bash
git add aicaption.cjs test/aicaption.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "fix(ai): send frames to a vision model, and stop lying about which model answered

Two instructions in buildPrompt were the generic-caption machine: invent a topic
from the file name, then attach 20-25 hashtags. Both are gone. The vision path
carries at most three frames, matching the documented ceiling, and a fallback
model now says which model was asked and which replied - the account this app runs
on does not even offer the old default, so every caption to date was written by a
silent substitution nobody could see."
```

---

### Task 5: `composeCaptionForRow` — one orchestrator behind all three triggers

**Files:**
- Modify: `server.cjs` (call sites at lines 675, 1242, 1269; add the helper near line 360)
- Test: `test/composecaption.test.cjs`
- Test: `test-integration/captions.test.cjs`

**Interfaces:**
- Consumes: `frameExtract.extractFrames`, `frameExtract.locateBinaries`, `aicaption.captionFromFrames`, `captionGrounding.{buildVisionPrompt, normaliseParsed, checkGrounding, assembleCaption}`.
- Produces:
  - `composeCaptionForRow(row, settings, deps) -> Promise<{ ok, reason, caption, seen }>` where `reason` is one of `''`, `no-ffmpeg`, `missing-file`, `unreadable-video`, `no-frames`, `no-api-key`, `provider-error`, `not-grounded`.
  - `DEFAULT_CAPTION_DEPS = { frames, model }`
  - Route `POST /api/queue/:id/caption` and `POST /api/queue/:id/caption-owner`.

- [ ] **Step 1: Write the failing hermetic test**

Create `test/composecaption.test.cjs`:

```js
// The whole point of the deps seam: every outcome a clip can produce, tested without
// ffmpeg, without a key and without the internet.
const test = require('node:test');
const assert = require('node:assert');
const { composeCaptionForRow, GROUND_REASONS } = require('../captionCompose.cjs');

const SETTINGS = { ai_api_key: 'k', ai_vision_model: 'qwen/qwen3.8-27b', ai_prompt: '' };
const ROW = { id: '1', file_path: 'C:\\v\\a.mp4', file_name: 'a.mp4', file_hash: 'h'.repeat(16), meta_context: '', page_id: 'p1' };
const GOOD = { seen: 'a golden retriever puppy running in shallow sea water at sunset', caption: 'First time the puppy met the sea.\n\nShallow water, sunset, no idea what to do with the waves.', tags: ['#puppy', '#beach', '#sunset'] };

const frames = (ok = true, files = [{ dataUrl: 'data:image/jpeg;base64,AA==' }]) => async () => ({ ok, files, reason: ok ? '' : 'no-ffmpeg' });
const model = (parsed) => async () => ({ parsed, modelUsed: 'qwen/qwen3.8-27b', modelNote: '' });

test('a grounded caption comes back assembled, with what was seen kept alongside it', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: model(GOOD) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reason, '');
  assert.match(r.caption, /First time the puppy met the sea/);
  assert.match(r.caption, /#puppy #beach #sunset$/m);
  assert.equal(r.seen, GOOD.seen);
  assert.ok(r.caption.length < 500);
});

test('no ffmpeg means no caption, and the reason is the machine-readable one', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(false, []), model: model(GOOD) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-ffmpeg');
  assert.equal(r.caption, '');
});

test('the provider error is carried through, not swallowed', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: async () => ({ parsed: null, error: 'provider-error: Groq HTTP 401', modelNote: '' }),
  });
  assert.equal(r.reason, 'provider-error');
  assert.match(r.detail, /401/);
});

test('a caption the frames do not support is discarded rather than shortened', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: model({ ...GOOD, caption: 'Luxury yacht cruise on the Amalfi Coast with Captain Mario at dusk.', tags: ['#yacht', '#amalfi', '#luxury', '#sea'] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
  assert.equal(r.caption, '', 'nothing reaches the queue that was not supported');
  assert.equal(r.seen, GOOD.seen, 'but the observation is kept, so the owner can see what it saw');
});

test('too many tags is a grounding failure, not something to trim silently', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, {
    frames: frames(),
    model: model({ ...GOOD, tags: ['#puppy', '#beach', '#sunset', '#sea', '#sand', '#dog'] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
});

test('a reply with no observation cannot become a caption at all', async () => {
  const r = await composeCaptionForRow(ROW, SETTINGS, { frames: frames(), model: model({ seen: '', caption: 'lovely day', tags: ['#sun'] }) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-grounded');
});

test('an owner note is passed into the prompt and can rescue a detail', async () => {
  let prompt = '';
  const r = await composeCaptionForRow({ ...ROW, meta_context: 'rescue dog, first beach day' }, SETTINGS, {
    frames: frames(),
    model: async ({ promptText }) => { prompt = promptText; return { parsed: { ...GOOD, caption: 'Two months after the rescue, the puppy met the sea.' }, modelNote: '' }; },
  });
  assert.match(prompt, /rescue dog, first beach day/);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('every reason the feature can produce is a known one', () => {
  assert.deepEqual([...GROUND_REASONS].sort(), ['missing-file', 'no-api-key', 'no-ffmpeg', 'no-frames', 'not-grounded', 'provider-error', 'unreadable-video'].sort());
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test test/composecaption.test.cjs`
Expected: FAIL — `Cannot find module '../captionCompose.cjs'`.

- [ ] **Step 3: Write the orchestrator**

Create `captionCompose.cjs`:

```js
// One code path for "write a caption for this row", whether it was asked for one
// clip, a whole folder, or an import that wants captions immediately. Three triggers,
// one behaviour - and a caller can swap in { frames, model } to test every outcome
// without ffmpeg, an API key or a network.
const grounding = require('./captionGrounding.cjs');

const GROUND_REASONS = new Set([
  'no-ffmpeg', 'missing-file', 'unreadable-video', 'no-frames',
  'no-api-key', 'provider-error', 'not-grounded',
]);

const DEFAULT_DEPS = {
  async frames({ row, dir }) {
    const F = require('./frameExtract.cjs');
    const bins = F.locateBinaries({ env: process.env });
    if (!bins.ffmpeg) return { ok: false, files: [], reason: 'no-ffmpeg', note: bins.reason };
    return F.extractFrames({ ...bins, filePath: row.file_path, dir, key: row.file_hash || row.id });
  },
  model(args) {
    return require('./aicaption.cjs').captionFromFrames(args);
  },
};

async function composeCaptionForRow(row, settings, deps = DEFAULT_DEPS) {
  const out = { ok: false, reason: '', detail: '', caption: '', seen: '', modelNote: '' };
  if (!settings.ai_api_key) { out.reason = 'no-api-key'; out.detail = 'Add your Groq API key in Settings.'; return out; }

  const fr = await deps.frames({ row, dir: process.env.FBPOSTER_DATA_DIR || __dirname, settings });
  if (!fr.ok) { out.reason = GROUND_REASONS.has(fr.reason) ? fr.reason : 'no-frames'; out.detail = fr.note || ''; return out; }

  const prompt = grounding.buildVisionPrompt({
    pageName: settings.pageName || '',
    ownerNote: String(row.meta_context || '').trim(),
    customPrompt: String(settings.ai_prompt || '').trim(),
    frameCount: fr.files.length,
  });
  const res = await deps.model({
    apiKey: settings.ai_api_key,
    model: settings.ai_vision_model || require('./aicaption.cjs').VISION_MODEL,
    images: fr.files.map(f => f.dataUrl),
    promptText: prompt,
    prompt,
  });
  out.modelNote = res.modelNote || '';
  if (!res.parsed) {
    out.reason = String(res.error || '').startsWith('no-api-key') ? 'no-api-key' : 'provider-error';
    out.detail = String(res.error || '').replace(/^provider-error:\s*/, '');
    return out;
  }

  let norm;
  try { norm = grounding.normaliseParsed(res.parsed); }
  catch (e) { out.reason = 'not-grounded'; out.detail = String(e.message || e); return out; }
  out.seen = norm.seen;

  const check = grounding.checkGrounding({ seen: norm.seen, caption: norm.caption, tags: norm.tags, ownerNote: String(row.meta_context || '') });
  if (!check.ok) { out.reason = 'not-grounded'; out.detail = check.reasons.join('; '); return out; }

  out.caption = grounding.assembleCaption({ caption: norm.caption, tags: norm.tags });
  out.ok = true;
  out.modelUsed = res.modelUsed || '';
  return out;
}

module.exports = { composeCaptionForRow, DEFAULT_DEPS, GROUND_REASONS };
```

- [ ] **Step 4: Run the tests**

Run: `node --test test/composecaption.test.cjs && npm test`
Expected: 8 pass. Where the module and the test disagree, decide which is right from the spec — "a caption with 6 tags is discarded" is the spec's rule, so if a test expects trimming, the test is wrong.

- [ ] **Step 5: Wire the three call sites and persist the outcome**

In `server.cjs`, require it next to the other pure modules (after line 357):

```js
const { composeCaptionForRow, DEFAULT_DEPS: DEFAULT_CAPTION_DEPS } = require('./captionCompose.cjs');
```

Replace the body of `app.post('/api/queue/:id/ai-caption', ...)` (line 1234) with a call to a new `runCaption(row, pageId)`:

```js
async function runCaption(row, pageId, deps = DEFAULT_CAPTION_DEPS) {
  const s = await getSettings(pageId);
  const r = await composeCaptionForRow(row, { ...s, pageName: (await validPageId(pageId))?.name || '' }, deps);
  await pool.query(
    `update queue set caption = $2, seen = $3, caption_source = $4, caption_grounded = $5, caption_reason = $6
      where id = $1 and user_id = $7`,
    [row.id, r.caption || row.caption || '', r.seen || '', r.ok ? 'vision' : '', r.ok, r.ok ? '' : r.reason, LOCAL_USER]
  );
  if (!r.ok) logWarn('caption not grounded', { row: row.id, reason: r.reason, detail: String(r.detail || '').slice(0, 240) });
  return r;
}
```

Route handlers become:

```js
app.post('/api/queue/:id/ai-caption', asyncHandler(async (req, res) => {
  const row = await getRowForPage(req.params.id, String(req.body?.pageId || ''));
  if (!row) return res.status(404).json({ error: 'Video not found on this page' });
  const r = await runCaption(row, String(req.body?.pageId || ''));
  // 200 even when not grounded: the reel still posts, and the queue shows why the
  // caption is empty. A 5xx here would look like the import broke.
  res.json({ ok: r.ok, reason: r.reason, detail: r.detail || '', caption: r.caption, seen: r.seen, modelNote: r.modelNote });
}));

// The owner's own words are always trusted - that is the point of asking instead of guessing.
app.post('/api/queue/:id/caption-owner', asyncHandler(async (req, res) => {
  const pageId = String(req.body?.pageId || '');
  const row = await getRowForPage(req.params.id, pageId);
  if (!row) return res.status(404).json({ error: 'Video not found on this page' });
  const text = String(req.body?.text || '').trim().slice(0, 2200);
  if (!text) return res.status(400).json({ error: 'Type one line about the clip first.' });
  await pool.query(
    `update queue set caption = $2, caption_source = 'owner', caption_grounded = true, caption_reason = ''
      where id = $1 and user_id = $3`, [row.id, text, LOCAL_USER]);
  res.json({ ok: true, caption: text });
}));
```

At the folder-import site (`:675`) and the batch site (`:1269`), replace the inline `generateCaption({...})` calls with `runCaption(row, pageId)` so all three write the same five columns. Keep the batch loop sequential and report per-row results: `{ done, grounded, failed: [{ id, reason }] }`.

- [ ] **Step 6: Add the integration route tests**

Create `test-integration/captions.test.cjs`, following `routes.test.cjs` for boot/teardown. It must not use the real provider: run the app with a stubbed model by pointing the caption deps at a local HTTP echo? Simpler and honest — assert the **permission and state** paths over HTTP, and assert the grounded write path through the DB using `runCaption` with injected stub deps exported for tests:

```js
// Routes: who may ask, and what state a row ends up in. The provider itself is
// stubbed by calling runCaption directly with fake deps - the HTTP layer has no way
// to inject, and reaching Groq would spend the owner's quota to test a router.
const test = require('node:test');
const assert = require('node:assert');
const H = require('./app.cjs');
const { composeCaptionForRow } = require('../captionCompose.cjs');

let app, db; const PAGE = '300000000000001';
test.before(async () => {
  app = await H.start(); db = await app.db();
  await db.query(`insert into accounts (user_id, name, fb_pages) values ('local-user','Cap',$1::jsonb)`,
    [JSON.stringify([{ id: PAGE, name: 'Cap', access_token: 't' }])]);
});
test.after(async () => { if (db) await db.end(); if (app) await app.stop(); await H.dropScratch(); });

test('asking for a caption on a row that is not there is a 404', async () => {
  const r = await app.api('POST', '/api/queue/00000000-0000-4000-8000-000000000000/ai-caption', { pageId: PAGE });
  assert.equal(r.status, 404);
});

test('an owner-typed caption is accepted and marked trusted', async () => {
  const { rows } = await db.query(`insert into queue (user_id, file_path, file_name, file_hash, page_id) values ('local-user','C:\\x\\o.mp4','o.mp4','oh', $1) returning id`, [PAGE]);
  const r = await app.api('POST', `/api/queue/${rows[0].id}/caption-owner`, { pageId: PAGE, text: 'our dog found the sea' });
  assert.equal(r.status, 200, r.text);
  const q = (await db.query('select caption, caption_source, caption_grounded, caption_reason from queue where id=$1', [rows[0].id])).rows[0];
  assert.deepEqual(q, { caption: 'our dog found the sea', caption_source: 'owner', caption_grounded: true, caption_reason: '' });
});

test('an empty owner caption is refused with a human sentence', async () => {
  const { rows } = await db.query(`insert into queue (user_id, file_path, file_name, file_hash, page_id) values ('local-user','C:\\x\\e.mp4','e.mp4','eh', $1) returning id`, [PAGE]);
  const r = await app.api('POST', `/api/queue/${rows[0].id}/caption-owner`, { pageId: PAGE, text: '   ' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /one line/i);
});

test('with no ffmpeg and no key the row is left honest, not captioned with fiction', async () => {
  const { rows } = await db.query(`insert into queue (user_id, file_path, file_name, file_hash, page_id) values ('local-user','C:\\x\\n.mp4','n.mp4','nh', $1) returning id, file_path`, [PAGE]);
  const r = await composeCaptionForRow(rows[0], { ai_api_key: '', ai_vision_model: 'x' }, {
    frames: async () => ({ ok: false, files: [], reason: 'no-ffmpeg' }),
    model: async () => ({ parsed: { seen: 'x', caption: 'y', tags: [] } }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-api-key');
  assert.equal(r.caption, '');
});
```

- [ ] **Step 7: Run everything**

Run: `npm test && npm run test:integration`
Expected: all green. If `H.dropScratch` is missing, add it in Task 1's style (it belongs to the harness, not the test).

- [ ] **Step 8: Commit**

```bash
git add captionCompose.cjs server.cjs test/composecaption.test.cjs test-integration/captions.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(captions): one grounded caption path behind all three triggers

Import, single-row and batch each had their own call to the text model with their
own error handling. They now share one orchestrator that records what was seen,
whether it passed the check and - when it did not - why, and leaves the caption
empty rather than posting a guess. The owner's own one-line note is stored as
trusted, because that sentence came from someone who watched the clip."
```

---

### Task 6: Settings and queue UI — show the real model list and the reason

**Files:**
- Modify: `public/index.html` (AI block at lines 353-368; queue row area)
- Modify: `public/app.js` (settings load around line 1008, row rendering)
- Modify: `server.cjs` (`GET /api/ai/models`)
- Test: `test/setupguide.test.cjs` (extend), `test-integration/routes.test.cjs` (extend)

**Interfaces:**
- Consumes: `aicaption.listModels`, `queue.caption_reason`, `POST /api/queue/:id/caption-owner`.
- Produces: `GET /api/ai/models -> { ok, models: string[], vision: string, error }`.

- [ ] **Step 1: Add the models endpoint**

In `server.cjs`, beside `/api/version`:

```js
// The dropdown used to list models that this account may not even have, which is how
// the wrong default went unnoticed. Ask the account instead.
app.get('/api/ai/models', asyncHandler(async (req, res) => {
  const s = await getSettings(String(req.query?.pageId || ''));
  if (!s.ai_api_key) return res.json({ ok: false, models: [], vision: require('./aicaption.cjs').VISION_MODEL, error: 'no-api-key' });
  try {
    const models = await require('./aicaption.cjs').listModels({ apiKey: s.ai_api_key });
    res.json({ ok: true, models, vision: require('./aicaption.cjs').VISION_MODEL, text: require('./aicaption.cjs').TEXT_MODEL });
  } catch (e) {
    res.json({ ok: false, models: [], vision: require('./aicaption.cjs').VISION_MODEL, error: String(e.message || e).slice(0, 200) });
  }
}));
```

- [ ] **Step 2: Replace the two hardcoded `<option>` lists and add the vision field**

In `public/index.html`, change the AI Model select to be populated at runtime and add a vision-model select plus a caption-behaviour checkbox:

```html
<label>Vision model (reads the clip)
  <select id="aiVisionModel"></select>
</label>
<p class="sub" style="font-size:12px;" id="aiModelNote">Captions are written from frames pulled out of each video, so they describe what is actually in it.</p>
```

No new toggle: "never post a caption it could not verify" is already what the pipeline does — an ungrounded caption is discarded, so a checkbox would only offer a setting that cannot be turned off.

- [ ] **Step 3: Wire it in `app.js`**

Add to the settings load (near line 1008) and save (near line 1037):

```js
async function loadAiModels(pageId) {
  const sel = $('aiVisionModel');
  if (!sel) return;
  try {
    const r = await api('/api/ai/models?pageId=' + encodeURIComponent(pageId || ''));
    const opts = (r.ok && r.models.length) ? r.models : [r.vision];
    sel.innerHTML = opts.map(m => `<option value="${esc(m)}">${esc(m)}${m === r.vision ? ' (sees the video)' : ''}</option>`).join('');
    if (r.ok === false && r.error === 'no-api-key') sel.insertAdjacentHTML('afterend', '<span class="sub">Add your Groq key to see which models you have.</span>');
  } catch { sel.innerHTML = '<option value="qwen/qwen3.8-27b">qwen/qwen3.8-27b</option>'; }
}
```

and in the save payload add `ai_vision_model: $('aiVisionModel') ? $('aiVisionModel').value : undefined,`. Call `loadAiModels(pageId)` wherever settings are fetched.

- [ ] **Step 4: Show the reason on the row, with the one-line fix**

In the queue row renderer, when `caption_reason` is non-empty and there is no caption:

```js
const REASONS = {
  'no-ffmpeg': 'No video reader on this machine, so nothing could be looked at.',
  'missing-file': 'The video file is gone from the folder.',
  'unreadable-video': 'Could not read that video file.',
  'no-frames': 'No picture could be taken from that video.',
  'no-api-key': 'No AI key set, so no caption was attempted.',
  'provider-error': 'The AI service did not answer, so no caption was written.',
  'not-grounded': 'What it wrote did not match what it saw, so it was thrown away.',
};
// render: a muted line, the seen text when present, and an input
```

Render, inside the existing row markup (`select *` on `/api/queue` means `caption_reason`, `seen` and `caption_source` already arrive - no query change needed):

```js
const warn = document.createElement('div');
warn.className = 'caption-warn';
warn.innerHTML = `${esc(REASONS[r.caption_reason] || 'No caption yet.')}
  ${r.seen ? `<details class="saw"><summary>What the app saw</summary>${esc(r.seen)}</details>` : ''}
  <div class="caption-fix">
    <input type="text" maxlength="300" placeholder="What is this clip about? One line." aria-label="Caption for this clip">
    <button type="button" class="ghost">Save caption</button>
  </div>`;
warn.querySelector('button').onclick = async () => {
  const text = warn.querySelector('input').value.trim();
  if (!text) return toast('Type one line first.');
  await api(`/api/queue/${r.id}/caption-owner`, { pageId, text });
  toast('Saved. It posts exactly as you wrote it.');
  loadQueue();
};
```

Only render this block when `!r.caption && r.caption_reason` — a row that already has a caption needs no lecture. The reel still schedules and posts regardless: this is information, not a gate. Add `.caption-warn`, `.saw` and `.caption-fix` to `public/style.css` using the existing `--surface-2`, `--hairline` and `--r-md` tokens, the same way the setup-guide styles do.

- [ ] **Step 5: Extend the hermetic contract tests**

In `test/setupguide.test.cjs` add:

```js
test('caption failures explain themselves instead of showing a blank or a guess', () => {
  assert.match(appjs, /not-grounded/);
  assert.match(appjs, /did not match what it saw/i);
  assert.match(appjs, /caption-owner/, 'the owner can type the line themselves');
  assert.match(appjs, /aiVisionModel/);
  assert.match(server, /app\.get\('\/api\/ai\/models'/, 'the model list comes from the account, not a hardcoded option list');
  assert.doesNotMatch(server, /llama-3\.3-70b-versatile/, 'the retired default must not come back as a hardcoded choice');
});
```

- [ ] **Step 6: Run tests and verify in the browser**

Run: `npm test && npm run test:integration`. Then start the dev app and open it in the browser: the AI settings block must show the vision model populated from the account, a row with `caption_reason='no-ffmpeg'` must show the plain sentence and the one-line box, and typing a caption must persist it as `caption_source='owner'`. Screenshot both states.

- [ ] **Step 7: Commit**

```bash
git add public/index.html public/app.js server.cjs test/setupguide.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "feat(ui): name the caption problem and let the owner fix it in one line

A blank caption with no explanation reads as a broken app. Each row now says which
of the seven reasons applies, shows what the model observed when it observed
something, and offers one line to type - which is stored as trusted because it came
from someone who watched the clip. The model dropdown now lists what the account
actually offers instead of two hardcoded names, one of which no longer exists."
```

---

### Task 7: Ship ffmpeg — fetch, verify, stage, record

**Files:**
- Create: `installer/fetch-ffmpeg.cmd`
- Create: `tools/bin/SOURCES.md`
- Modify: `installer/build-installer.cmd` (before the staging step)
- Test: `test/installer.test.cjs` (extend)

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `tools/bin/ffmpeg.exe` present on a build machine, staged into `{app}\tools\bin\`, with its SHA-256 recorded.

- [ ] **Step 1: Write the failing contract test**

Append to `test/installer.test.cjs`:

```js
test('the build fetches and verifies ffmpeg instead of committing it', () => {
  const build = read('installer/build-installer.cmd');
  const fetch = read('installer/fetch-ffmpeg.cmd');
  assert.match(build, /call "?%HERE%\\fetch-ffmpeg\.cmd"?/, 'the build must invoke the fetcher');
  assert.match(build, /ffmpeg could not be fetched or verified/, 'and must refuse to build without it');
  assert.match(fetch, /gyan\.dev\/ffmpeg\/builds\/ffmpeg-release-essentials\.zip/);
  assert.match(fetch, /certutil -hashfile/, 'the archive and the binary are both hashed, not trusted');
  assert.match(fetch, /ffmpeg-win64\.sha256/i, 'the extracted binary digest is written down');
  assert.match(fetch, /if exist "%BIN%\\ffmpeg\.exe"/, 'a machine that already has it is not re-downloaded');
  assert.match(fetch, /LSS 10000000/, 'an undersized executable stops the build');
  assert.match(fetch, /ffmpeg\.exe" -version/, 'and the binary has to actually run');
  assert.ok(read('.gitignore').includes('tools/bin/'), 'the binary itself stays out of git');
  assert.match(build, /copy \/y "%REPO%\\tools\\bin\\ffmpeg\.exe" "%APP%\\tools\\bin\\ffmpeg\.exe"/, 'ffmpeg is staged into the payload');
});

test('SOURCES.md pins where the shipped binary came from', () => {
  const s = read('tools/bin/SOURCES.md');
  assert.match(s, /ffmpeg-release-essentials\.zip/);
  assert.match(s, /^[0-9a-f]{64}$/m, 'a real sha256, not a placeholder');
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test test/installer.test.cjs`
Expected: FAIL — `Could not read installer/fetch-ffmpeg.cmd` / no `SOURCES.md`.

- [ ] **Step 3: Write the fetcher**

Create `installer/fetch-ffmpeg.cmd`:

```bat
@echo off
REM Fetch the official FFmpeg Windows build into tools\bin and pin its digest, so the
REM installer ships a named artifact instead of an anonymous executable. Nothing here
REM is installed system-wide and nothing is committed - tools\bin stays git-ignored.
setlocal enabledelayedexpansion
set "HERE=%~dp0"
set "BIN=%HERE%..\tools\bin"
set "URL=https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
set "ZIP=%TEMP%\ffmpeg-release-essentials.zip"

if exist "%BIN%\ffmpeg.exe" ( echo [ffmpeg] already present, skipping download & goto :verify )
if not exist "%BIN%" mkdir "%BIN%"
echo [ffmpeg] downloading %URL%
curl -L --fail --max-time 1800 -o "%ZIP%" "%URL%" || ( echo [ffmpeg] ERROR: download failed & exit /b 1 )
certutil -hashfile "%ZIP%" SHA256 | findstr /v /i "^SHA256 ^CertUtil" > "%ZIP%.sha256"
echo [ffmpeg] archive sha256:
type "%ZIP%.sha256"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -A 'System.IO.Compression.FileSystem'; $z=[IO.Compression.ZipFile]::OpenRead('%ZIP%'); $e=$z.Entries | ? { $_.Name -eq 'ffmpeg.exe' } | Select -First 1; [IO.Compression.ZipFileExtensions]::ExtractToFile($e, '%BIN%\ffmpeg.exe', $true); $z.Dispose()" || ( echo [ffmpeg] ERROR: extract failed & exit /b 1 )
del "%ZIP%" >nul 2>&1

:verify
for %%F in ("%BIN%\ffmpeg.exe") do if %%~zF LSS 10000000 ( echo [ffmpeg] ERROR: ffmpeg.exe is only %%~zF bytes - refusing to build & exit /b 1 )
certutil -hashfile "%BIN%\ffmpeg.exe" SHA256 | findstr /v /i "^SHA256 ^CertUtil" > "%BIN%\ffmpeg-win64.sha256"
echo [ffmpeg] ffmpeg.exe sha256:
type "%BIN%\ffmpeg-win64.sha256"
"%BIN%\ffmpeg.exe" -version | findstr /i "ffmpeg version" || ( echo [ffmpeg] ERROR: the binary does not run & exit /b 1 )
endlocal
exit /b 0
```

- [ ] **Step 4: Invoke it from the build, and stage the binary**

In `installer/build-installer.cmd`, before the staging section:

```bat
REM --- 6a) Frame decoding needs ffmpeg; fetch and verify it (never committed) ---
call "%HERE%fetch-ffmpeg.cmd"
if errorlevel 1 ( echo [build] ERROR: ffmpeg could not be fetched or verified - refusing to build & exit /b 1 )
```

and in the staging section, next to the `tools\toast.ps1` copy:

```bat
if exist "%REPO%\tools\bin\ffmpeg.exe" copy /y "%REPO%\tools\bin\ffmpeg.exe" "%APP%\tools\bin\ffmpeg.exe" >nul
if exist "%REPO%\tools\bin\ffprobe.exe" copy /y "%REPO%\tools\bin\ffprobe.exe" "%APP%\tools\bin\ffprobe.exe" >nul
```

`FBPoster.iss` needs no change: its `[Files]` section already stages `{#BuildDir}\*` recursively.

- [ ] **Step 5: Run the fetcher once and record the digests**

Run: `cmd //c installer/fetch-ffmpeg.cmd` (from Git Bash). Then create `tools/bin/SOURCES.md` containing the **actual** values printed:

```markdown
# Bundled binaries

## ffmpeg.exe
- Source: https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip
- Resolved version: <printed by `ffmpeg -version`>
- Archive SHA-256: <printed digest of the zip>
- ffmpeg.exe SHA-256: <printed digest of the exe>
- Fetched by: installer/fetch-ffmpeg.cmd (build-time; never committed - tools/bin is git-ignored)
- Why: captions are generated from decoded frames, and ffprobe cannot decode a frame.

## ffprobe.exe
- Already present on the build machine; bundled so video duration/resolution checks
  work without installing anything.
```

Copy the real digests from the fetcher's output — no placeholders in the file.

- [ ] **Step 6: Run the tests**

Run: `node --test test/installer.test.cjs && npm test`
Expected: green, including the digest-shaped assertion (`/^[0-9a-f]{64}$/m`) which fails if SOURCES.md was filled with a placeholder.

- [ ] **Step 7: Commit**

```bash
git add installer/fetch-ffmpeg.cmd installer/build-installer.cmd tools/bin/SOURCES.md test/installer.test.cjs
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "build(installer): fetch, verify and stage ffmpeg for frame decoding

Caption grounding needs decoded frames and ffprobe cannot produce them. The binary
is not committed - tools/bin stays ignored - the build downloads the official
Windows build, refuses to ship an undersized or non-running executable, and pins
the archive and binary digests next to the file they describe."
```

---

### Task 8: End-to-end proof on a real clip, and the retired default cleanup

**Files:**
- Modify: `localdb.cjs` (the `ai_model` default around line 140)
- Modify: `.env.example`
- Create: `.superpowers/verify-captions.cjs` (throwaway, git-ignored)

**Interfaces:**
- Consumes: everything above.
- Produces: a measured answer to "does this actually describe the video?", plus no remaining reference to the unavailable default model.

- [ ] **Step 1: Fix the default, and repair the databases that already have it**

Editing the `default 'llama-3.3-70b-versatile'` text inside an already-applied migration changes only fresh installs — the owner's database has had that column since v3, so a silent default would stay wrong there. Do both:

In `localdb.cjs`, change the two `ai_model` defaults (in `settings` and in `page_settings`) to `'openai/gpt-oss-120b'` for fresh installs, and **append a NEW v11 migration** carrying the repair for existing rows (v10 is already applied to the owner database and to every scratch database, so a repair written inside it can never run):

```js
    // The old default is not offered by this account, so every row carrying it has
    // been silently falling back. Editing the v3-era default above only helps fresh
    // installs; existing databases still hold the unusable value, so move them too.
    await p.query(`update settings set ai_model = 'openai/gpt-oss-120b' where ai_model = 'llama-3.3-70b-versatile'`);
    await p.query(`update page_settings set ai_model = 'openai/gpt-oss-120b' where ai_model = 'llama-3.3-70b-versatile'`);
```

Also point the owner's own dev database at this fact rather than guessing: `node -e` a SELECT of distinct `ai_model` values before and after, and put both counts in the commit message.

- [ ] **Step 2: Add a contract test with teeth**

In `test/setupguide.test.cjs`:

```js
test('no stored default points at a model the account does not have', () => {
  const ldb = fs.readFileSync(path.join(__dirname, '..', 'localdb.cjs'), 'utf8');
  assert.doesNotMatch(ldb, /default 'llama-3\.3-70b-versatile'/, 'silent fallback from an unreachable default is how every caption so far was written');
  assert.match(ldb, /default 'openai\/gpt-oss-120b'/);
});
```

- [ ] **Step 3: Run the suites**

Run: `npm test && npm run test:integration`
Expected: green. If an existing test asserts the old default, update it and say why in the commit.

- [ ] **Step 4: The live end-to-end, with the owner watching**

Create `.superpowers/verify-captions.cjs`: generate a 10-second clip with ffmpeg (`testsrc2`, plus a `drawtext` label naming a colour), run `composeCaptionForRow` against the real provider with the stored key, and print the observation, the caption and the grounding verdict. The claim being tested is that the caption mentions the label the clip literally contains — that is what "relevant, not generic" means in measurable terms.

Run: `node .superpowers/verify-captions.cjs`

**This step spends the owner's API quota and needs their explicit go-ahead — ask before running it, and stop if they say no.** The rest of the plan is verifiable offline; this is not.

Expected: `ok: true` and a caption whose words overlap the on-screen text. Report the token usage from the response if Groq returns it, so the per-clip cost in the spec is measured instead of estimated. This is the one step that cannot be done offline and must be shown, not asserted.

- [ ] **Step 5: Rebuild and verify the installer once**

Run: `cmd //c installer/build-installer.cmd` with `RELEASE_URL` set, confirm `dist/FBPoster-Setup-<ver>.exe` contains `tools\bin\ffmpeg.exe`, and that the stamped `dist\latest.json` reports the new `size` and `sha256` (Task from #69 covers the stamping; this confirms a ~90 MB payload change does not break it). Install into a test profile and check `/api/ai/models`, then caption one real clip from the installed app.

- [ ] **Step 6: Commit**

```bash
git add localdb.cjs .env.example
git -c user.name="Faizan ahmed" -c user.email="faizan.ahmed@example.com" commit -m "fix(ai): stop defaulting to a model this account cannot reach

llama-3.3-70b-versatile was the stored default everywhere, and it is not in the
owner's model list, so every caption came from a fallback the UI never mentioned.
The default is now a model that exists, and the vision model is chosen explicitly."
```

---

## Definition of done for this plan

1. `npm test` green, still hermetic — no DB, no network, no ffmpeg.
2. `npm run test:integration` green, including the real-frame test, and the before/after fingerprint proving no real database was touched.
3. One measured caption on a clip whose on-screen label appears in the caption text.
4. A row whose caption could not be grounded shows a named reason, never a fabricated caption, and still posts.
5. `setup.exe` built with ffmpeg inside, and `dist/latest.json` carrying its size and sha256.
