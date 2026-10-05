const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const appjs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.cjs'), 'utf8');

// The client's reason -> sentence map, read out of the source it lives in. public/app.js is a
// browser script, not a module, so this is the only way to ask the map what it holds - and the
// alternative (a hand-typed copy of the eight reasons in this file) is exactly the drift these
// tests exist to catch. Entries are one per line:
//   'reason': { why: 'the fact', action: 'the door', needs: 'box' },
function captionMapEntries() {
  const at = appjs.indexOf('const CAPTION_REASON_SENTENCES');
  if (at < 0) return [];
  const block = appjs.slice(at, appjs.indexOf('\n};', at));
  return [...block.matchAll(/'([a-z-]+)':\s*\{(.*)\},?/g)].map((m) => ({
    reason: m[1],
    why: (m[2].match(/why:\s*'([^']*)'/) || [])[1] || '',
    action: (m[2].match(/action:\s*'([^']*)'/) || [])[1] || '',
    needs: (m[2].match(/needs:\s*'([^']*)'/) || [])[1] || '',
  }));
}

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
  assert.match(row, /captionSentence\(r\.caption_reason,\s*doors\)/, 'the row shows the map sentence for this row reason, with the doors this row renders');
  assert.doesNotMatch(row, /\$\{r\.caption_reason\}/, 'and never the raw column');
  assert.match(row, /esc\(seen\)/, 'seen is model-supplied text and goes through esc()');
  assert.match(row, /if \(r\.caption\)/, 'a row that already carries a caption gets no lecture');
  assert.match(row, /maxlength="300"/, 'one line, as long as the app asks the model for');
  assert.match(row, /data-act="capfix"/, 'with its own save button, not a hidden second door');
  assert.match(appjs.slice(appjs.indexOf('function rowHtml'), appjs.indexOf('function renderQueueList')), /captionWarnHtml\(r\)/,
    'the note is rendered inside the existing row, from the columns select * already returns');
});

test('a refusal line never promises a door the row does not draw', () => {
  // The flagship state of this feature: a row that carries a visible caption AND a failed last
  // attempt. The note says what the attempt was and, by construction, draws NO input ("leave the
  // box alone"). A sentence ending "- type one line below instead" there - or on a posted row,
  // where neither the input nor the 🤖 AI button exists - instructs the owner to type into a box
  // that is not on the screen, which is the one contradiction this UI must not produce.
  const entries = captionMapEntries();
  assert.equal(entries.length, 8, 'the map holds one entry per ratified reason, with its door named');
  for (const { reason, why, action, needs } of entries) {
    // The gated half is `action`. An instruction smuggled into `why` would be printed whatever
    // the row renders, which is how the bug came back while every sentence still looked correct.
    assert.doesNotMatch(why, /type one line|ask for it|ask again|try again|below instead/i,
      `${reason} hides an instruction in the half of the sentence that is never gated`);
    if (action) {
      assert.ok(['box', 'ask', 'settings'].includes(needs),
        `${reason} names an action without naming the door it needs, so it can never be dropped`);
    }
  }

  const row = appjs.slice(appjs.indexOf('function captionWarnHtml'), appjs.indexOf('function renderQueueList'));
  const doors = row.match(/const doors = \{([^}]*)\}/);
  assert.ok(doors, 'the row decides which doors it renders before it writes any sentence');
  assert.match(doors[1], /ask:\s*editable/, 'ask is the AI button, which rowHtml gives only to queued and failed rows');
  assert.match(doors[1], /box:\s*editable && !r\.caption/, 'box is the one-line input, drawn only under a row with no caption');
  assert.ok(row.indexOf('const doors') < row.indexOf('if (r.caption)'), 'decided once, so the stale branch cannot forget it');
  assert.match(row, /captionSentence\(r\.caption_reason,\s*doors\)/, 'both branches write the sentence from those doors');
  // The toast is the map's other reader and calls it with no doors on purpose: that line fires
  // from the AI button the owner has just pressed, on a row that carries its own caption box.
  assert.match(row, /captionOwnerLine\(r\.caption_source\)/, 'the stale line still attributes the caption it is showing');
});

test('the client sentence map is derived from the server reason set, in both directions', () => {
  // Nothing else connects the eight reasons captionCompose will answer with to the sentences the
  // owner reads. A ninth reason added server-side would still render - as the generic fallback,
  // which is never blank but is not actionable either, and actionability is the entire point.
  const { GROUND_REASONS } = require(path.join(ROOT, 'captionCompose.cjs'));
  const keys = captionMapEntries().map(e => e.reason);
  assert.equal(keys.length, GROUND_REASONS.size, 'one client sentence per server reason, no more');
  assert.deepEqual([...keys].sort(), [...GROUND_REASONS].sort(),
    'the client map and the ratified reason set are the same eight names');
  // the fallback exists, and it is a sentence rather than the machine word
  assert.match(appjs, /CAPTION_NO_SENTENCE\s*=\s*\{[^}]*why:\s*'[^']{15,}/, 'an unknown reason still gets words');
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
  assert.ok(fill.includes('sel.innerHTML') && fill.length > 300, 'one helper builds the option list');
  assert.match(fill, /esc\(m\)/, 'a model id arrives from the provider: it is escaped like every other foreign string');
  const render = appjs.slice(appjs.indexOf('function renderAiModels'), appjs.indexOf('async function loadAiModels'));
  assert.match(render, /\$\('aiModel'\)/, 'the text-model select is populated too, not only the new one');
  assert.match(render, /\$\('aiVisionModel'\)/);
  assert.match(render, /no-api-key/, 'with no key the note says so instead of showing a list that lies');
  assert.match(appjs, /ai_vision_model: \$\('aiVisionModel'\)/, 'the chosen vision model is part of what is saved');
  assert.match(appjs, /loadAiModels\(/, 'and the list is asked wherever settings are fetched');
});

test('the wrong-saved-model marker is a claim about the account, and only the account may make it', () => {
  const fill = appjs.slice(appjs.indexOf('function fillModelSelect'), appjs.indexOf('function renderAiModels'));
  // Asserted one at a time. The contract used to be `not on this account|sees the video`, and
  // " (sees the video)" is emitted by the very same line for the vision model, so the alternation
  // was unfalsifiable: deleting the marker - the whole reason a stale saved model is shown instead
  // of swapped - left the suite green.
  assert.match(fill, /not on this account/, 'a saved model the account no longer offers is shown AS wrong, not quietly swapped');
  assert.match(fill, /\(sees the video\)/, 'and the model that reads the clip is labelled as the one that reads it');

  const lines = fill.split('\n').filter(l => l.includes('not on this account'));
  assert.equal(lines.length, 1, 'exactly one expression prints the marker, so exactly one gate covers it');
  assert.match(lines[0], /listed\s*&&/, 'and it prints only while the named gate is open');
  const gate = fill.match(/const listed = ([^;]+);/);
  assert.ok(gate, 'the gate is one flag, decided where both lists are in hand');
  // models.length is what the ACCOUNT returned; list.length counts the options about to be drawn,
  // which the saved-but-unofferable name has already made non-zero. A gate on the rendered list
  // would mark a single saved name "not on this account" from an account that said nothing at all.
  assert.match(gate[1], /models\.length\s*>\s*0/, 'the gate asks the account list, never the rendered option list');
  assert.match(gate[1], /&&/, 'as a conjunct with the rest, not on its own');
  assert.match(fill, /!models\.includes\(m\)/, 'and it fires only for a name the account did not return');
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

// The frames-prune contract lives in test/retention.test.cjs, next to the module it prunes with:
// it is the daily retention pass's subject, not the setup guide's, and asserting the same
// runRetention slice in two files is how one edit ends up needing two green tests to agree.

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
  // The repair is version 11, index 10; everything already applied to the owner's database is
  // the ten entries before it. That index must stay a literal: `entries.length - 1` looks
  // equivalent, but the day someone appends v12 it starts INCLUDING v11 - whose own WHERE
  // clause names the retired model - so this guard would fail on correct code and get deleted
  // by whoever tripped it. A guard that fires on legitimate work is not a guard.
  const REPAIR_INDEX = 10;
  const before = sqlOf(entries.slice(0, REPAIR_INDEX).join('\n'));
  assert.ok(!before.includes('llama-3.3-70b-versatile'),
    'no already-applied migration may be edited to write the retired model - append a version instead');

  const repair = sqlOf(entries[REPAIR_INDEX]);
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

