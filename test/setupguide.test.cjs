const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');

test('the guide asks for the five stages in the order the owner described', () => {
  const order = ['Pick your timezone', 'Choose the folder', 'videos in the queue', 'Check the token', 'Start auto-pilot'];
  const at = order.map(s => appjs.indexOf(s));
  assert.ok(at.every(i => i > -1), 'every stage must be present');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'the steps must be declared in walking order');
});

test('step state comes from the saved settings and the live queue, not the form', () => {
  assert.match(appjs, /state\.settings = s;/, 'loadSettings must publish what the server actually holds');
  assert.match(appjs, /const s = state\.settings;/, 'setupSteps reads the saved snapshot');
  assert.match(appjs, /allRows\.filter\(r => r\.status === 'queued'\)\.length/, 'the queue step counts real queued rows');
});

test('Start auto-pilot is one action that saves, is gated, then schedules', () => {
  const start = appjs.slice(appjs.indexOf("$('setupStart')"), appjs.indexOf('async function verifyPageToken'));
  assert.ok(start.length > 100, 'the setupStart handler must exist');
  assert.match(start, /body\.auto_schedule = true/, 'it turns auto-pilot on as part of the one click');
  assert.match(start, /api\('\/api\/settings'/);
  assert.match(start, /api\('\/api\/schedule\/apply'/, 'and it puts the whole queue on the saved times');
  assert.match(start, /e\.status === 409/, 'a refused token check must reach the user');
  assert.match(start, /await loadSettings\(\)/, 'the guide must re-read saved state, not trust the form');
});

test('a token verified for one page cannot vouch for the next page', () => {
  const sw = appjs.slice(appjs.indexOf('function switchPage'), appjs.indexOf('function switchPage') + 900);
  assert.match(sw, /state\.tokenCheck = undefined;/);
});

test('the retired button names are gone from every surface the user reads', () => {
  for (const [name, src] of [['index.html', html], ['app.js', appjs], ['README.md', readme]]) {
    assert.doesNotMatch(src, /Spread All Queued/, `${name} still advertises a button that no longer exists`);
    assert.doesNotMatch(src, /Post All Now/, `${name} still advertises a renamed button`);
  }
});

test('the duplicate spread controls are behind a disclosure, not beside each other', () => {
  const queueCard = html.slice(html.indexOf('id="queueCard"'), html.indexOf('id="reportsCard"'));
  const primary = queueCard.slice(0, queueCard.indexOf('<details'));
  assert.ok(!primary.includes('id="scheduleAll"'), 'scheduleAll must not sit in the primary toolbar');
  assert.ok(!primary.includes('id="postAll"'), 'postAll belongs in More queue actions');
  const previewCard = html.slice(html.indexOf('id="previewCard"'), html.indexOf('id="previewCard"') + 3000);
  assert.ok(previewCard.indexOf('details') < previewCard.indexOf('id="bulkSpread"'), 'campaign spread must be inside its disclosure');
});

test('the guide refreshes when the things it reports on change', () => {
  const callSites = (appjs.match(/renderSetupGuide\(\)/g) || []).length;
  assert.ok(callSites >= 4, `expected the guide to be re-rendered from settings, queue, switch and failure paths; found ${callSites}`);
  const rq = appjs.slice(appjs.indexOf('async function refreshQueue'), appjs.indexOf('async function refreshQueue') + 1600);
  assert.match(rq, /renderSetupGuide\(\);\n\s*const sig =/, 'queue counts must update before the early return');
});

// ---------- Video-grounded captions: the owner-facing half ----------
// A caption can be refused for eight reasons and the reel posts anyway, so the only thing
// standing between the owner and "this app is broken" is a sentence they can act on. These
// tests are source contracts because client behaviour cannot be driven without a browser -
// the same convention test/batchedimport.test.cjs uses.

test('caption failures explain themselves instead of showing a blank or a guess', () => {
  assert.match(appjs, /not-grounded/);
  assert.match(appjs, /did not match what it saw/i);
  assert.match(appjs, /caption-owner/, 'the owner can type the line themselves');
  assert.match(appjs, /aiVisionModel/);
  assert.match(server, /app\.get\('\/api\/ai\/models'/, 'the model list comes from the account, not a hardcoded option list');
  assert.doesNotMatch(server, /llama-3\.3-70b-versatile/, 'the retired default must not come back as a hardcoded choice');
});

test('the row-level note takes the ratified reason map with it instead of re-deriving one', () => {
  // Task 5 left one map in the client and warned Task 6 not to make a second. A second map is
  // how a new reason reaches an owner as a bare machine word.
  assert.equal((appjs.match(/'no-ffmpeg'\s*:/g) || []).length, 1,
    'exactly one reason -> sentence map may exist in public/app.js');
  const at = appjs.indexOf('function captionSentence');
  assert.ok(at > -1, 'the map is read through one helper, so the toast and the row cannot disagree');
  const helper = appjs.slice(at, at + 400);
  assert.match(helper, /CAPTION_REASON_SENTENCES\[/);
  // the fallback is a sentence too: an unknown reason is never printed as a word
  assert.doesNotMatch(helper, /\$\{reason\}/, 'the machine word must not become the message');

  const row = appjs.slice(appjs.indexOf('function captionWarnHtml'), appjs.indexOf('function renderQueueList'));
  assert.match(row, /captionSentence\(r\.caption_reason\)/, 'the row shows the map sentence for this row reason');
  assert.doesNotMatch(row, /\$\{r\.caption_reason\}/, 'and never the raw column');
  assert.match(row, /esc\(seen\)/, 'seen is model-supplied text and goes through esc()');
  assert.match(row, /if \(r\.caption\)/, 'a row that already carries a caption gets no lecture');
  assert.match(row, /maxlength="300"/, 'one line, as long as the app asks the model for');
  assert.match(row, /data-act="capfix"/, 'with its own save button, not a hidden second door');
  assert.match(appjs.slice(appjs.indexOf('function rowHtml'), appjs.indexOf('function renderQueueList')), /captionWarnHtml\(r\)/,
    'the note is rendered inside the existing row, from the columns select * already returns');
});

test('a caption and a failed attempt are two facts about two different things', () => {
  // The precedence Task 5 wrote down: caption + caption_source + caption_grounded describe the
  // text that is DISPLAYED; caption_reason describes the LAST ATTEMPT. A row carrying both is
  // expected, not a contradiction, and the UI must never render it as "this attempt worked".
  const own = appjs.slice(appjs.indexOf('function captionOwnerLine'), appjs.indexOf('function captionWarnHtml'));
  assert.match(own, /'owner'/, 'owner text is named as the owner\'s');
  assert.match(own, /'vision'/, 'an accepted model caption is named as the app checking it');
  assert.match(own, /caption_source|source/, 'attribution comes from caption_source, never from inference');
  const row = appjs.slice(appjs.indexOf('function captionWarnHtml'), appjs.indexOf('function renderQueueList'));
  assert.match(row, /captionOwnerLine\(r\.caption_source\)/, 'the displayed text is attributed');
  assert.match(row, /attempt/i, 'and the failed attempt is described as the attempt, separately');
  assert.doesNotMatch(row, /caption_grounded/, 'grounded is not a thing the owner is shown a boolean of');
});

test('the model dropdowns list what the account offers, and say so when they cannot', () => {
  const fill = appjs.slice(appjs.indexOf('function fillModelSelect'), appjs.indexOf('function renderAiModels'));
  assert.ok(fill.length > 100, 'one helper fills a model select');
  assert.match(fill, /esc\(m\)/, 'a model id arrives from the provider: it is escaped like every other foreign string');
  assert.match(fill, /not on this account|sees the video/, 'a saved model the account no longer offers is shown AS wrong, not quietly swapped');
  const render = appjs.slice(appjs.indexOf('function renderAiModels'), appjs.indexOf('async function loadAiModels'));
  assert.match(render, /\$\('aiModel'\)/, 'the text-model select is populated too, not only the new one');
  assert.match(render, /\$\('aiVisionModel'\)/);
  assert.match(render, /no-api-key/, 'with no key the note says so instead of showing a list that lies');
  assert.match(appjs, /ai_vision_model: \$\('aiVisionModel'\)/, 'the chosen vision model is part of what is saved');
  assert.match(appjs, /loadAiModels\(/, 'and the list is asked wherever settings are fetched');
});

test('the settings markup no longer hardcodes a model this account may not have', () => {
  const ai = html.slice(html.indexOf('id="aiCard"'), html.indexOf('id="folderCard"'));
  assert.ok(ai.length > 400, 'the AI card was found');
  assert.doesNotMatch(ai, /llama-3\.3-70b-versatile/, 'the retired default is not offered in markup');
  assert.doesNotMatch(ai, /<option value=/, 'no option list in the markup: the account fills both selects at runtime');
  assert.match(ai, /<select id="aiModel"><\/select>/, 'the text-model select starts empty on purpose');
  assert.match(ai, /id="aiVisionModel"/);
  assert.match(ai, /id="aiModelNote"/);
  assert.match(ai, /frames/, 'and the copy says where a caption comes from');
  assert.doesNotMatch(ai, /metadata\.json/, 'the card no longer claims captions come from a sidecar file the owner does not have');
});

test('an accepted caption that was not written to the row is not toasted as saved', () => {
  // The route answers `saved` for exactly this question: ok:true with rowCount 0 or a write
  // error means the gate liked the text and the row does not carry it.
  const at = appjs.indexOf("const aiBtn = row.querySelector('[data-act=ai]')");
  assert.ok(at > -1, 'the per-row AI handler exists');
  const h = appjs.slice(at, at + 1800);
  assert.match(h, /!r\.saved/, 'the client reads the saved field the route already returns');
  assert.ok(h.indexOf('!r.saved') < h.indexOf('AI caption generated'), 'the success toast comes after the saved check');
  assert.ok(h.indexOf('!r.saved') < h.indexOf('ta.value'), 'and the caption box is not filled with a caption that landed nowhere');
  assert.match(h, /showToast\(captionRefusalMessage\(r\), 'warning'\)/, 'a refusal still travels the one toast path');
});

test('the one-line caption box keeps what the owner typed when the save fails', () => {
  const at = appjs.indexOf("data-act=capfix]");
  assert.ok(at > -1, 'the save button is bound with the rest of the row');
  const h = appjs.slice(at, at + 1400);
  assert.match(h, /owner-caption/, 'from its own input');
  assert.match(h, /if \(!text\)/, 'an empty box is answered, not posted');
  assert.match(h, /catch \(e\)/, 'a save that failed is reported through the same toast helper');
  assert.doesNotMatch(h, /value = ''/, 'and the typed line is never cleared on a failure');
  assert.match(h, /caption-owner/, 'to the owner door, which stores it as trusted');
});

test('nothing in the caption UI can hold a reel back', () => {
  // Information, not a gate: the row keeps its Post Now button, its schedule and its place in
  // the queue whatever the caption did or did not say.
  assert.ok(appjs.includes('function captionWarnHtml'), 'the row note exists before it can be checked for gating');
  const row = appjs.slice(appjs.indexOf('function captionWarnHtml'), appjs.indexOf('function renderQueueList'));
  assert.doesNotMatch(row, /disabled|hide\(|classList/, 'the note disables nothing');
  assert.doesNotMatch(row, /method: 'POST', body: JSON\.stringify\(\{ pageId: state\.currentPageId \}\)\)/, 'it never touches the post path');
  const qrow = appjs.slice(appjs.indexOf('function rowHtml'), appjs.indexOf('function renderQueueList'));
  assert.match(qrow, /data-act="now"/, 'Post Now is still there beside it');
});

test('the frames the captions write are pruned by the pass that already runs', () => {
  // RULING-19: frameExtract puts JPEGs under <data dir>/frames/ and nothing deleted them, so a
  // busy page grows forever. The fix hooks the existing daily retention pass - it must not add a
  // second scheduler and must not add a setting nobody asked for.
  const pass = server.slice(server.indexOf('async function runRetention()'), server.indexOf('function startRetention'));
  assert.ok(pass.length > 200, 'the retention pass was found');
  assert.match(pass, /retention\.pruneFramesDir\(/, 'deletion goes through the tested pruner, not an ad-hoc loop');
  assert.match(pass, /captionFramesDir\(\)/, 'and it prunes the directory the caption writer actually writes to');
  assert.match(pass, /retentionDays: limits\.retentionDays/, 'with the window the pass already normalised - no new setting');
  assert.doesNotMatch(pass, /setInterval|setTimeout/, 'the prune adds no timer of its own');
  assert.equal((server.match(/startFramesPrune|framesPruneTimer|pruneFrames\(\)/g) || []).length, 0,
    'no second scheduler for frames');
});

// ---------- The retired default (Task 8) ----------
// Measured against the owner's Groq account on 2026-10-04: `llama-3.3-70b-versatile` was the
// stored default in every one of their five pages and is not a model the account offers, so every
// caption this app ever wrote came from a fallback the UI never mentioned. Below is the contract
// that keeps it from coming back - in the schema for fresh installs, in the migration array for
// databases that already have the column, and in the one JS default the app actually INSERTs.

test('no stored default points at a model the account does not have', () => {
  const ldb = fs.readFileSync(path.join(ROOT, 'localdb.cjs'), 'utf8');
  assert.doesNotMatch(ldb, /default 'llama-3\.3-70b-versatile'/,
    'silent fallback from an unreachable default is how every caption so far was written');
  assert.match(ldb, /default 'openai\/gpt-oss-120b'/);
  // BOTH column definitions, not one. `settings` and `page_settings` each carry an ai_model
  // default; fixing one table and leaving the other is the same bug with fewer rows to show it.
  assert.equal((ldb.match(/default 'openai\/gpt-oss-120b'/g) || []).length, 2,
    'the settings and page_settings ai_model defaults must both name the reachable model');
});

test('the dead-default repair is an appended v11, not an edit inside a migration already applied', () => {
  // v10 is already applied on the owner's fb_poster, and runMigrations() starts at
  // max(version)+1 - so a repair written into v10 (or v2/v3) can never run there. The array is
  // append-only and the version is the position, which is what this test reads.
  const ldb = fs.readFileSync(path.join(ROOT, 'localdb.cjs'), 'utf8');
  const list = ldb.slice(ldb.indexOf('const MIGRATIONS = ['), ldb.indexOf('\n];'));
  assert.ok(list.length > 2000, 'the MIGRATIONS array was found');
  const entries = list.split(/(?=^ {2}async \(p\) => \{)/m).slice(1);
  assert.ok(entries.length >= 11, `the array must still hold every version by position, saw ${entries.length}`);
  // Only executable statements are compared: the retired name appears in explanatory comments,
  // and a comment is not what runs against the owner's database.
  const sqlOf = (chunk) => chunk.split(/\r?\n/).filter((l) => /^\s*await p\.query\(/.test(l)).join('\n');
  const before = sqlOf(entries.slice(0, entries.length - 1).join('\n'));
  assert.ok(!before.includes('llama-3.3-70b-versatile'),
    'no already-applied migration may be edited to write the retired model - append a version instead');

  const repair = sqlOf(entries[10]);
  assert.match(repair, /update settings set ai_model = 'openai\/gpt-oss-120b' where ai_model = 'llama-3\.3-70b-versatile'/,
    'v11 must move the rows the changed defaults cannot reach');
  assert.match(repair, /update page_settings set ai_model = 'openai\/gpt-oss-120b' where ai_model = 'llama-3\.3-70b-versatile'/);
  // Narrow, because this runs against the owner's live data: only rows that still carry the
  // retired value. A page whose owner picked some other model is left alone.
  for (const stmt of repair.split(/\r?\n/).filter((l) => /update .* set ai_model/.test(l))) {
    assert.match(stmt, /where ai_model = 'llama-3\.3-70b-versatile'`,?$|where ai_model = 'llama-3\.3-70b-versatile'`/,
      `an unconditional update would overwrite a model the owner chose: ${stmt.trim()}`);
  }
});

test('the model the app writes when a save carries no model id is one the account can reach', () => {
  // DEFAULT_SETTINGS.ai_model is not a display fallback: savePageSettings/mergeSettings STORE it
  // into page_settings.ai_model whenever the request has no usable id - which is exactly what a
  // Settings save does when the account's model list could not be fetched. Left at the retired
  // value, it regrew what the v11 migration repaired.
  const { DEFAULT_SETTINGS } = require(path.join(ROOT, 'scheduling.cjs'));
  const { TEXT_MODEL } = require(path.join(ROOT, 'aicaption.cjs'));
  assert.notStrictEqual(DEFAULT_SETTINGS.ai_model, 'llama-3.3-70b-versatile',
    'the stored default must not be the model this account does not have');
  assert.strictEqual(DEFAULT_SETTINGS.ai_model, TEXT_MODEL,
    'one place a text model id lives: a second copy is how a default goes stale unnoticed');
  assert.strictEqual(DEFAULT_SETTINGS.ai_vision_model, '',
    'the vision default stays "whatever aicaption says", not a name repeated here');
});

