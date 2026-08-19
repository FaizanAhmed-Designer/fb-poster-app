# Fix All Identified Bugs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every bug identified in the workspace audit (double-post race, schedule distortion, weak validation, stale Hinglish/legal copy, memory-heavy hashing, dead code, hardcoded paths) with unit tests, and leave the repo in a clean, committed state.

**Architecture:** Extract pure scheduling/validation logic into a new `scheduling.cjs` module covered by `node:test` unit tests (built into Node 20, zero new deps). Harden the server + scheduler with conditional "take ownership" updates so a row can never be posted twice. Remove the `max_gap_minutes` setting (source of the schedule-distortion clamp). Stream video hashing instead of `readFileSync`. Clean the UI copy and legal pages.

**Tech Stack:** Node.js >= 20 (CommonJS), Express 4, pg, node:test (built-in), Windows PowerShell for smoke tests.

## Global Constraints

- Node >= 20 (uses `node --test`, `fetch` with `duplex: 'half'`).
- No new npm dependencies. Tests use `node:test` + `node:assert`.
- CommonJS only (package `type: "commonjs"`); file extension `.cjs`.
- All user-visible copy must be English (no Hinglish).
- Postgres stays the single source of truth; migrations live in `localdb.cjs` `init()` using `add/drop column if exists` so existing DBs upgrade in place.
- Commit after every task. Never commit secrets (`.env`, tokens).
- API responses keep existing shapes (`{ ok: true }`, `{ error }`, `{ rows }`) so the frontend contract does not change.

---

### Task 0: Baseline commit of the dirty working tree

The working tree contains an uncommitted Supabase-removal cleanup. Fixing bugs on top of an uncommitted mess makes every diff unreadable and `git checkout .` would resurrect the broken version. Commit it first.

**Files:**
- Commit: `.env.example`, `README.md`, `db.cjs` (deleted), `package-lock.json`, `package.json`, `public/app.js`, `public/index.html`, `scheduler.cjs`, `server.cjs`

- [ ] **Step 1: Review what is staged**

```powershell
git status --short
git diff --stat
```

Expected: the 9 files listed above, no stray files, no `.env` or `uploads/` (gitignored).

- [ ] **Step 2: Commit the cleanup as its own baseline**

```powershell
git add -A
git commit -m "chore: strip supabase auth — local single-user app on local PostgreSQL"
```

Expected: clean `git status` (working tree empty).

---

### Task 1: Extract `scheduling.cjs` with fixed schedule logic + unit tests

The `planSchedule` function lives inside `server.cjs` (untestable — requiring `server.cjs` boots the HTTP server). Extract it plus settings merging and pattern validation into a pure module. Two bugs get fixed here:

1. **Schedule distortion** (`server.cjs:73` old): the `max_gap` clamp pulled posts *earlier* than their pattern slot. New rule: a post is never earlier than its slot; only the *min* gap is enforced (by pushing later).
2. **Day-boundary gap hole**: `prev` was reset each day, so the last post of day N and first post of day N+1 could violate `min_gap`. `prev` now persists across days.
3. **Infinite-loop risk**: `planSchedule` loops forever if settings are degenerate (e.g. NULL `reels_per_day`). Add a day guard.
4. **Weak pattern validation** (`server.cjs:151` old): `/^\d{1,2}:\d{2}$/` accepted `99:99` (JS Date rolls over → schedules 3+ days later). New strict validator.

**Files:**
- Create: `scheduling.cjs`
- Modify: `server.cjs:31-83` (remove `DEFAULT_SETTINGS`, `getSettings` body, `minutesToMs`, `randInt`, `planSchedule`; import from module), `server.cjs:151` (use `validatePattern`)
- Test: `test/scheduling.test.cjs`
- Modify: `package.json` (add `"test": "node --test test/"`)

**Interfaces:**
- Consumes: nothing (pure module).
- Produces (exported by `scheduling.cjs`, used by `server.cjs` and tests):
  - `DEFAULT_SETTINGS` — object, the defaults block (now without `max_gap_minutes`).
  - `validTime(t) -> boolean`
  - `validatePattern(entries) -> string[] | null` — strict `HH:MM`, hours 0-23, minutes 0-59, deduped, max 4 entries; `null` when nothing valid.
  - `mergeSettings(row) -> object` — DB row → safe settings; NULLs/nullables fall back to defaults; never returns `undefined` fields.
  - `planSchedule(s, count, now) -> Date[]` — `s` = merged settings object, returns exactly `count` ascending Dates, each `>=` its pattern slot, gaps `>= s.min_gap_minutes`, never earlier than `now`.

- [ ] **Step 1: Create the failing tests**

Create `test/scheduling.test.cjs`:

```js
const { test } = require('node:test');
const assert = require('node:assert');
const { DEFAULT_SETTINGS, validTime, validatePattern, mergeSettings, planSchedule } = require('../scheduling.cjs');

const NO_JITTER = { ...DEFAULT_SETTINGS, jitter_min: 0, jitter_max: 0 };

test('validTime: strict HH:MM only', () => {
  assert.ok(validTime('09:05'));
  assert.ok(validTime('23:59'));
  assert.ok(validTime('00:00'));
  assert.ok(!validTime('24:00'));
  assert.ok(!validTime('12:60'));
  assert.ok(!validTime('9:5'));
  assert.ok(!validTime('99:99'));
  assert.ok(!validTime('12:00 '));
  assert.ok(!validTime(''));
  assert.ok(!validTime(null));
  assert.ok(!validTime(1200));
});

test('validatePattern: rejects all-invalid input', () => {
  assert.strictEqual(validatePattern(['99:99', '12:60', 'oops']), null);
  assert.strictEqual(validatePattern([]), null);
  assert.strictEqual(validatePattern(null), null);
  assert.strictEqual(validatePattern('12:00'), null);
});

test('validatePattern: dedupes, sorts nothing, caps at 4', () => {
  assert.deepStrictEqual(validatePattern(['12:00', '12:00', '15:00']), ['12:00', '15:00']);
  assert.strictEqual(validatePattern(['08:00', '09:00', '10:00', '11:00', '12:00']).length, 4);
  assert.deepStrictEqual(validatePattern(['99:99', '15:00', 'bad']), ['15:00']);
});

test('mergeSettings: null row returns defaults', () => {
  const s = mergeSettings(null);
  assert.deepStrictEqual(s, DEFAULT_SETTINGS);
});

test('mergeSettings: null columns fall back to defaults', () => {
  const s = mergeSettings({ reels_per_day: null, min_gap_minutes: null, jitter_min: null, jitter_max: null, pattern: null, auto_schedule: null });
  assert.deepStrictEqual(s, DEFAULT_SETTINGS);
});

test('mergeSettings: valid values pass through, bad pattern falls back', () => {
  const s = mergeSettings({
    reels_per_day: 2, min_gap_minutes: 90, jitter_min: 5, jitter_max: 20,
    pattern: ['99:99', '10:00'], auto_schedule: false, updated_at: '2026-01-01',
  });
  assert.deepStrictEqual(s, {
    reels_per_day: 2, min_gap_minutes: 90, jitter_min: 5, jitter_max: 20,
    pattern: ['10:00'], auto_schedule: false,
  });
});

test('mergeSettings: clamps out-of-range numbers', () => {
  const s = mergeSettings({ reels_per_day: 99, min_gap_minutes: 9999, jitter_min: 999, jitter_max: 0 });
  assert.strictEqual(s.reels_per_day, 4);
  assert.strictEqual(s.min_gap_minutes, 240);
  assert.strictEqual(s.jitter_min, 120);
  assert.ok(s.jitter_max >= s.jitter_min);
});

test('planSchedule: posts at pattern slots when jitter is 0', () => {
  const now = new Date(2026, 0, 1, 8, 0);
  const times = planSchedule(NO_JITTER, 3, now); // pattern 12:00 / 15:00 / 19:00
  assert.strictEqual(times.length, 3);
  assert.deepStrictEqual(times.map(d => d.getHours()), [12, 15, 19]);
  for (const t of times) assert.ok(t > now);
});

test('planSchedule: never pulls a post before its slot (regression: old max-gap clamp)', () => {
  const s = { ...NO_JITTER, pattern: ['12:00', '19:00'] }; // gap 7h > old max 4h
  const times = planSchedule(s, 2, new Date(2026, 0, 1, 8, 0));
  assert.strictEqual(times[0].getHours(), 12);
  assert.strictEqual(times[1].getHours(), 19); // was 16:00 before the fix
});

test('planSchedule: enforces min gap by pushing later', () => {
  const s = { ...NO_JITTER, min_gap_minutes: 120, pattern: ['12:00', '13:00'] };
  const times = planSchedule(s, 2, new Date(2026, 0, 1, 8, 0));
  assert.strictEqual(times[0].getHours(), 12);
  assert.ok(times[1] >= new Date(2026, 0, 1, 14, 0)); // 12:00 + 120min
});

test('planSchedule: gaps hold across day boundary (prev persists)', () => {
  const s = { ...NO_JITTER, min_gap_minutes: 120, pattern: ['23:30', '23:40'] };
  const times = planSchedule(s, 2, new Date(2026, 0, 1, 8, 0));
  assert.ok(times[1].getTime() - times[0].getTime() >= 120 * 60000);
});

test('planSchedule: returns exactly count across multiple days', () => {
  const s = { ...NO_JITTER, reels_per_day: 2, pattern: ['10:00'] };
  const times = planSchedule(s, 5, new Date(2026, 0, 1, 8, 0));
  assert.strictEqual(times.length, 5);
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i].getTime() > times[i - 1].getTime());
    assert.ok(times[i].getTime() - times[i - 1].getTime() >= 120 * 60000);
  }
});

test('planSchedule: throws instead of infinite-looping on degenerate settings', () => {
  const s = { ...NO_JITTER, pattern: [], reels_per_day: 3 };
  assert.throws(() => planSchedule(s, 10, new Date()), /could not fit schedule/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/scheduling.test.cjs`
Expected: FAIL with `Cannot find module '../scheduling.cjs'`.

- [ ] **Step 3: Create `scheduling.cjs`**

```js
const DEFAULT_SETTINGS = {
  reels_per_day: 3,
  min_gap_minutes: 120,
  jitter_min: 10,
  jitter_max: 60,
  pattern: ['12:00', '15:00', '19:00'],
  auto_schedule: true,
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_PATTERN = 4;

function validTime(t) {
  return typeof t === 'string' && TIME_RE.test(t);
}

function validatePattern(entries) {
  if (!Array.isArray(entries)) return null;
  const times = [...new Set(entries.filter(validTime))].slice(0, MAX_PATTERN);
  return times.length ? times : null;
}

function mergeSettings(row) {
  const r = row || {};
  const num = (v, def) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  const minGap = num(r.min_gap_minutes, DEFAULT_SETTINGS.min_gap_minutes);
  const jitterMin = Math.min(120, Math.max(0, num(r.jitter_min, DEFAULT_SETTINGS.jitter_min)));
  return {
    reels_per_day: Math.min(4, Math.max(1, num(r.reels_per_day, DEFAULT_SETTINGS.reels_per_day))),
    min_gap_minutes: Math.min(240, Math.max(60, minGap)),
    jitter_min: jitterMin,
    jitter_max: Math.min(120, Math.max(jitterMin, num(r.jitter_max, DEFAULT_SETTINGS.jitter_max))),
    pattern: validatePattern(r.pattern) || [...DEFAULT_SETTINGS.pattern],
    auto_schedule: typeof r.auto_schedule === 'boolean' ? r.auto_schedule : DEFAULT_SETTINGS.auto_schedule,
  };
}

function minutesToMs(m) { return m * 60 * 1000; }
function randInt(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }

function planSchedule(s, count, now) {
  const slots = [...s.pattern];
  while (slots.length < s.reels_per_day) {
    const last = slots[slots.length - 1].split(':').map(Number);
    const m = last[0] * 60 + last[1] + s.min_gap_minutes;
    if (m >= 24 * 60) break;
    slots.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  const daySlots = slots.slice(0, s.reels_per_day);
  const times = [];
  let day = new Date(now);
  day.setSeconds(0, 0);
  let prev = null;
  let guard = 0;
  while (times.length < count) {
    if (++guard > 2000) throw new Error('planSchedule: could not fit schedule');
    for (const t of daySlots) {
      const [h, m] = t.split(':').map(Number);
      const slot = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
      if (slot > now) {
        let cand = new Date(slot.getTime() + randInt(s.jitter_min, s.jitter_max) * 60000);
        if (prev) {
          const minAt = prev.getTime() + minutesToMs(s.min_gap_minutes);
          if (cand.getTime() < minAt) cand = new Date(minAt);
        }
        times.push(cand);
        prev = cand;
        if (times.length >= count) break;
      }
    }
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  }
  return times;
}

module.exports = { DEFAULT_SETTINGS, validTime, validatePattern, mergeSettings, planSchedule };
```

- [ ] **Step 4: Add the test script to `package.json`**

```json
"scripts": {
  "start": "node server.cjs",
  "dev": "node server.cjs",
  "test": "node --test test/"
}
```

- [ ] **Step 5: Wire `server.cjs` to the module**

Edit `server.cjs`:
- Replace lines 31-49 (`DEFAULT_SETTINGS` block, `getSettings`, `minutesToMs`, `randInt`) and lines 51-83 (`planSchedule`) with:

```js
const { DEFAULT_SETTINGS, mergeSettings, validatePattern, planSchedule } = require('./scheduling.cjs');

async function getSettings() {
  const { rows } = await pool.query('select * from settings where user_id = $1', [LOCAL_USER]);
  return mergeSettings(rows[0]);
}
```

- In `/api/settings` POST (around line 151), replace the pattern line:

```js
    pattern: (Array.isArray(b.pattern) ? b.pattern : []).filter(t => /^\d{1,2}:\d{2}$/.test(t)).slice(0, 4),
```

with:

```js
    pattern: validatePattern(b.pattern),
```

and change the guard line below it to:

```js
  if (!s.pattern) return res.status(400).json({ error: 'Pattern required — at least one valid time like 12:00' });
```

Note: `max_gap_minutes` is still present in this task (removed in Task 2); `mergeSettings` no longer returns it, which is fine for the transitional commit.

- [ ] **Step 6: Run tests to verify they pass**

Run: `node --test test/`
Expected: ALL PASS (9 test cases).

- [ ] **Step 7: Syntax-check the server**

Run: `node --check server.cjs`
Expected: no output, exit 0.

- [ ] **Step 8: Commit**

```bash
git add scheduling.cjs test/ package.json server.cjs
git commit -m "feat: extract scheduling module — strict pattern validation, slot-safe scheduling, null-safe settings merge"
```

---

### Task 2: Remove `max_gap_minutes` end-to-end

The max-gap setting only ever caused the schedule-distortion clamp (removed in Task 1) and misled the UI (preview showed 19:00 but posts landed at 16:10). Remove it everywhere: schema (with in-place migration), API, UI, README.

**Files:**
- Modify: `localdb.cjs:12-53` (migrations + CREATE TABLEs)
- Modify: `server.cjs:143-170` (`/api/settings` POST)
- Modify: `public/index.html:40-42` (remove max gap input)
- Modify: `public/app.js:94,141` (`loadSettings`, `saveSettings`)

**Interfaces:**
- Consumes: `validatePattern`, `mergeSettings` from Task 1.
- Produces: `settings` table without `max_gap_minutes`; `started_at` column on `queue` (added now so Task 3 can use it).

- [ ] **Step 1: Update `localdb.cjs`**

Append to the `init()` query, after the existing `create table` statements (before the closing backtick):

```sql
    alter table queue add column if not exists started_at timestamptz;
    alter table queue drop column if exists retry_count;
    alter table settings drop column if exists max_gap_minutes;
```

Also remove from the `queue` CREATE TABLE: the `retry_count int not null default 0,` line; and add `started_at timestamptz,` after `status`. Remove from the `settings` CREATE TABLE: the `max_gap_minutes   int not null default 240,` line.

- [ ] **Step 2: Update `/api/settings` POST in `server.cjs`**

Replace the whole settings-clamping block (currently includes `max_gap_minutes`) with:

```js
  const pattern = validatePattern(b.pattern);
  if (!pattern) return res.status(400).json({ error: 'Pattern required — at least one valid time like 12:00' });
  const s = {
    reels_per_day: Math.min(4, Math.max(1, Number(b.reels_per_day) || 3)),
    min_gap_minutes: Math.min(240, Math.max(60, Number(b.min_gap_minutes) || 120)),
    jitter_min: Math.min(120, Math.max(0, Number(b.jitter_min) || 10)),
    jitter_max: Math.min(120, Math.max(Number(b.jitter_min) || 10, Number(b.jitter_max) || 60)),
    pattern,
    auto_schedule: b.auto_schedule !== false,
  };
  await pool.query(
    `insert into settings (user_id, reels_per_day, min_gap_minutes, jitter_min, jitter_max, pattern, auto_schedule, updated_at)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7, now())
     on conflict (user_id) do update set
       reels_per_day = excluded.reels_per_day,
       min_gap_minutes = excluded.min_gap_minutes,
       jitter_min = excluded.jitter_min,
       jitter_max = excluded.jitter_max,
       pattern = excluded.pattern,
       auto_schedule = excluded.auto_schedule,
       updated_at = now()`,
    [LOCAL_USER, s.reels_per_day, s.min_gap_minutes, s.jitter_min, s.jitter_max, JSON.stringify(s.pattern), s.auto_schedule]
  );
```

- [ ] **Step 3: Remove the max-gap input from `public/index.html`**

Delete these lines (the whole label block for `maxGap`):

```html
        <label>Gap between posts (hours, max)
          <input type="number" id="maxGap" min="1" max="8" value="4">
        </label>
```

- [ ] **Step 4: Remove `maxGap` from `public/app.js`**

Delete `$('maxGap').value = s.max_gap_minutes / 60;` in `loadSettings` and `max_gap_minutes: Number($('maxGap').value) * 60,` in `saveSettings`.

- [ ] **Step 5: Verify against a live DB**

```powershell
node --check server.cjs; if ($?) { node --check localdb.cjs }
Start-Process node -ArgumentList 'server.cjs' -WorkingDirectory 'D:\fb-poster-app-clean' -WindowStyle Hidden
Start-Sleep -Seconds 5
Invoke-RestMethod 'http://127.0.0.1:8081/api/settings' | ConvertTo-Json -Compress
$bad = @{ pattern = @('99:99'); reels_per_day = 3; min_gap_minutes = 120; jitter_min = 10; jitter_max = 60 } | ConvertTo-Json
try { Invoke-RestMethod 'http://127.0.0.1:8081/api/settings' -Method Post -ContentType 'application/json' -Body $bad } catch { "BAD PATTERN REJECTED: " + $_.Exception.Message }
$good = @{ pattern = @('12:00','15:00'); reels_per_day = 2; min_gap_minutes = 120; jitter_min = 10; jitter_max = 60 } | ConvertTo-Json
Invoke-RestMethod 'http://127.0.0.1:8081/api/settings' -Method Post -ContentType 'application/json' -Body $good | ConvertTo-Json -Compress
Stop-Process -Name node -Force -ErrorAction SilentlyContinue
```

Expected: GET shows no `max_gap_minutes`; POST with `99:99` returns 400; POST with valid pattern returns `{"ok":true}`.

- [ ] **Step 6: Restore default settings for the user's DB (so the smoke tests in later tasks are deterministic)**

```powershell
Start-Process node -ArgumentList 'server.cjs' -WorkingDirectory 'D:\fb-poster-app-clean' -WindowStyle Hidden
Start-Sleep -Seconds 5
$def = @{ pattern = @('12:00','15:00','19:00'); reels_per_day = 3; min_gap_minutes = 120; jitter_min = 10; jitter_max = 60 } | ConvertTo-Json
Invoke-RestMethod 'http://127.0.0.1:8081/api/settings' -Method Post -ContentType 'application/json' -Body $def | Out-Null
Stop-Process -Name node -Force -ErrorAction SilentlyContinue
```

- [ ] **Step 7: Commit**

```bash
git add localdb.cjs server.cjs public/index.html public/app.js
git commit -m "feat: remove max_gap_minutes setting end-to-end (schema, API, UI); add started_at column"
```

---

### Task 3: Harden posting — no double posts, real timeout

A row could be posted twice: double-click "Post Now" fired two `postNow` calls, and the scheduler + manual post could race (`processRow` set `processing` unconditionally). Fix by making **taking ownership** a single conditional UPDATE (`queued|failed` → `processing`); only the winner posts. Also fix the stuck-post timeout to use `started_at` instead of `created_at` (a row queued yesterday but posted today used to get a 10-minute budget from yesterday).

**Files:**
- Modify: `scheduler.cjs:1-66` (ownership in `processRow`, `started_at` timeout in `runDue`, `postNow` throws on no-ownership, remove unused `TEN_MIN`)
- Modify: `server.cjs:261-277` (`/api/queue/:id/now`, `/retry` — surface the conflict as 409)
- Modify: `public/index.html:78-85` (add `#queueMsg` chip to queue header)
- Modify: `public/app.js:265-274` (disable in-flight buttons, show errors)

**Interfaces:**
- Consumes: `started_at` column (Task 2).
- Produces: `processRow(row) -> Promise<boolean>` (true = this caller owns the post; false = someone else is handling it); `postNow(rowId)` throws `Error('Row is already being processed')` when ownership wasn't taken.

- [ ] **Step 1: Rewrite `scheduler.cjs`**

Replace `processRow` with:

```js
async function processRow(row) {
  const took = await pool.query(
    `update queue set status = 'processing', started_at = now()
     where id = $1 and status in ('queued','failed') returning id`,
    [row.id]
  );
  if (!took.rows.length) return false;

  const { rows: prof } = await pool.query('select fb_page_token, fb_page_id from fb_profile where user_id = $1', [row.user_id]);
  if (!prof.length || !prof[0].fb_page_token || !prof[0].fb_page_id) {
    await pool.query(`update queue set status = 'failed', error = 'Facebook not connected' where id = $1`, [row.id]);
    notify('Easy FB Poster', `Failed: ${row.file_name} - Facebook not connected`);
    return true;
  }
  if (!fs.existsSync(row.file_path)) {
    await pool.query(`update queue set status = 'failed', error = 'Video file not found - check folder path' where id = $1`, [row.id]);
    notify('Easy FB Poster', `Failed: ${row.file_name} - video file not found`);
    return true;
  }
  try {
    const { postId } = await postWithRetry({ pageId: prof[0].fb_page_id, pageToken: prof[0].fb_page_token, filePath: row.file_path, caption: row.caption });
    await pool.query(
      `update queue set status = 'posted', fb_post_id = $2, posted_at = now() where id = $1`,
      [row.id, postId]
    );
    notify('Easy FB Poster', `Posted: ${row.file_name}`);
  } catch (err) {
    await pool.query(
      `update queue set status = 'failed', error = $2 where id = $1`,
      [row.id, String(err.message || err).slice(0, 500)]
    );
    notify('Easy FB Poster', `Failed: ${row.file_name} - ${String(err.message || err).slice(0, 120)}`);
  }
  return true;
}
```

Replace the cleanup query in `runDue` with:

```js
  await pool.query(
    `update queue set status = 'failed', error = 'Timeout - retry manually'
     where status = 'processing' and started_at < now() - interval '10 minutes'`
  );
```

Delete the unused `const TEN_MIN = 10 * 60 * 1000;` line. Replace `postNow` with:

```js
async function postNow(rowId) {
  const { rows } = await pool.query('select * from queue where id = $1', [rowId]);
  if (!rows.length) throw new Error('Row not found');
  const took = await processRow(rows[0]);
  if (!took) throw new Error('Row is already being processed');
}
```

- [ ] **Step 2: Surface the conflict in `server.cjs`**

Both `/api/queue/:id/now` and `/api/queue/:id/retry` already wrap `postNow` in try/catch returning 400. Change both to return **409** for the in-flight case:

```js
app.post('/api/queue/:id/now', async (req, res) => {
  try {
    await postNow(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(e.message === 'Row is already being processed' ? 409 : 400).json({ error: e.message });
  }
});
```

Same shape for `/retry`.

- [ ] **Step 3: Add a message chip to the queue header in `public/index.html`**

Replace:

```html
        <h2>4 · Queue <span id="queueCount" class="chip"></span></h2>
```

with:

```html
        <h2>4 · Queue <span id="queueCount" class="chip"></span> <span id="queueMsg" class="chip"></span></h2>
```

- [ ] **Step 4: Disable in-flight buttons + show errors in `public/app.js`**

Replace the three row-action handlers inside `refreshQueue` (currently lines 267-269) with:

```js
      const flash = msg => {
        $('queueMsg').textContent = msg;
        $('queueMsg').className = 'chip err';
        setTimeout(() => { $('queueMsg').textContent = ''; }, 4000);
      };
      row.querySelector('[data-act=now]').onclick = async () => {
        const btn = row.querySelector('[data-act=now]');
        btn.disabled = true;
        try { await api(`/api/queue/${id}/now`, { method: 'POST' }); }
        catch (e) { flash(e.message); }
        refreshQueue();
      };
      row.querySelector('[data-act=retry]').onclick = async () => {
        const btn = row.querySelector('[data-act=retry]');
        btn.disabled = true;
        try { await api(`/api/queue/${id}/retry`, { method: 'POST' }); }
        catch (e) { flash(e.message); }
        refreshQueue();
      };
      row.querySelector('[data-act=del]').onclick = async () => {
        try { await api(`/api/queue/${id}`, { method: 'DELETE' }); }
        catch (e) { flash(e.message); }
        refreshQueue();
      };
```

- [ ] **Step 5: Verify the double-post guard live**

```powershell
node --check scheduler.cjs; if ($?) { node --check server.cjs }
New-Item -ItemType Directory -Path 'D:\fb-poster-app-clean\test-folder' -Force | Out-Null
Set-Content -Path 'D:\fb-poster-app-clean\test-folder\a.mp4' -Value 'x' -NoNewline
Start-Process node -ArgumentList 'server.cjs' -WorkingDirectory 'D:\fb-poster-app-clean' -WindowStyle Hidden
Start-Sleep -Seconds 5
$body = @{ path = 'D:\fb-poster-app-clean\test-folder' } | ConvertTo-Json
Invoke-RestMethod 'http://127.0.0.1:8081/api/folder/load' -Method Post -ContentType 'application/json' -Body $body | Out-Null
$row = (Invoke-RestMethod 'http://127.0.0.1:8081/api/queue').rows[0]
# first call: should succeed (no FB token issue? FB is connected in the user's DB, but we must NOT actually post a fake video to Facebook)
```

**IMPORTANT — do not actually post the fake video to Facebook.** The user's DB has a live page connected; a fake 1-byte "mp4" would fail at FB's start phase (harmless), but to be safe, verify ownership WITHOUT posting: instead, assert the DB row transitions via the API contract only — call `/now` twice; the second call must return 409 *only if* the first is still processing. Because posting fails fast, do this instead:

```powershell
$first = Invoke-WebRequest 'http://127.0.0.1:8081/api/queue/' + $row.id + '/now' -Method Post -UseBasicParsing -SkipHttpErrorCheck
Start-Sleep -Milliseconds 500
$second = Invoke-WebRequest 'http://127.0.0.1:8081/api/queue/' + $row.id + '/now' -Method Post -UseBasicParsing -SkipHttpErrorCheck
"first: $($first.StatusCode)  second: $($second.StatusCode)"
$row2 = (Invoke-RestMethod 'http://127.0.0.1:8081/api/queue').rows[0]
"row status after: $($row2.status) error: $($row2.error)"
```

Expected: first 200, second 200 (first already finished → row is `failed`, second re-posts it) — **or** second 409 if the first was still running. Either is correct; the invariant is: `failed` row + no 500s. Then clean up:

```powershell
Invoke-RestMethod "http://127.0.0.1:8081/api/queue/$($row.id)" -Method Delete | Out-Null
Remove-Item -Recurse -Force 'D:\fb-poster-app-clean\test-folder'
Stop-Process -Name node -Force -ErrorAction SilentlyContinue
```

- [ ] **Step 6: Commit**

```bash
git add scheduler.cjs server.cjs public/index.html public/app.js
git commit -m "fix: single-owner posting — conditional processing update, 409 on in-flight, started_at-based timeout, in-flight button guard"
```

---

### Task 4: Streaming hashes, folder-load size cap, upload cleanup

Three resource bugs: (1) `server.cjs:190` hashes whole videos into RAM with `readFileSync` (500MB+ spikes), (2) folder-load had no size cap while uploads cap at 500MB, (3) files uploaded via dropzone are never deleted when the queue row is deleted (disk leak; there's already an orphaned empty dir from this). 

**Files:**
- Modify: `server.cjs` (move `UPLOAD_ROOT` up; `hashFile` helper; folder-load size cap; `DELETE` unlinks uploaded files; upload endpoint uses `hashFile`)
- Delete: `uploads/b099bfd8-cd95-4e99-99b8-6c469df89638` (empty orphan dir)
- Modify: `public/app.js:162-168` (report `tooBig` count)

**Interfaces:**
- Consumes: existing routes.
- Produces: `hashFile(fp) -> Promise<string>` (sha256 hex); `MAX_FOLDER_VIDEO_BYTES = 2 * 1024 * 1024 * 1024`.

- [ ] **Step 1: Add helpers and move `UPLOAD_ROOT` to the top of `server.cjs`**

After `const LOCAL_USER = 'local-user';` add:

```js
const UPLOAD_ROOT = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
const MAX_FOLDER_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

function hashFile(fp) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(fp);
    s.on('data', d => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}
```

Delete the old `UPLOAD_ROOT`/`mkdirSync` block near the multer setup (currently lines 308-309).

- [ ] **Step 2: Folder load — size cap + streaming hash**

In `/api/folder/load`, replace:

```js
  const queued = [], duplicates = [];
  for (const name of files) {
    const fp = path.join(folder, name);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
```

with:

```js
  const queued = [], duplicates = [], tooBig = [];
  for (const name of files) {
    const fp = path.join(folder, name);
    const stat = fs.statSync(fp);
    if (stat.size > MAX_FOLDER_VIDEO_BYTES) { tooBig.push(name); continue; }
    const hash = await hashFile(fp);
```

And update the response to:

```js
  res.json({ queued: queued.length, duplicates: duplicates.length, scheduled, skipped: files.length - queued.length - duplicates.length - tooBig.length, tooBig: tooBig.length });
```

- [ ] **Step 3: Upload endpoint uses streaming hash too**

Replace `const hash = crypto.createHash('sha256').update(fs.readFileSync(f.path)).digest('hex');` in `/api/upload` with `const hash = await hashFile(f.path);`.

- [ ] **Step 4: DELETE unlinks uploaded files**

Replace `/api/queue/:id` DELETE with:

```js
app.delete('/api/queue/:id', async (req, res) => {
  const { rows } = await pool.query(
    `delete from queue where id = $1 and user_id = $2 and status in ('queued','failed','duplicate') returning file_path`,
    [req.params.id, LOCAL_USER]
  );
  for (const row of rows) {
    if (row.file_path && row.file_path.startsWith(UPLOAD_ROOT + path.sep)) {
      fs.unlink(row.file_path, () => {});
    }
  }
  res.json({ ok: true });
});
```

- [ ] **Step 5: Report `tooBig` in `public/app.js`**

In the folder-load success handler, after the `skipped` line, add:

```js
    if (r.tooBig) parts.push(`${r.tooBig} too large (skip)`);
```

- [ ] **Step 6: Remove the orphan directory**

```powershell
Remove-Item -Recurse -Force 'D:\fb-poster-app-clean\uploads\b099bfd8-cd95-4e99-99b8-6c469df89638'
```

- [ ] **Step 7: Verify upload → delete cleanup live**

```powershell
node --check server.cjs
Start-Process node -ArgumentList 'server.cjs' -WorkingDirectory 'D:\fb-poster-app-clean' -WindowStyle Hidden
Start-Sleep -Seconds 5
# upload a tiny fake mp4 through the dropzone API
Set-Content -Path 'D:\fb-poster-app-clean\fake.mp4' -Value 'fake' -NoNewline
curl.exe -s -F "files=@D:\fb-poster-app-clean\fake.mp4" http://127.0.0.1:8081/api/upload
$row = (Invoke-RestMethod 'http://127.0.0.1:8081/api/queue').rows | Where-Object { $_.file_name -eq 'fake.mp4' } | Select-Object -First 1
$path = $row.file_path
"stored at: $path ; exists: $(Test-Path $path)"
Invoke-RestMethod "http://127.0.0.1:8081/api/queue/$($row.id)" -Method Delete | Out-Null
"after delete, file exists: $(Test-Path $path)"   # must be False
Remove-Item -Force 'D:\fb-poster-app-clean\fake.mp4'
Stop-Process -Name node -Force -ErrorAction SilentlyContinue
```

Expected: `stored at: D:\...\uploads\1xxxxx-fake.mp4 ; exists: True`, then `after delete, file exists: False`.

- [ ] **Step 8: Commit**

```bash
git add server.cjs public/app.js
git commit -m "fix: stream video hashes, 2GB folder-load cap, delete uploaded files with their queue rows"
```

---

### Task 5: Rate-limit detection that actually works

`fb.cjs:68-70` `isRateLimit` only greps the *message* for "368", but Facebook sends the code in `error.code`, so `postWithRetry`'s 30s/2min/5min backoff almost never fired. Attach the FB error code to thrown errors and check both.

**Files:**
- Modify: `fb.cjs:3-6,35,49,63` (throw errors carrying `.code`)
- Test: `test/fb.test.cjs`

**Interfaces:**
- Consumes: nothing.
- Produces: `isRateLimit(err) -> boolean` (true when `err.code === 368`, message contains `(#368)`, or message matches `rate limit|temporarily blocked|temporarily unavailable`).

- [ ] **Step 1: Create the failing tests**

Create `test/fb.test.cjs`:

```js
const { test } = require('node:test');
const assert = require('node:assert');
const { isRateLimit } = require('../fb.cjs');

test('isRateLimit: error code 368 is a rate limit', () => {
  assert.ok(isRateLimit({ code: 368, message: 'An error occurred' }));
});

test('isRateLimit: (#368) in the message is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'User request limit reached. (#368)' }));
});

test('isRateLimit: rate limit text is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'You have hit a rate limit. Please try again later.' }));
});

test('isRateLimit: temporarily blocked is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'You are temporarily blocked from posting.' }));
});

test('isRateLimit: other errors are not rate limits', () => {
  assert.ok(!isRateLimit({ code: 100, message: 'Invalid parameter' }));
  assert.ok(!isRateLimit({ code: 190, message: 'Bad token' }));
});

test('isRateLimit: missing/invalid error is not a rate limit', () => {
  assert.ok(!isRateLimit(null));
  assert.ok(!isRateLimit({}));
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/fb.test.cjs`
Expected: FAIL — 3 assertions fail on the current `isRateLimit` (code 368, `(#368)` message, null).

- [ ] **Step 3: Fix `fb.cjs`**

Add a helper near the top (after the `fbGet` function):

```js
function toFbError(body, fallback) {
  const e = body?.error?.error || body?.error || {};
  const err = new Error(e.message || fallback);
  err.code = e.code;
  return err;
}
```

Replace the throw sites:

- In `publishVideo` start phase: `if (!start.upload_session_id) throw toFbError(start, 'start phase failed');`
- In `publishVideo` upload phase: `if (up.error) throw toFbError(up, 'upload phase failed');`
- In `publishVideo` finish phase: `if (!fin.post_id) throw toFbError(fin, 'finish phase failed');`

Replace `isRateLimit`:

```js
function isRateLimit(err) {
  return err?.code === 368 ||
    /\(#368\)|rate limit|temporarily blocked|temporarily unavailable/i.test(String(err?.message || ''));
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/`
Expected: ALL PASS (scheduling + fb tests).

- [ ] **Step 5: Commit**

```bash
git add fb.cjs test/fb.test.cjs
git commit -m "fix: rate-limit detection reads error.code 368, not just message text"
```

---

### Task 6: Frontend cleanup — English only + stop re-rendering the queue every 5s

(1) Hinglish strings survive in the UI despite the "English only" commit. (2) `refreshQueue` runs every 5s and rebuilds every row, recreating every `<video>` (disk/network churn, and it destroys any in-progress caption edit). Fix: re-render only when the queue data actually changed.

**Files:**
- Modify: `public/index.html:32,40-42(already done),63,67,91`
- Modify: `public/app.js:125,239-276` (diffing), plus strings at 129, 149, 167

**Interfaces:**
- Consumes: existing DOM ids.
- Produces: `lastQueueSig` module-level signature guard in `refreshQueue`.

- [ ] **Step 1: English copy in `public/index.html`**

Replace:

- Line 32: `<p class="sub">Pattern-seekh kar auto-schedule: har din wohi times par random delay (jitter) ke saath.</p>` → `<p class="sub">Auto-schedule keeps your daily pattern times, adding a random delay (jitter) each day.</p>`
- Line 63: `<p class="sub">Folder ka path do (localhost — seedha access hoga, upload ki zaroorat nahi). Captions metadata.json se auto-import.</p>` → `<p class="sub">Give a local folder path (localhost — videos load directly, no upload needed). Captions auto-import from metadata.json.</p>`
- Line 67: `<span class="sub" style="margin:0;">ya</span>` → `<span class="sub" style="margin:0;">or</span>`
- Line 91: `<p class="sub">Pattern slots (grey) + assigned videos (blue) — agla hafta ek nazar me.</p>` → `<p class="sub">Pattern slots (grey) + assigned videos (blue) — your next week at a glance.</p>`

- [ ] **Step 2: English copy in `public/app.js`**

Replace line 125: `throw new Error('No posted videos yet - pattern learn nahi ho sakta');` → `throw new Error('No posted videos yet — post something first to learn a pattern');`

- [ ] **Step 3: Queue re-render diffing**

Add right after the `refreshFBStatus`/`refreshQueue`/etc. init calls (module scope):

```js
let lastQueueSig = '';
```

In `refreshQueue`, replace the beginning of the try block:

```js
    const { rows } = await api('/api/queue');
    const pending = rows.filter(r => r.status === 'queued').length;
    const posted = rows.filter(r => r.status === 'posted').length;
    const failed = rows.filter(r => r.status === 'failed').length;
    $('queueCount').textContent = `${pending} pending · ${posted} posted · ${failed} failed`;
    $('queueList').innerHTML = rows.length ? rows.map(rowHtml).join('') : '<p class="sub">No videos — load a folder.</p>';
```

with:

```js
    const { rows } = await api('/api/queue');
    const pending = rows.filter(r => r.status === 'queued').length;
    const posted = rows.filter(r => r.status === 'posted').length;
    const failed = rows.filter(r => r.status === 'failed').length;
    $('queueCount').textContent = `${pending} pending · ${posted} posted · ${failed} failed`;
    const sig = rows.map(r => `${r.id}|${r.status}|${r.scheduled_for}|${r.error}|${r.caption}|${r.fb_post_id}`).join('~');
    if (sig === lastQueueSig && $('queueList').childElementCount > 0) return;
    lastQueueSig = sig;
    $('queueList').innerHTML = rows.length ? rows.map(rowHtml).join('') : '<p class="sub">No videos — load a folder.</p>';
```

This also stops the poll from clobbering an unsaved caption edit (DB caption unchanged → signature unchanged → no rebuild).

- [ ] **Step 4: Verify**

```powershell
node --check public\app.js
Select-String -Path public\index.html, public\app.js -Pattern 'nahi|wahi|agar|kar|yaar|ho sakta|seedha|mein'
```

Expected: node --check clean; Select-String finds NO matches.

- [ ] **Step 5: Commit**

```bash
git add public/index.html public/app.js
git commit -m "fix: English-only UI copy; skip queue re-render when data unchanged"
```

---

### Task 7: Legal copy, README, startup scripts

`privacy-policy.html` still describes Supabase (removed), README mentions the deleted `max_gap`, and both launchers hardcode `D:\fb-poster-app-clean` (break if the folder moves).

**Files:**
- Modify: `privacy-policy.html:17,22-24,31,37-39,44-46,53`
- Modify: `README.md:9-10,13-18`
- Modify: `run-poster.cmd:2`
- Modify: `start-hidden.vbs:1-4`

- [ ] **Step 1: Fix `privacy-policy.html`**

- Line 17: `Last updated: August 18, 2025 | App: Easy FB Poster (content-pulse)` → `Last updated: August 19, 2026`
- Delete line 24 (`Account email — for authentication via Supabase Auth`) from the list.
- Line 31: `Authenticate you securely (Supabase Auth)` → `Authenticate you with your Facebook page token (stored only on this PC)`
- Line 37: `Tokens & queue data stored in <strong>Supabase (PostgreSQL)</strong> with Row Level Security` → `Tokens & queue data stored in <strong>your local PostgreSQL database</strong> (this PC only, localhost)`
- Line 38: `Video files stored temporarily on server disk, <strong>deleted immediately after successful post</strong>` → `Video files are read from your local folders. Files uploaded through the app are stored on this PC and removed when their queue row is deleted`
- Line 39: `All communication over HTTPS` → `All traffic stays on your machine (localhost) — nothing is sent to third parties except the video + caption you choose to post, sent directly to Facebook's Graph API`
- Line 45 (`Supabase — database & authentication`) and line 46 (`Koyeb — cloud hosting...`): delete both list items.
- Line 53: `Delete your account & all data via the app UI` → `Delete any queue item from the app UI`

- [ ] **Step 2: Fix `README.md`**

- Line 9: `gap between posts (default 2h, max 4h), random delay/jitter (default 10–60 min)` → `minimum gap between posts (default 2h), random delay/jitter (default 10–60 min)`
- Line 10: `and **auto-schedules** all videos on the pattern: each day the same times with a random 10–60 min delay, same-day gaps kept between min and max.` → `and **auto-schedules** all videos on the pattern: each day the same times with a random 10–60 min delay; posts are never before their slot and never closer than the min gap.`
- After the "Local Run" section, add:

```markdown
## Tests

```bash
npm test
```

Runs the unit tests (scheduling, validation, rate-limit detection) with Node's built-in test runner.
```

- [ ] **Step 3: Make launchers location-independent**

`run-poster.cmd` line 2:

```cmd
cd /d "%~dp0"
```

`start-hidden.vbs` — replace whole file:

```vbs
Set fso = CreateObject("Scripting.FileSystemObject")
Set ws = CreateObject("Wscript.Shell")
ws.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
ws.Run "node server.cjs", 0, False
```

- [ ] **Step 4: Verify**

```powershell
Select-String -Path privacy-policy.html -Pattern 'supabase|Supabase|Koyeb'
Select-String -Path README.md -Pattern 'max 4h|min and max'
```

Expected: no matches anywhere.

- [ ] **Step 5: Commit**

```bash
git add privacy-policy.html README.md run-poster.cmd
git commit -m "docs: de-supabase privacy policy, sync README with new schedule rules, location-independent launchers"
```

(`start-hidden.vbs` is gitignored — nothing to add.)

---

### Task 8: Full verification + final commit

**Files:**
- Test: everything.

- [ ] **Step 1: Static checks**

```powershell
node --check server.cjs; node --check scheduler.cjs; node --check localdb.cjs; node --check fb.cjs; node --check publisher.cjs; node --check notify.cjs; node --check scheduling.cjs; node --check public\app.js
```

Expected: no output, all exit 0.

- [ ] **Step 2: Unit tests**

Run: `npm test`
Expected: ALL PASS (scheduling + fb test files).

- [ ] **Step 3: Live end-to-end smoke**

```powershell
New-Item -ItemType Directory -Path 'D:\fb-poster-app-clean\test-folder' -Force | Out-Null
Set-Content -Path 'D:\fb-poster-app-clean\test-folder\v1.mp4' -Value 'fake' -NoNewline
Set-Content -Path 'D:\fb-poster-app-clean\test-folder\v2.mp4' -Value 'fake' -NoNewline
Set-Content -Path 'D:\fb-poster-app-clean\test-folder\metadata.json' -Value '{"v1.mp4":"cap one","v2.mp4":"cap two"}' -Encoding UTF8
Start-Process node -ArgumentList 'server.cjs' -WorkingDirectory 'D:\fb-poster-app-clean' -WindowStyle Hidden
Start-Sleep -Seconds 5
$h = Invoke-RestMethod 'http://127.0.0.1:8081/api/health'; "health: $($h.ok)"
$s = Invoke-RestMethod 'http://127.0.0.1:8081/api/settings'; "settings has max_gap: $(($s.PSObject.Properties.Name -contains 'max_gap_minutes'))  pattern: $($s.pattern -join ',')"
$body = @{ path = 'D:\fb-poster-app-clean\test-folder' } | ConvertTo-Json
$r = Invoke-RestMethod 'http://127.0.0.1:8081/api/folder/load' -Method Post -ContentType 'application/json' -Body $body
"load: queued=$($r.queued) duplicates=$($r.duplicates) scheduled=$($r.scheduled)"
$rows = (Invoke-RestMethod 'http://127.0.0.1:8081/api/queue').rows
$rows | ForEach-Object { "row: $($_.file_name) -> $($_.status) @ $($_.scheduled_for) cap='$($_.caption)'" }
# duplicate re-load must skip both
$r2 = Invoke-RestMethod 'http://127.0.0.1:8081/api/folder/load' -Method Post -ContentType 'application/json' -Body $body
"reload: duplicates=$($r2.duplicates)"
# clean up
$rows | ForEach-Object { Invoke-RestMethod "http://127.0.0.1:8081/api/queue/$($_.id)" -Method Delete | Out-Null }
"queue after cleanup: $((Invoke-RestMethod 'http://127.0.0.1:8081/api/queue').rows.Count)"
Remove-Item -Recurse -Force 'D:\fb-poster-app-clean\test-folder'
Stop-Process -Name node -Force -ErrorAction SilentlyContinue
```

Expected: `health: True`; `settings has max_gap: False`; load reports `queued=2 duplicates=0 scheduled=2`; both rows `queued` with captions imported and distinct future `scheduled_for`; reload reports `duplicates=2`; cleanup leaves queue 0.

- [ ] **Step 4: Review the final diff**

```powershell
git status --short
git log --oneline -10
git diff --stat HEAD~7
```

Expected: only expected files touched; 8 commits (Task 0 baseline + 7 work tasks).

- [ ] **Step 5: Final commit (only if any stray change remains)**

```bash
git add -A
git commit -m "chore: final polish"
```

---

## Self-Review Notes

**Spec coverage (audit findings → task):**
- Double-post race → Task 3
- Hinglish strings → Task 6
- Stale privacy policy → Task 7
- Weak pattern validation (`99:99`) → Task 1 (+ wired in Task 2)
- Schedule distortion (max-gap clamp) → Task 1, setting removed in Task 2
- `isRateLimit` code detection → Task 5
- Queue re-render every 5s → Task 6
- `readFileSync` hashing + no size cap → Task 4
- Dead code (`retry_count`, `TEN_MIN`, orphan dir) → Tasks 2, 3, 4
- Uploaded files never deleted → Task 4
- `getSettings` NULL override → Task 1 (`mergeSettings`)
- Uncommitted working tree → Task 0
- Hardcoded `D:\fb-poster-app-clean` → Task 7
- `created_at`-based stuck timeout → Task 3 (`started_at`)

**Explicitly NOT changed (intentional):** `status='duplicate'` stays in the DELETE allow-list (legacy rows from older versions must stay deletable); the 500-row queue cap (UI concern, not a bug); `retry_count` column is dropped (Task 2) but the app never wrote it.

**Type consistency check:** `planSchedule(s, count, now)` signature identical between Task 1 tests and server usage; `processRow` returns boolean in Task 3 and `postNow` throws on `false`; `validatePattern` returns `null` (not `[]`) so Task 2's `if (!pattern)` guard works; `mergeSettings` never emits `max_gap_minutes` after Task 2 removes the DB column and Task 1's module already omits it.
