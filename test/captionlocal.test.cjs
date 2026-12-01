// The free caption path. Everything here runs without ffmpeg, without a key and without the
// internet: the writer is a pure function over facts it was handed, and the tests below are the
// contract that keeps it that way.
//
// The rule this file exists to enforce is narrower than "write a good caption". It is: a caption
// may only contain what it was GIVEN. The paid path got that property from a gate that checked the
// model's output after the fact; this path gets it from having nothing else to say. So the tests
// are mostly about what must NOT appear - and a banned-noun test is only worth writing if the noun
// is one a model really invented, which is why the list below is the words the refusal log named.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const L = require('../captionLocal.cjs');
const C = require('../captionCompose.cjs');

// The clip I measured off the owner's own file with the bundled ffmpeg:
// 576x1024, 87.3s, 30fps, mean luma 114/255, SATAVG ~20, HUEMED ~140, no sharp frame changes.
const FACTS = {
  width: 576, height: 1024, durationS: 87.3, fps: 30,
  brightness: 114, saturation: 20, hue: 140, lightJumps: 0, samples: 175,
};
const PAGE = { pageName: 'Curio Animals', folderWords: ['curio', 'animals'] };

const wordsOf = (s) => String(s).toLowerCase().match(/[a-z][a-z']+/g) || [];

// The nouns the paid model was caught inventing, taken from the refusals in the owner's own log.
const BANNED = ['lion', 'horse', 'zebra', 'dog', 'puppy', 'beach', 'parade', 'sunset', 'grassland',
  'monkey', 'elephant', 'jungle', 'savannah', 'river', 'owner', 'rescue', 'veterinarian'];

// ------------------------------------------------------------------------ the pure writer

test('measured facts become a caption that repeats only what was measured', () => {
  const r = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed: 'a1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.caption, /87 seconds/, 'the length is a number off the file');
  assert.match(r.caption, /daylight|bright|indoor|low light/i, 'luma 114 of 255 is a light band, not a guess');
  assert.match(r.caption, /never jumps|evenly lit|jumps and settles|hard light changes/i, 'the luma-jump count is a measured fact too');
  assert.match(r.caption, /curio/i, 'the page\'s own word is the only subject it may use');
  // Orientation is a fact about the file and belongs in the evidence line, not in a Reel caption
  // where every clip is vertical anyway.
  assert.match(L.factsToSeen(FACTS), /576x1024/);
});

test('it never names an animal, a place or a moment it was not given', () => {
  const inputs = [
    { ...PAGE, facts: FACTS, seed: 'a1' },
    { ...PAGE, facts: { ...FACTS, brightness: 28, hue: 20, lightJumps: 7 }, seed: 'b2' },
    { pageName: 'Cute kitty Page', folderWords: ['cute', 'kitty'], facts: FACTS, seed: 'c3' },
    { pageName: 'N Nail Art Machine', folderWords: ['nail', 'art', 'machine'], facts: FACTS, seed: 'd4' },
    { pageName: 'TimeForge', folderWords: [], facts: null, seed: 'e5' },
  ];
  for (const input of inputs) {
    const r = L.writeLocalCaption(input);
    const seen = wordsOf(`${r.caption} ${r.tags.join(' ')}`);
    for (const banned of BANNED) {
      assert.ok(!seen.includes(banned), `${JSON.stringify(input.seed)} produced "${banned}": ${r.caption}`);
    }
  }
});

test('every word in the caption comes from its own templates or from the page it was given', () => {
  const allowed = new Set([...L.LOCAL_VOCAB, ...wordsOf(PAGE.pageName), ...PAGE.folderWords]);
  const r = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed: 'a1' });
  for (const w of wordsOf(r.caption)) {
    assert.ok(allowed.has(w), `"${w}" is in no template and is not the page's own word: ${r.caption}`);
  }
  // The tags have their own rule - they are concatenations of the page's words, tested below.
  for (const t of r.tags) {
    assert.ok(PAGE.folderWords.some((w) => t.replace(/^#/, '').includes(w)), `${t} is not the page's word`);
  }
});

test('the same clip always writes the same caption, and three clips on one page do not read alike', () => {
  const one = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed: 'id-one' }).caption;
  const again = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed: 'id-one' }).caption;
  assert.equal(one, again, 'reproducible: a test and a rerun must agree');
  const three = ['id-one', 'id-two', 'id-three']
    .map((seed) => L.writeLocalCaption({ ...PAGE, facts: FACTS, seed }).caption);
  assert.equal(new Set(three).size, 3, `three posts on one page must not be the same paragraph:\n${three.join('\n')}`);
});

test('with nothing measured it says nothing about the picture', () => {
  const r = L.writeLocalCaption({ ...PAGE, facts: null, seed: 'x' });
  assert.equal(r.ok, true, 'a caption the owner can still post beats no caption');
  assert.equal(r.measured, false, 'the row has to be able to tell which kind it got');
  assert.doesNotMatch(r.caption, /seconds|light|colour|color|shot|take|vertical/, `picture words without a picture: ${r.caption}`);
  assert.match(r.caption, /curio/i, 'the page\'s own words are still all it may use');
});

test('every tag is built from the page\'s own words, and none is invented to reach three', () => {
  const r = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed: 'a1' });
  assert.ok(r.tags.length >= 1, 'a niche this specific is worth a tag');
  assert.ok(r.tags.length <= 5, `never more than the paid path is allowed: ${r.tags.join(' ')}`);
  assert.equal(new Set(r.tags).size, r.tags.length, `duplicate tag: ${r.tags.join(' ')}`);
  for (const t of r.tags) {
    const core = t.replace(/^#/, '');
    assert.match(t, /^#[a-z0-9]+$/, `${t} is not a postable hashtag`);
    assert.ok(PAGE.folderWords.some((w) => core.includes(w)), `${t} is not built from the page's own words`);
  }
  // A page with no words of its own must not be given trending tags it cannot support.
  const bare = L.writeLocalCaption({ pageName: 'TimeForge', folderWords: [], facts: FACTS, seed: 'z' });
  for (const t of bare.tags) assert.ok(/timeforge/.test(t), `${t} was invented for a page that gave nothing: ${bare.tags.join(' ')}`);
});

test('the owner asked for no tags, so not one # appears anywhere', () => {
  const r = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed: 'a1', tagsRequired: false });
  assert.deepEqual(r.tags, []);
  assert.doesNotMatch(r.caption, /#/, JSON.stringify(r));
});

test('it fits the same length ceiling the gate enforces', () => {
  for (const seed of ['a1', 'b2', 'c3', 'd4', 'e5', 'f6']) {
    const r = L.writeLocalCaption({ ...PAGE, facts: FACTS, seed });
    assert.ok(r.caption.length <= 500, `${seed} is ${r.caption.length} chars`);
    assert.ok(r.caption.length >= 24, `${seed} is too short to post: "${r.caption}"`);
  }
});

// ------------------------------------------------------------------------ the two helpers

test('folderWords keeps the niche and drops the plumbing', () => {
  assert.deepEqual(
    L.folderWords('D:\\TIKTOK CONTENT MANGEMENT\\NEW CONTENT\\#1 Curio animals\\Curio Animals'),
    ['curio', 'animals']);
  assert.deepEqual(L.folderWords('C:\\Users\\Faizan ahmed\\Downloads\\tiktok_wildlife7773_2026-08-17'), ['wildlife']);
  assert.deepEqual(L.folderWords('E:\\Facebook Projects\\Cute kitty Page'), ['cute', 'kitty']);
  assert.deepEqual(L.folderWords(''), [], 'a row imported from no folder gives the writer nothing, and must not crash it');
});

test('the facts are stored as the evidence sentence, in the column that already means that', () => {
  const seen = L.factsToSeen(FACTS);
  assert.match(seen, /576x1024/);
  assert.match(seen, /87/);
  assert.match(seen, /brightness 114/);
  assert.equal(L.factsToSeen(null), '', 'nothing measured is an empty evidence line, not a fake one');
});

test('signalstats output is read as means, and a moving camera is not mistaken for a cut', () => {
  const raw = [
    'frame:0    pts:0       pts_time:0',
    'lavfi.signalstats.YAVG=114.4',
    'lavfi.signalstats.SATAVG=19.69',
    'lavfi.signalstats.HUEMED=140',
    'lavfi.signalstats.YDIF=0',
    'frame:1    pts:1       pts_time:0.5',
    'lavfi.signalstats.YAVG=96.2',
    'lavfi.signalstats.SATAVG=22.1',
    'lavfi.signalstats.HUEMED=138',
    'lavfi.signalstats.YDIF=31',
  ].join('\n');
  const s = L.parseSignalstats(raw);
  assert.equal(s.samples, 2);
  assert.equal(s.brightness, 105, 'the mean of 114.4 and 96.2');
  assert.equal(s.saturation, 21);
  assert.equal(s.hue, 139);
  // 31 luma of movement is a camera that moved. Measured on this machine with the bundled binary:
  // a real black-to-white cut reads YDIF 219, a still pattern reads 0, and the busiest ordinary
  // motion test pattern topped out at 9.9 - so a threshold borrowed from motion would have made
  // "the light never jumps" false on nearly every clip in the queue.
  assert.equal(s.lightJumps, 0, 'a moving camera is not a luma jump');
  assert.equal(L.parseSignalstats('ffmpeg died here').samples, 0);
  assert.equal(L.parseSignalstats('').samples, 0);
});

test('a frame that jumps the way a hard cut jumps is counted, once per cut', () => {
  const raw = [
    'lavfi.signalstats.YAVG=0.5', 'lavfi.signalstats.YDIF=219',
    'lavfi.signalstats.YAVG=254', 'lavfi.signalstats.YDIF=0',
    'lavfi.signalstats.YAVG=254', 'lavfi.signalstats.YDIF=205',
  ].join('\n');
  const s = L.parseSignalstats(raw);
  assert.equal(s.samples, 3);
  assert.equal(s.lightJumps, 2, 'two frames jumped past the luma threshold');
});

// ------------------------------------------------------------------------ the mode, wired

// The default is a decision, not a side effect. `vision` stays the default because the owner has
// pages already set to it and switching them silently would spend nothing but explain everything
// differently; the free mode is chosen per page in Settings, and the settings write is the one the
// deploy does out loud, with a backup first.
test('the mode is recognised, and an unknown value still means vision', () => {
  assert.equal(C.captionMode({ ai_caption_mode: 'local' }), 'local');
  assert.equal(C.captionMode({ ai_caption_mode: 'LOCAL' }), 'local', 'case is not a fourth mode');
  assert.equal(C.captionMode({ ai_caption_mode: 'sideways' }), 'vision');
  assert.equal(C.captionMode({}), 'vision', 'the default must not move by accident');
});

test('the settings validator stores local mode, normalises it, and still refuses a mode it does not implement', () => {
  const { mergeSettings } = require('../scheduling.cjs');
  assert.equal(mergeSettings({ ai_caption_mode: 'local' }).ai_caption_mode, 'local');
  assert.equal(mergeSettings({ ai_caption_mode: ' Local ' }).ai_caption_mode, 'local');
  // An unreadable value lands on the mode this app has always fallen back to, not on the new one:
  // a page must never be moved by accident into a mode the owner never picked, in either direction -
  // a silent `local` would stop a paying page from ever asking the AI it was set up for.
  assert.equal(mergeSettings({ ai_caption_mode: 'free' }).ai_caption_mode, 'vision',
    'a mode this app does not implement must never be stored, or the page silently stops captioning');
});

test('no page is moved into the free mode by the code: switching is a settings write, per page', () => {
  // The feature ships OFF-until-picked. Flipping DEFAULT_SETTINGS or the column default would have
  // changed the behaviour of 28 connected pages the owner never asked to change, which is the one
  // thing this project's rules do not allow a feature to do as a side effect.
  const src = fs.readFileSync(require.resolve('../localdb.cjs'), 'utf8');
  assert.match(src, /ai_caption_mode text not null default 'vision'/, 'the column default is untouched');
  const { DEFAULT_SETTINGS } = require('../scheduling.cjs');
  assert.equal(DEFAULT_SETTINGS.ai_caption_mode, 'vision');
});

// The row's own columns. `caption_source` says WHO wrote the text, and the default in
// captionOutcome was written when there were only two writers: leaving it as it was would stamp a
// caption this machine measured as `vision` - a row claiming a Groq model wrote words it never saw,
// on the one path whose whole point is that it spent nothing.
test('the row records who wrote it: local, and only grounded when something was measured', () => {
  const o = C.captionOutcome({}, { ok: true, source: 'local', caption: 'Curio Animals, 87 seconds.', seen: '576x1024 · 87s', measured: true });
  assert.equal(o.source, 'local');
  assert.equal(o.grounded, true, 'the caption is a restatement of the measured evidence line');

  const wordsOnly = C.captionOutcome({}, { ok: true, source: 'local', caption: 'Curio Animals, again today.', seen: '', measured: false });
  assert.equal(wordsOnly.source, 'local');
  assert.equal(wordsOnly.grounded, false, 'nothing observed, nothing vouched for - exactly like the custom mode');

  const paid = C.captionOutcome({}, { ok: true, source: 'vision', caption: 'x', seen: 'y' });
  assert.equal(paid.source, 'vision', 'the paid path is unchanged');
  assert.equal(C.captionOutcome({}, { ok: true, caption: 'x', seen: 'y' }).source, 'vision',
    'and a compose with no source at all is still the vision mode');
});

test('the local outcome keeps the fact that it cost nothing, where the queue can read it', async () => {
  const r = await C.composeCaptionForRow(
    { id: 'r5', file_path: 'D:\\v\\a.mp4', file_name: 'a.mp4', file_hash: 'h', meta_context: '', page_id: 'p1' },
    { ai_caption_mode: 'local', pageName: 'Curio Animals' },
    { frames: async () => ({ ok: true, files: [{ path: 'f1.jpg' }] }), measure: async () => FACTS },
  );
  assert.equal(r.costTokens, 0);
  assert.equal(r.measured, true);
});

test('local mode writes a caption and never touches a provider', async () => {
  const explode = () => { throw new Error('a provider was called on the free path'); };
  const r = await C.composeCaptionForRow(
    { id: 'r1', file_path: 'D:\\v\\a.mp4', file_name: 'a.mp4', file_hash: 'h', meta_context: '', page_id: 'p1' },
    { ai_caption_mode: 'local', pageName: 'Curio Animals', sync_folder: 'D:\\x\\#1 Curio animals\\Curio Animals' },
    { frames: async () => ({ ok: true, files: [{ path: 'f1.jpg', bytes: 1, dataUrl: '' }] }), measure: async () => FACTS, model: explode, textModel: explode },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'local');
  assert.equal(r.costTokens, 0, 'the whole point, on the record');
  assert.equal(r.measured, true);
  assert.match(r.caption, /curio/i);
  assert.match(r.seen, /576x1024/, 'what it used as evidence is kept, same as the paid path');
});

test('local mode needs no API key, so a page with none still gets a caption', async () => {
  const r = await C.composeCaptionForRow(
    { id: 'r2', file_path: 'D:\\v\\a.mp4', file_name: 'a.mp4', file_hash: 'h', meta_context: '', page_id: 'p1' },
    { ai_caption_mode: 'local', pageName: 'Curio Animals' },
    { frames: async () => ({ ok: true, files: [{ path: 'f1.jpg' }] }), measure: async () => FACTS },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.notEqual(r.reason, 'no-api-key');
});

test('local mode with no file on disk still writes from the page words, and says it measured nothing', async () => {
  const r = await C.composeCaptionForRow(
    { id: 'r3', file_path: 'D:\\v\\gone.mp4', file_name: 'gone.mp4', file_hash: 'h', meta_context: '', page_id: 'p1' },
    { ai_caption_mode: 'local', pageName: 'Curio Animals' },
    {
      frames: async () => ({ ok: false, files: [], reason: 'missing-file', note: 'No video file at D:\\v\\gone.mp4' }),
      measure: () => { throw new Error('measure must not run when there is nothing to measure'); },
    },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.measured, false);
  assert.equal(r.costTokens, 0);
  assert.match(r.caption, /curio/i);
  assert.equal(r.source, 'local');
  assert.match(r.detail, /measured nothing|not measured|no file/i, 'the row must be able to say which kind it is');
});

test('the server installs the caption hook before it starts the scheduler', () => {
  const src = fs.readFileSync(require.resolve('../server.cjs'), 'utf8');
  const at = src.indexOf('setCaptionHook(prepareRowCaption)');
  const start = src.indexOf('startScheduler();');
  assert.ok(at > -1, 'the hook is installed');
  assert.ok(start > -1);
  assert.ok(at < start, 'before the first tick could post a row nobody prepared');
  assert.match(src, /if \(!needsLocalCaption\(s, row\)\) return null;/, 'and it only ever writes an empty box');
});

test('a folder import on a local-mode page asks the provider for nothing, at the route that used to', () => {
  // The burn was `autoGenerateCaptions` walking every new row through the vision model. It now asks
  // one question of one rule, so the import path cannot drift back to spending without the rule
  // changing in the file the test can see.
  const src = fs.readFileSync(require.resolve('../server.cjs'), 'utf8');
  const at = src.indexOf('async function autoGenerateCaptions');
  assert.ok(at > -1);
  const head = src.slice(at, at + 700);
  assert.match(head, /if \(!captionsAtImport\(s\)\) return/, 'the decision is the shared rule, not an inline test');
  assert.doesNotMatch(head, /ai_api_key/, 'the route does not re-derive it from the key either');
});

test('a measurement that fails is a words-only caption, not a refused one', async () => {
  const r = await C.composeCaptionForRow(
    { id: 'r4', file_path: 'D:\\v\\a.mp4', file_name: 'a.mp4', file_hash: 'h', meta_context: '', page_id: 'p1' },
    { ai_caption_mode: 'local', pageName: 'Curio Animals' },
    { frames: async () => ({ ok: true, files: [{ path: 'f1.jpg' }] }), measure: async () => null },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.measured, false);
});

// ------------------------------------------------------------------------ what the owner sees

test('Settings offers the free mode, and the queue can say which writer a caption came from', () => {
  const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
  assert.match(html, /<option value="local">[^<]*(this (computer|machine|PC)|free)[^<]*<\/option>/i,
    'the dropdown has to name both what it is and what it costs');
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  const own = appjs.slice(appjs.indexOf('function captionOwnerLine'), appjs.indexOf('function captionWarnHtml'));
  assert.match(own, /source === 'local'/, 'a measured caption must be attributed to this machine, not to a model');
  // The cost dial and the vision-model row are only meaningful to the mode that pays.
  assert.match(appjs, /mode === 'vision' \? '' : 'none'/, 'choosing the free mode hides the frame-count row');
});

test('the hint that explains the modes tells the truth about what each one costs', () => {
  const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
  const at = html.indexOf('id="aiModeHint"');
  assert.ok(at > -1, 'the hint element exists');
  const hint = html.slice(at, at + 1400);
  assert.match(hint, /2048|flat block|per image/, 'the paid mode is still explained in the units the bill uses');
  assert.match(hint, /no AI call|nothing to pay|costs nothing|no credits/i, 'and the free one in the same breath');
});

// ---------------------------------------------------------------- when it runs, and when it must not

// The credit burn was never the daily posting - it was captioning a whole folder the moment it
// landed. 249 rows x ~2,545 tokens is three times a day's ceiling in one click. So the rule this
// app now runs on is: the paid modes may caption at import if the owner switched them on, and the
// free mode never does, because its time is better spent at post time (18 clips a day, not 249).
test('local mode does not caption at import, and the paid modes still answer their own switch', () => {
  assert.equal(C.captionsAtImport({ ai_caption_mode: 'local', ai_enabled: true, ai_api_key: 'k' }), false,
    'a free mode is not a reason to decode 249 files in one go');
  assert.equal(C.captionsAtImport({ ai_caption_mode: 'vision', ai_enabled: true, ai_api_key: 'k' }), true,
    'the owner turned this on deliberately; import keeps working as it did');
  assert.equal(C.captionsAtImport({ ai_caption_mode: 'vision', ai_enabled: false, ai_api_key: 'k' }), false);
  assert.equal(C.captionsAtImport({ ai_caption_mode: 'vision', ai_enabled: true, ai_api_key: '' }), false,
    'no key is still no captions, whatever the mode');
  assert.equal(C.captionsAtImport({ ai_caption_mode: 'off', ai_enabled: true, ai_api_key: 'k' }), false);
});

// The row that goes out must not go out silent: this is the mode that runs when nobody pressed
// anything, and it is the difference between "AI is off, so nothing writes" (today) and a caption.
test('a due row with no caption is composed for before it posts, and one that has a caption is left alone', () => {
  const local = { ai_caption_mode: 'local' };
  assert.equal(C.needsLocalCaption(local, { caption: '' }), true);
  assert.equal(C.needsLocalCaption(local, { caption: '   ' }), true, 'a box with three spaces is not a caption');
  assert.equal(C.needsLocalCaption(local, { caption: 'Written by the owner' }), false,
    'nothing on this path overwrites words the owner typed');
  assert.equal(C.needsLocalCaption({ ai_caption_mode: 'vision' }, { caption: '' }), false,
    'the paid modes are not composed for silently at post time; that is the owner\'s call');
  assert.equal(C.needsLocalCaption({ ai_caption_mode: 'off' }, { caption: '' }), false);
});

test('the scheduler asks for a caption before it posts, and a hook that throws cannot stop the reel', () => {
  // The posting path is the one place in this app that must never gain a new failure mode: a page
  // whose caption step crashed still has to post. So the hook is optional, wrapped, and pinned here
  // rather than trusted to a code review.
  const src = fs.readFileSync(require.resolve('../scheduler.cjs'), 'utf8');
  assert.match(src, /function setCaptionHook/, 'the hook exists and is installed from outside');
  assert.match(src, /let captionHook/, 'the scheduler holds it, defaulting to nothing');
  const at = src.indexOf('async function prepareCaption');
  assert.ok(at > -1, 'one wrapped call site helper');
  const body = src.slice(at, src.indexOf('\n}', at));
  assert.match(body, /try\s*\{[\s\S]*await captionHook\(/, 'it is wrapped');
  assert.match(body, /\}\s*catch/, 'and a failure is answered, not thrown');
  assert.doesNotMatch(body, /throw/, 'nothing in the caption step may reach the post as an error');
  // The row the post reads is the object in memory, not the one the hook just wrote. Without this
  // merge a caption would land in the database and still not be on the reel.
  assert.match(body, /Object\.assign\(row,/, 'what it just wrote is what gets posted');
  assert.equal((src.match(/await prepareCaption\(/g) || []).length, 2,
    'both paths to a post - the scheduled tick and Post Now - prepare the row');
});

// The owner's choice was "free by default, AI on one press" - so the button that says AI must still
// be able to spend, even on a page whose default is the free writer, and the free writer must still
// be available on a page whose default is the paid one. This is the whole difference between the two
// buttons, so it is one named rule rather than a branch inside a handler.
test('the row\'s two buttons pick the engine, and the page\'s default only picks what happens by itself', () => {
  assert.equal(C.captionRequestMode('local', 'ai'), 'vision', 'AI on a free page asks the vision model');
  assert.equal(C.captionRequestMode('custom', 'ai'), 'custom', 'AI on a prompt-only page stays prompt-only - it is the cheaper paid path and the owner chose it');
  assert.equal(C.captionRequestMode('vision', 'ai'), 'vision');
  assert.equal(C.captionRequestMode('local', 'free'), 'local');
  assert.equal(C.captionRequestMode('vision', 'free'), 'local', 'the free writer works on a paid page too; it costs nothing either way');
  assert.equal(C.captionRequestMode('off', 'free'), 'local', 'and on a page with captions switched off, if the owner pressed the button deliberately');
  assert.equal(C.captionRequestMode('local'), 'local', 'with no engine named, the page keeps its own default');
  assert.equal(C.captionRequestMode('off'), 'off', 'including off, which stays off unless something says otherwise');
  assert.equal(C.captionRequestMode(undefined, 'nonsense'), 'vision', 'an engine this app does not have is not a mode');
});

// A badge that says "AI" is a claim about who wrote the caption, and the row already carries that
// fact in `caption_source`. The old rule was `caption && meta_context`, which labelled a line the
// owner typed as AI because a note happened to be attached to it - and hid the badge from a real
// vision caption on a row with no note. The badge now reads the same column the database does.
test('the row badge names the writer that actually wrote it, from caption_source', () => {
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  assert.match(appjs, /CAPTION_SOURCE_BADGES/, 'there is one map from writer to label');
  const at = appjs.indexOf('CAPTION_SOURCE_BADGES');
  const map = appjs.slice(at, appjs.indexOf('};', at));
  assert.match(map, /vision:\s*'AI'/);
  assert.match(map, /local:\s*'PC'/, 'a caption written on this machine is labelled as one');
  assert.match(map, /custom:\s*'prompt'/);
  assert.match(map, /owner:\s*''/, "the owner's own words need no badge");
  const row = appjs.slice(appjs.indexOf('const aiBadge'), appjs.indexOf('const aiBadge') + 260);
  assert.match(row, /CAPTION_SOURCE_BADGES\[r\.caption_source\]/, 'the row reads the column');
  assert.doesNotMatch(row, /meta_context/, 'and not whether a note happens to be attached');
});

test('the "use what it saw" offer is only made when what it saw is prose worth reusing', () => {
  // On the paid path `seen` is the model's description of the clip, and offering to post it is a
  // real second choice. On the free path the same column holds a measurements line and a quote
  // (`on screen: "Greater Sage Grouse" · 576x1024 · 87s · brightness 114/255 · …`), and a button
  // called "Use what it saw" that pastes THAT into a Facebook caption is a bug this feature would
  // have shipped with. Gating it on `caption_source` would be wrong too - that column describes the
  // caption on show, and on a caption-less row it can be from an earlier pass - so the rule reads
  // the observation itself.
  const O = require('../captionLocal.cjs');
  assert.equal(O.isMeasurementSeen('576x1024 · 87s · 30 fps · brightness 114/255 · 0 luma jumps · 175 samples'), true);
  assert.equal(O.isMeasurementSeen('on screen: "Greater Sage Grouse" · 576x1024 · 87s'), true);
  assert.equal(O.isMeasurementSeen('a large golden number two on a black background'), false,
    'a model description is prose, and stays offerable');
  assert.equal(O.isMeasurementSeen(''), false, 'and no observation is not a measurement either');

  // One rule, owned by the server, sent down with the row. A second copy in the client is a rule
  // that drifts the first time either side changes its wording.
  const server = fs.readFileSync(require.resolve('../server.cjs'), 'utf8');
  assert.match(server, /seen_is_measurement: [^\n]*isMeasurementSeen/, 'the queue computes it once');
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  const at = appjs.indexOf('data-act="capsaw"');
  assert.ok(at > -1, 'the offer still exists where it means something');
  assert.match(appjs.slice(at - 300, at), /!r\.seen_is_measurement/, 'the client reads the answer, it does not re-derive it');
});

test('the batch free-write action is one rule about which rows qualify', () => {
  const C = require('../captionCompose.cjs');
  // The same two conditions the post-time hook uses, applied to a list: local mode, and a box that
  // is genuinely empty. A row with a caption - the owner's or a previous pass - is never in the set.
  assert.deepEqual(C.freeCaptionTargets([
    { id: '1', caption: '' }, { id: '2', caption: '   ' }, { id: '3', caption: 'typed by the owner' },
  ], { ai_caption_mode: 'local' }).map((r) => r.id), ['1', '2']);
  assert.deepEqual(C.freeCaptionTargets([{ id: '1', caption: '' }], { ai_caption_mode: 'vision' }), [],
    'a paid page is not quietly re-pointed at the free writer by a button press');
});
test('the queue gives each row a free button and a paid one, and each says which engine it asks for', () => {
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  assert.match(appjs, /data-act="freecap"/, 'a free-write button is in the row markup');
  assert.match(appjs, /data-act="ai"/, 'and the paid one is still there');
  const at = appjs.indexOf('const askCaption');
  assert.ok(at > -1, 'one handler, asked with the engine');
  const body = appjs.slice(at, at + 3200);
  assert.match(body, /JSON\.stringify\(\{ pageId: state\.currentPageId, engine \}\)/, 'it passes the engine to the route');
  // A toast that says "AI caption generated" over a caption written on this PC is a small lie about
  // the one thing the owner is watching.
  assert.match(body, /engine === 'free' \?/, 'and the answer is worded by which one was pressed');
  assert.match(body, /nothing spent|no credits|on this PC/i, 'the free press is toasted as free');
  assert.match(appjs, /askCaption\('free'\)/, 'the free button asks for free');
  assert.match(appjs, /askCaption\('ai'\)/, 'the AI button asks for the paid model');
  assert.ok(appjs.indexOf('data-act="freecap"') < appjs.indexOf('data-act="frames"'),
    'the two free controls sit together, and the paid one is not buried');
});

test('the route answers who wrote it and what it cost, so the client can say so', () => {
  const src = fs.readFileSync(require.resolve('../server.cjs'), 'utf8');
  const at = src.indexOf("app.post('/api/queue/:id/ai-caption'");
  const block = src.slice(at, at + 1600);
  assert.match(block, /source: String\(r\.source/, 'the response names the writer');
  assert.match(block, /costTokens/, 'and the cost');
  assert.match(block, /runCaption\(row, pageId, DEFAULT_CAPTION_DEPS, \{\}, req\.body\?\.engine\)/,
    'and the press decides the engine, not the page setting');
});

test('the toolbar runs the free batch as a job it can watch and stop', () => {
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
  assert.match(html, /id="freeCaptionAllBtn"/, 'a toolbar control exists');
  // The visible label, not the tooltip: the point of the button text is that it says what it costs
  // while the button beside it does not.
  assert.match(html, /btn-text">[^<]*Free[^<]*no credits[^<]*<\/span>/i,
    'and its label says what it costs, because the button beside it does cost something');
  const at = appjs.indexOf('freeCaptionAllBtn');
  assert.ok(at > -1, 'it is bound');
  const body = appjs.slice(at, at + 2600);
  assert.match(body, /\/api\/queue\/caption-free-all/, 'it starts the job');
  assert.match(body, /status|\?pageId=|caption-free-all\?/, 'and watches it, because minutes of work cannot be one request');
  assert.match(body, /caption-free-all\/stop/, 'and pressing it again stops it');
  assert.match(body, /stopped|stopping/, 'the answer distinguishes "finished" from "you stopped it"');
  assert.match(body, /refreshQueue\(\)/, 'rows appear while it runs, so the queue is not a frozen screen');
});

test('the batch free-write action is one rule about which rows qualify', () => {
  const C = require('../captionCompose.cjs');
  // The same two conditions the post-time hook uses, applied to a list: local mode, and a box that
  // is genuinely empty. A row with a caption - the owner's or a previous pass - is never in the set.
  assert.deepEqual(C.freeCaptionTargets([
    { id: '1', caption: '' }, { id: '2', caption: '   ' }, { id: '3', caption: 'typed by the owner' },
  ], { ai_caption_mode: 'local' }).map((r) => r.id), ['1', '2']);
  assert.deepEqual(C.freeCaptionTargets([{ id: '1', caption: '' }], { ai_caption_mode: 'vision' }), [],
    'a paid page is not quietly re-pointed at the free writer by a button press');
});

test('the route answers who wrote it and what it cost, so the client can say so', () => {
  const src = fs.readFileSync(require.resolve('../server.cjs'), 'utf8');
  const at = src.indexOf("app.post('/api/queue/:id/ai-caption'");
  const block = src.slice(at, at + 1600);
  assert.match(block, /source: String\(r\.source/, 'the response names the writer');
  assert.match(block, /costTokens/, 'and the cost');
  assert.match(block, /runCaption\(row, pageId, DEFAULT_CAPTION_DEPS, \{\}, req\.body\?\.engine\)/,
    'and the press decides the engine, not the page setting');
});


// A page called "Batch Page" is a person's name for their page, not folder furniture. Using the
// path-plumbing stopword list on page names made the writer fall silent on exactly the rows a
// batch run was supposed to fill - `no-words`, and a queue that looks broken.
test('the folder plumbing list is never applied to a page name', () => {
  const FACTS = { width: 576, height: 1024, durationS: 31, fps: 30, brightness: 90, saturation: 25, hue: 120, lightJumps: 0, samples: 62 };
  const r = L.writeLocalCaption({ pageName: 'Batch Page', folderWords: [], facts: FACTS, seed: 'b1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.caption, /Batch/, `a page called "Batch Page" is called Batch: ${r.caption}`);

  // And the folder list still does its own job, where it belongs.
  assert.deepEqual(L.folderWords('D:\\batch\\test\\media'), [], 'folder words still drop the plumbing');
});

// The same night's real output: #from, #permanently and #originatesfrom went out as tags. Every one
// of them is a word the video really showed, and every one of them is a hashtag nobody would choose.
test('a function word is never a tag, however faithfully it was read off the frame', () => {
  const L = require('../captionLocal.cjs');
  const FACTS = { width: 576, height: 1024, durationS: 94, fps: 30, brightness: 107, saturation: 11, hue: 153, lightJumps: 18, samples: 188 };
  const r = L.writeLocalCaption({
    pageName: 'Curio Animals', folderWords: ['curio', 'animals'], facts: FACTS, seed: 'v17',
    screen: { subject: 'It Originates From', words: ['it', 'originates', 'from'] },
  });
  assert.ok(r.tags.length, 'there are still tags from the page itself');
  for (const t of r.tags) {
    const core = t.replace(/^#/, '');
    assert.ok(core.length > 2, `too short to be a tag: ${t}`);
    assert.ok(!['from', 'it', 'with', 'and', 'the', 'for', 'this', 'that'].includes(core), `${t} is a function word wearing a #`);
  }
});

// Found by reading the handlers this feature added, not by a test that already existed. Both are
// the class where the app silently changes something the owner wrote.
test('the free press asks before it replaces a line the owner typed, and the AI press is unchanged', () => {
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  const at = appjs.indexOf('const askCaption');
  const body = appjs.slice(at, at + 1800);
  assert.match(body, /row\.dataset\.source === 'owner'|caption_source === 'owner'|isOwnerCaption/,
    'the handler knows whose text is in the box before it overwrites it');
  assert.match(body, /confirm\(/, 'and asks');
  assert.match(body, /return;/, 'a refused ask leaves the row exactly as it was');
});

test('the batch keeps watching the page it started on, even if another is clicked mid-run', () => {
  const appjs = fs.readFileSync(require.resolve('../public/app.js'), 'utf8');
  const at = appjs.indexOf('freeCaptionAllBtn');
  const body = appjs.slice(at, at + 2600);
  // It used to poll `state.currentPageId` from inside the interval, so clicking a second page made
  // the progress count describe a page that had nothing running on it.
  assert.match(body, /const (pageId|startedOn) = state\.currentPageId/, 'the page is captured at the press');
  const poll = body.slice(body.indexOf('setInterval'), body.indexOf('setInterval') + 900);
  assert.match(poll, /pageId=\$\{encodeURIComponent\(startedOn\)\}/,
    'the progress count is asked for on the page the press started');
});
