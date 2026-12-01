// aiBudget.cjs pinned against the provider's OWN answers, captured from this account on
// 2026-10-08: a real daily-limit 429 and a real success. The fixtures are the reason this
// file exists - a rate-limit parser written against an imagined message shape passes its own
// tests and then reports "gave up after retries" for the rest of its life.
const { test } = require('node:test');
const assert = require('node:assert');
const {
  parseDurationMs, readProviderLimit, estimateTokens, paceWaitMs, describeBudget,
  recordBudget, readBudgets, TOKENS_PER_IMAGE,
} = require('../aiBudget.cjs');

// A plain object with .get(), which is all this module asks of a header bag.
function headers(obj) {
  const lower = {};
  for (const [k, v] of Object.entries(obj)) lower[k.toLowerCase()] = String(v);
  return { get: (n) => (n.toLowerCase() in lower ? lower[n.toLowerCase()] : null) };
}

// Verbatim from the 429 Groq returned for `qwen/qwen3.8-27b`, organization id redacted.
const DAILY_429 = {
  status: 429,
  headers: headers({
    'retry-after': '663',
    'x-ratelimit-limit-requests': '1000',
    'x-ratelimit-limit-tokens': '8000',
    'x-ratelimit-remaining-requests': '981',
    'x-ratelimit-remaining-tokens': '8000',
    'x-ratelimit-reset-requests': '27m21.6s',
    'x-ratelimit-reset-tokens': '1ms',
  }),
  message: 'Rate limit reached for model `qwen/qwen3.8-27b` in organization `org_REDACTED` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199287, Requested 2247. Please try again in 11m2.688s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing',
};

// Verbatim headers from a 200 on `openai/gpt-oss-120b`.
const OK_200 = {
  status: 200,
  headers: headers({
    'x-ratelimit-limit-requests': '1000',
    'x-ratelimit-limit-tokens': '8000',
    'x-ratelimit-remaining-requests': '999',
    'x-ratelimit-remaining-tokens': '7845',
    'x-ratelimit-reset-requests': '1m26.4s',
    'x-ratelimit-reset-tokens': '1.162s',
  }),
  message: '',
};

test('parseDurationMs reads every Go duration shape Groq sends', () => {
  assert.strictEqual(parseDurationMs('663'), 663_000);          // retry-after: bare seconds
  assert.strictEqual(parseDurationMs('1ms'), 1);
  assert.strictEqual(parseDurationMs('1.162s'), 1162);
  assert.strictEqual(parseDurationMs('27m21.6s'), 27 * 60_000 + 21_600);
  assert.strictEqual(parseDurationMs('11m2.688s'), 11 * 60_000 + 2688);
  assert.strictEqual(parseDurationMs('1h2m3s'), 3_723_000);
});

test('parseDurationMs returns null for anything it did not understand, never 0', () => {
  // 0 would mean "the wait is over" and send the next request into the same 429.
  assert.strictEqual(parseDurationMs(''), null);
  assert.strictEqual(parseDurationMs(null), null);
  assert.strictEqual(parseDurationMs(undefined), null);
  assert.strictEqual(parseDurationMs('soon'), null);
});

test('a daily 429 is identified as per-day, with the provider\'s own numbers', () => {
  const now = Date.parse('2026-10-08T09:00:00Z');
  const s = readProviderLimit({ ...DAILY_429, now });
  assert.strictEqual(s.kind, 'per-day');
  assert.strictEqual(s.httpStatus, 429);
  assert.strictEqual(s.model, 'qwen/qwen3.8-27b');
  assert.deepStrictEqual(
    { limit: s.perDay.limit, used: s.perDay.used, requested: s.perDay.requested },
    { limit: 200000, used: 199287, requested: 2247 });
  // The message's own "11m2.688s", not the coarser retry-after header.
  assert.strictEqual(s.perDay.resetMs, 11 * 60_000 + 2688);
  assert.strictEqual(s.perDay.resetsAt, now + 11 * 60_000 + 2688);
});

test('a daily 429 keeps the per-minute header block too, so the UI can show both', () => {
  const s = readProviderLimit(DAILY_429);
  assert.strictEqual(s.perMinute.limit, 8000);
  assert.strictEqual(s.perMinute.remaining, 8000);
});

test('a 200 is kind=none but still reports what is left in this minute', () => {
  const s = readProviderLimit(OK_200);
  assert.strictEqual(s.kind, 'none');
  assert.strictEqual(s.perMinute.remaining, 7845);
  assert.strictEqual(s.perMinute.limit, 8000);
  assert.strictEqual(s.perMinute.resetMs, 1162);
  assert.strictEqual(s.requests.remaining, 999);
  assert.strictEqual(s.perDay, null);
});

test('a per-minute 429 is a wait, not a wall', () => {
  const s = readProviderLimit({
    status: 429,
    headers: headers({ 'retry-after': '22' }),
    message: 'Rate limit reached for model `qwen/qwen3.8-27b` on tokens per minute (TPM): Limit 8000, Used 7500, Requested 2247. Please try again in 21.4s.',
  });
  assert.strictEqual(s.kind, 'per-minute');
  assert.strictEqual(s.perMinute.limit, 8000);
  assert.strictEqual(s.perMinute.used, 7500);
  assert.strictEqual(s.perMinute.remaining, 500);
  assert.strictEqual(s.perMinute.resetMs, 21_400);
  assert.strictEqual(s.perDay, null);
});

test('an unrecognised 429 stays a short wait rather than becoming a day-long wall', () => {
  const s = readProviderLimit({ status: 429, headers: headers({ 'retry-after': '5' }), message: 'Slow down.' });
  assert.strictEqual(s.kind, 'per-minute');
  assert.strictEqual(s.retryAfterMs, 5000);
});

test('a non-429 with no headers is kind=none and promises nothing', () => {
  const s = readProviderLimit({ status: 200, headers: null, message: '' });
  assert.strictEqual(s.kind, 'none');
  assert.strictEqual(s.perMinute, null);
  assert.strictEqual(s.retryAfterMs, null);
});

test('readProviderLimit accepts a plain object as well as a Headers bag', () => {
  const s = readProviderLimit({ status: 200, headers: { 'x-ratelimit-remaining-tokens': '4000' }, message: '' });
  assert.strictEqual(s.perMinute.remaining, 4000);
});

test('estimateTokens bills each image at the provider\'s flat rate', () => {
  assert.strictEqual(TOKENS_PER_IMAGE, 2048);
  const one = estimateTokens({ images: 1, prompt: '', maxTokens: 700 });
  const three = estimateTokens({ images: 3, prompt: '', maxTokens: 700 });
  assert.strictEqual(three - one, 2 * TOKENS_PER_IMAGE);
  assert.strictEqual(one, 2048 + 700);
});

test('estimateTokens counts the prompt text and never returns 0', () => {
  assert.strictEqual(estimateTokens({ images: 0, prompt: 'abcdefgh', maxTokens: 100 }), 2 + 100);
  assert.ok(estimateTokens() >= 1);
});

test('paceWaitMs waits only when the next call would not fit in this minute', () => {
  const now = Date.parse('2026-10-08T09:00:00Z');
  const snap = readProviderLimit({ ...OK_200, now });
  assert.deepStrictEqual(paceWaitMs(snap, 3000, { now }), { ms: 0, capped: false });
  const wait = paceWaitMs(snap, 8000, { now });   // 7845 left, 8000 wanted
  assert.ok(wait.ms > 0 && wait.ms <= 1200, `expected the ~1.162s reset, got ${wait.ms}`);
  assert.strictEqual(wait.capped, false);
});

test('paceWaitMs never waits out a daily wall - that is the caller\'s stop', () => {
  const snap = readProviderLimit(DAILY_429);
  assert.deepStrictEqual(paceWaitMs(snap, 100), { ms: 0, capped: false });
});

test('paceWaitMs caps an absurd provider wait and says it capped', () => {
  const now = Date.parse('2026-10-08T09:00:00Z');
  const snap = readProviderLimit({
    status: 200,
    headers: headers({ 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '1h' }),
    message: '',
    now,
  });
  const w = paceWaitMs(snap, 100, { capMs: 90_000, now });
  assert.strictEqual(w.ms, 90_000);
  assert.strictEqual(w.capped, true);
});

test('describeBudget names the ceiling and the reset, and never echoes the provider text', () => {
  const daily = describeBudget(readProviderLimit(DAILY_429));
  assert.match(daily, /used up/);
  assert.match(daily, /200,000/);
  assert.match(daily, /199,287/);
  assert.ok(!daily.includes('org_'), 'the organization id must not reach the owner');
  assert.ok(!daily.includes('console.groq.com'), 'the upsell link must not reach the owner');
  const minute = describeBudget(readProviderLimit({
    status: 429, headers: null,
    message: 'Rate limit reached on tokens per minute (TPM): Limit 8000, Used 7900, Requested 500. Please try again in 40s.',
  }));
  assert.match(minute, /slow down/);
  assert.strictEqual(describeBudget(null), '');
});

test('recordBudget writes one row per model and swallows a database that is down', async () => {
  const calls = [];
  const query = async (sql, params) => { calls.push({ sql, params }); return { rowCount: 1 }; };
  const snap = readProviderLimit(DAILY_429);
  const ok = await recordBudget(query, snap, 'qwen/qwen3.8-27b');
  assert.strictEqual(ok.recorded, true);
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].sql, /on conflict \(model\) do update/);
  assert.strictEqual(calls[0].params[0], 'qwen/qwen3.8-27b');
  assert.strictEqual(calls[0].params[1], 'per-day');
  assert.strictEqual(calls[0].params[6], 200000);
  assert.strictEqual(calls[0].params[7], 199287);

  // Nothing here may throw into a caption: the budget board is a panel, not a post.
  assert.deepStrictEqual(await recordBudget(async () => { throw new Error('db down'); }, snap, 'm'), { recorded: false });
  assert.deepStrictEqual(await recordBudget(query, null, 'm'), { recorded: false });
  assert.deepStrictEqual(await recordBudget(null, snap, 'm'), { recorded: false });
});

test('recordBudget needs SOME model to key the row on', async () => {
  let called = false;
  const query = async () => { called = true; return {}; };
  // No model in the argument and none in the provider message either: nothing to store under.
  assert.deepStrictEqual(await recordBudget(query, { kind: 'none' }, ''), { recorded: false });
  assert.strictEqual(called, false);
});

test('recordBudget falls back to the model named in the provider message', async () => {
  let params = null;
  await recordBudget(async (_sql, p) => { params = p; return {}; }, readProviderLimit(DAILY_429), '');
  assert.strictEqual(params[0], 'qwen/qwen3.8-27b');
});

// ---------------------------------------------------------------- the owner-facing read
//
// `ai_budget.message` stores the provider's full text on purpose - it is the line a human
// reads when something is baffling. But that text opens with the account's organization id
// and ends with an upsell URL, and /api/ai/budget answers a browser. describeBudget() is the
// scrubbing that makes storing it safe; a reader that forwarded the column would undo it.

test('readBudgets never carries the provider message to a browser', async () => {
  const ORG = 'org_01knw804wven4s3xma9z411tz8';
  const stored = {
    model: 'qwen/qwen3.8-27b', kind: 'per-day', http_status: 429,
    message: `Rate limit reached for model \`qwen/qwen3.8-27b\` in organization \`${ORG}\` on tokens per day (TPD): Limit 200000, Used 198409. Need more tokens? Upgrade at https://console.groq.com/settings/billing`,
    limit_tokens: 8000, remaining_tokens: 311, daily_limit_tokens: 200000, daily_used_tokens: 198409,
    resets_at: new Date('2026-10-08T14:52:00Z'), seen_at: new Date('2026-10-08T14:42:00Z'),
  };
  const rows = await readBudgets(async () => ({ rows: [stored] }));
  assert.equal(rows.length, 1);
  const wire = JSON.stringify(rows);
  assert.ok(!wire.includes(ORG), 'the organization id must not leave the process');
  assert.ok(!wire.includes('console.groq.com'), 'nor the provider upsell link');
  assert.ok(!('message' in rows[0]), 'and there must be no message field to smuggle it back later');
  // Everything the budget bar actually renders is still there.
  assert.equal(rows[0].dailyUsed, 198409);
  assert.equal(rows[0].dailyLimit, 200000);
  assert.equal(rows[0].perMinuteRemaining, 311);
  assert.equal(typeof rows[0].resetsAt, 'number');
});

test('readBudgets answers empty rather than throwing when the table is not there', async () => {
  const rows = await readBudgets(async () => { throw Object.assign(new Error('no table'), { code: '42P01' }); });
  assert.deepEqual(rows, [], 'a database one migration behind must not break the Settings screen');
  assert.deepEqual(await readBudgets(null), []);
});

test('the budget route does not select the message column at all', () => {
  // Belt and braces: the field is absent from the query, so even a future change that stops
  // shaping rows by hand cannot start sending account identifiers to the client.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'aiBudget.cjs'), 'utf8');
  const read = src.slice(src.indexOf('async function readBudgets'), src.indexOf('module.exports'));
  assert.doesNotMatch(read, /select[^\n]*\bmessage\b/, 'message is not selected by the owner-facing read');
});

// ---------------------------------------------------------------- the daily figure surviving a good answer
//
// The daily ceiling only ever appears inside a 429, so a successful caption answer carries no daily
// numbers at all. Storing that answer as a whole row replaced the daily columns with nulls and the
// Settings bar went from "198,409 of 200,000 used today" to nothing - the panel losing the only
// number the owner was watching, precisely when they had started posting again.
test('a snapshot with no daily figures keeps the daily figures already stored', async () => {
  let sql = '';
  let params = null;
  const query = async (s, p) => { sql = s; params = p; return { rowCount: 1 }; };
  await recordBudget(query, readProviderLimit({ status: 200, headers: headers({ 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '5145' }), message: '' }), 'qwen/qwen3.8-27b');
  assert.match(sql, /daily_limit_tokens = coalesce\(excluded\.daily_limit_tokens, ai_budget\.daily_limit_tokens\)/,
    'the daily ceiling survives a good answer');
  assert.match(sql, /daily_used_tokens = coalesce\(excluded\.daily_used_tokens, ai_budget\.daily_used_tokens\)/,
    'and so does the daily usage');
  assert.strictEqual(params[6], null, 'the new answer still carries no daily numbers of its own');
});

test('the daily figure keeps the time it was read, not the time of the newest answer', async () => {
  let sql = '';
  const query = async (s) => { sql = s; return { rowCount: 1 }; };
  await recordBudget(query, readProviderLimit(DAILY_429), 'qwen/qwen3.8-27b');
  assert.match(sql, /daily_seen_at/, 'the row records when the daily numbers were seen');
  // A row that does not refresh this would be indistinguishable from a live figure, and a stale
  // "1,591 left" is the kind of number that makes someone post into a wall.
  assert.match(sql, /daily_seen_at = coalesce\(excluded\.daily_seen_at, ai_budget\.daily_seen_at\)/,
    'and a good answer does not stamp it as if it were new');
});

test('readBudgets hands the client the daily timestamp alongside the daily numbers', async () => {
  const rows = await readBudgets(async () => ({ rows: [{
    model: 'm', kind: 'none', http_status: 200, limit_tokens: 8000, remaining_tokens: 5145,
    daily_limit_tokens: 200000, daily_used_tokens: 198409, resets_at: null,
    daily_seen_at: '2026-10-08T17:06:50.000Z', seen_at: '2026-10-08T17:12:00.000Z',
  }] }));
  assert.equal(rows[0].dailyUsed, 198409, 'the daily figures are readable even though kind is "none"');
  assert.equal(typeof rows[0].dailySeenAt, 'number');
  assert.ok(rows[0].dailySeenAt < rows[0].seenAt, 'and the client can tell they are older than the last answer');
});

test('the migration that adds the daily timestamp adds a column and nothing else', () => {
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../localdb.cjs'), 'utf8');
  const at = src.lastIndexOf('v14');
  assert.ok(at > -1, 'there is a v14 migration');
  // Read the statements it runs, not the prose around them: a comment that says "no token is
  // touched" is a claim, and only the SQL can prove it.
  // End at this migration's closing brace, not at the end of the array: a later
  // migration is a separate block and must not be dragged into this assertion.
  const block = src.slice(at, src.indexOf('\n  },\n', at));
  const sqls = [...block.matchAll(/p\.query\(`([\s\S]*?)`\)/g)].map((m) => m[1]);
  assert.equal(sqls.length, 1, JSON.stringify(sqls));
  assert.match(sqls[0], /^alter table ai_budget add column if not exists daily_seen_at timestamptz$/i,
    'exactly one additive column statement on the app\'s own table');
  assert.doesNotMatch(sqls[0], /drop|delete|truncate|update|insert|alter column/i, 'the statement changes nothing that exists');
  assert.doesNotMatch(sqls[0], /accounts|fb_pages|access_token|queue/i, 'and it never names a table holding the owner\'s pages or rows');
  // Re-runnable, because this migration runs again on any boot of a schema that is behind, and it
  // must be a no-op on a column that is already there rather than an error that stops the app.
  assert.match(sqls[0], /if not exists/i, 'idempotent by wording, not by luck');
});

test('the budget bar still shows the daily number when the last answer was a good one', () => {
  const fs = require('fs');
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  const at = appjs.indexOf('async function loadAiBudget');
  const body = appjs.slice(at, at + 2400);
  assert.doesNotMatch(body, /worst\.kind === 'per-day' && worst\.dailyLimit/,
    'the daily line is no longer gated on the last answer being a refusal');
  assert.match(body, /dailySeenAt|as of/i, 'and it says when the figure was read');
});
