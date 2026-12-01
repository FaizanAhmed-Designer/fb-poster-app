// Reading the words that are ALREADY IN the video. TikTok-style clips carry their own narration as
// burned-in text, so the free caption does not have to guess what the clip is about - it can read it.
//
// The rule that makes this honest rather than a fancy autocomplete: every word the caption takes
// from a frame is QUOTED from that frame. Nothing here interprets, completes or paraphrases, and a
// frame with no readable text contributes nothing at all.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('path');

const O = require('../frameOcr.cjs');

const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------- the cleaner

test('a readable line becomes the subject, in the case the video wrote it in', () => {
  const r = O.cleanScreenText(['Greater Sage Grouse.', 'North America']);
  assert.equal(r.ok, true);
  assert.equal(r.subject, 'Greater Sage Grouse', 'the trailing period is punctuation, not part of the name');
  assert.deepEqual(r.words, ['greater', 'sage', 'grouse', 'north', 'america']);
});

test('watermark noise is dropped, and content that happens to be ALL CAPS is not', () => {
  const r = O.cleanScreenText([
    'MOST SPECTACULAR PHEASANTS',
    '@tiktokuser9981',
    'www.tokseo.xyz/watch?id=88',
    'Follow for more',
    '2',
    '',
  ]);
  assert.equal(r.subject, 'MOST SPECTACULAR PHEASANTS', 'loud capitalisation is a style, not a reason to throw away the subject');
  assert.ok(!r.words.includes('tiktokuser9981'), 'a handle is not a subject');
  assert.ok(!r.words.includes('tokseo'), 'a URL is not a subject');
  assert.ok(!r.words.includes('follow'), '"follow for more" is a call to action, not a description');
});

test('mojibake is dropped rather than repeated back to the owner', () => {
  // Read out of a real frame on this machine: `Sarafi?l Chicken. It` - the ? is the engine failing
  // on a character, and a caption that carried it would put a broken glyph on Facebook.
  const r = O.cleanScreenText(['Sarafiï¿½l Chicken. It', 'Kiki Ricky Chicken.']);
  assert.equal(r.subject, 'Kiki Ricky Chicken');
  assert.deepEqual(r.dropped, ['Sarafiï¿½l Chicken. It'], 'and it is recorded as dropped, so the reason is knowable');

  const all = O.cleanScreenText(['Ã¢â‚¬â€œ broken Ã¢â‚¬â€œ']);
  assert.equal(all.ok, false);
  assert.equal(all.subject, '');
});

test('a line that is one word of noise is not a subject, but a place name still is', () => {
  assert.equal(O.cleanScreenText(['Japan']).subject, 'Japan', 'one real word on screen is still something the video said');
  assert.equal(O.cleanScreenText(['the']).subject, '', 'an article is not a subject');
  assert.equal(O.cleanScreenText(['???']).ok, false, 'nothing readable is nothing readable');
});

test('the same line read from three frames is one line, not three', () => {
  const r = O.cleanScreenText(['A Majestic And Beloved', 'A Majestic And Beloved', 'Figurine.']);
  assert.equal(r.lines.length, 2, JSON.stringify(r.lines));
  // Two phrases of equal length: the one that came first in time order wins, so a rerun agrees.
  assert.equal(r.subject, 'A Majestic And Beloved');
});

test('a line the engine misread is dropped, not repeated back to the owner', () => {
  // This is not a hypothetical: Windows OCR read a test frame that plainly said "Greater Sage
  // Grouse" and answered ";reater Sage Grouse". A caption is going to Facebook, so a line with a
  // token that is not a word is treated as a failed read - the clip simply gets no subject - rather
  // than as something to clean up, because repairing "reater" into "Greater" is a guess.
  const r = O.cleanScreenText([';reater Sage Grouse']);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.subject, '');
  assert.deepEqual(r.dropped, [';reater Sage Grouse']);

  // Ordinary punctuation around a real phrase is not a misread.
  assert.equal(O.cleanScreenText(['Greater Sage Grouse!']).subject, 'Greater Sage Grouse');
  assert.equal(O.cleanScreenText(['"Kiki Ricky Chicken"']).subject, 'Kiki Ricky Chicken');
  assert.equal(O.cleanScreenText(['Gipsy vanner horse.']).subject, 'Gipsy vanner horse');
  // Numbers inside a real phrase are content (a count, a year), and a hyphen is punctuation.
  assert.equal(O.cleanScreenText(['Top 5 facts about owls']).subject, 'Top 5 facts about owls');
  assert.equal(O.cleanScreenText(['well-groomed coat']).subject, 'well-groomed coat');
});

// ---------------------------------------------------------------- the runner

test('the reader hands the frames to the shipped PowerShell script and parses what comes back', async () => {
  const asked = [];
  const r = await O.readFrameText({
    framePaths: ['C:\\f\\a-0.jpg', 'C:\\f\\a-1.jpg'],
    runPowerShell: async (script, args) => { asked.push([script, args]); return '{"frames":[{"path":"C:\\\\f\\\\a-0.jpg","text":"Greater Sage Grouse."},{"path":"C:\\\\f\\\\a-1.jpg","text":""}]}'; },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(asked.length, 1);
  assert.match(asked[0][0], /Read-FrameText\.ps1$/, 'the script that ships in installer/launcher is the one that runs');
  assert.deepEqual(asked[0][1].frames, ['C:\\f\\a-0.jpg', 'C:\\f\\a-1.jpg']);
  assert.deepEqual(r.frameText, ['Greater Sage Grouse.', '']);
});

test('a script that fails, dies or talks nonsense answers with no text and a reason', async () => {
  const cases = [
    ['throws', async () => { throw new Error('powershell is not installed'); }],
    ['non-zero', async () => { const e = new Error('exit 1'); e.code = 1; e.stderr = 'Add-Type : cannot load'; throw e; }],
    ['not json', async () => 'PowerShell banner noise'],
    ['empty shape', async () => '{"frames":[]}'],
  ];
  for (const [name, run] of cases) {
    const r = await O.readFrameText({ framePaths: ['C:\\f\\a-0.jpg'], runPowerShell: run });
    assert.equal(r.ok, false, `${name}: must report it got nothing`);
    assert.deepEqual(r.frameText, [], name);
    assert.ok(r.reason, `${name} needs a reason the row can carry`);
    assert.ok(['no-powershell', 'ocr-failed', 'ocr-unparseable', 'no-frames'].includes(r.reason), `${name} -> ${r.reason}`);
  }
});

test('a path that is not a frame file is never passed to the script', async () => {
  let sent = null;
  await O.readFrameText({
    framePaths: ['C:\\f\\a-0.jpg', '', 'C:\\f\\a.part', 42, null],
    runPowerShell: async (s, o) => { sent = o.frames; return '{"frames":[]}'; },
  });
  assert.deepEqual(sent, ['C:\\f\\a-0.jpg'], 'only real .jpg/.png frame paths travel, so a half-written decode cannot be read');
});

// ---------------------------------------------------------------- what ships

test('the OCR script is packed, because a shipped reader with no script fails silently', () => {
  const script = path.join(ROOT, 'installer', 'launcher', 'Read-FrameText.ps1');
  assert.ok(fs.existsSync(script), 'installer/launcher/Read-FrameText.ps1 exists');
  const ps = fs.readFileSync(script, 'utf8');
  assert.match(ps, /Windows\.Media\.Ocr\.OcrEngine/, 'it uses the engine Windows 10 already has');
  assert.match(ps, /AvailableRecognizerLanguages|TryCreateFromUserProfileLanguages|TryCreateFromLanguage/,
    'and it says which language it used, because "no text" and "no recognizer" are different answers');
  assert.doesNotMatch(ps, /Invoke-WebRequest|DownloadString|curl|iwr /i, 'it downloads nothing');
  const pack = fs.readFileSync(path.join(ROOT, 'tools', 'pack-update.cjs'), 'utf8');
  assert.match(pack, /const TOP_DIRS = \[[^\]]*'installer'/, 'installer/ is still in the package');
});

// ---------------------------------------------------------------- the caption's new evidence

test('the free caption puts the video\'s own words first, and can only use words it was given', () => {
  const L = require('../captionLocal.cjs');
  const FACTS = {
    width: 576, height: 1024, durationS: 87.3, fps: 30,
    brightness: 114, saturation: 20, hue: 140, lightJumps: 0, samples: 175,
  };
  const r = L.writeLocalCaption({
    pageName: 'Curio Animals', folderWords: ['curio', 'animals'],
    facts: FACTS, screen: { subject: 'Greater Sage Grouse', words: ['greater', 'sage', 'grouse'] },
    seed: 'a1',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.caption, /^Greater Sage Grouse/i, `the subject the video itself named should lead: ${r.caption}`);
  assert.match(r.caption, /87 seconds/, 'and the measured facts follow it');

  // The whitelist is now templates + page words + frame words. Anything outside those three is invention.
  const words = (s) => String(s).toLowerCase().match(/[a-z][a-z']+/g) || [];
  const allowed = new Set([...L.LOCAL_VOCAB, 'curio', 'animals', 'greater', 'sage', 'grouse']);
  for (const w of words(r.caption)) {
    assert.ok(allowed.has(w), `"${w}" came from nowhere: ${r.caption}`);
  }
  assert.ok(r.tags.some((t) => /grouse|sagegrouse/.test(t)), `the frame's own word should be a tag: ${r.tags.join(' ')}`);
  // "greater" really is on the frame, and it is still a junk tag: it is doing grammar, not naming.
  assert.ok(!r.tags.some((t) => /^#greater$/.test(t)), `${r.tags.join(' ')} - an adjective is not a tag`);
  assert.match(r.seen, /on screen: "Greater Sage Grouse"/, 'the evidence line records that this came from the picture');
});

test('a caption written about a clip with no on-screen text says nothing about its subject', () => {
  const L = require('../captionLocal.cjs');
  const FACTS = { width: 576, height: 1024, durationS: 44, fps: 30, brightness: 30, saturation: 40, hue: 20, lightJumps: 3, samples: 88 };
  const r = L.writeLocalCaption({ pageName: 'Curio Animals', folderWords: ['curio', 'animals'], facts: FACTS, screen: null, seed: 'z9' });
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.caption, /grouse|lion|bird|animal named/, r.caption);
  assert.equal(r.hasSubject, false, 'the row can tell a caption that knows the subject from one that only knows the picture');
  const r2 = L.writeLocalCaption({
    pageName: 'Curio Animals', folderWords: ['curio', 'animals'], facts: FACTS, seed: 'z9',
    screen: { subject: 'A gipsy vanner horse', words: ['gipsy', 'vanner', 'horse'] },
  });
  assert.equal(r2.hasSubject, true);
  assert.match(r2.caption, /^A gipsy vanner horse/i, r2.caption);
});

test('frame words become tags only when they are on-screen words, and never past five', () => {
  const L = require('../captionLocal.cjs');
  const FACTS = { width: 576, height: 1024, durationS: 20, fps: 30, brightness: 120, saturation: 20, hue: 100, lightJumps: 0, samples: 40 };
  const r = L.writeLocalCaption({
    pageName: 'ChatterPaws', folderWords: ['cute', 'kitty'],
    facts: FACTS, seed: 't1',
    screen: { subject: 'Kiki Ricky Chicken', words: ['kiki', 'ricky', 'chicken', 'japan', 'sarafi'] },
  });
  assert.ok(r.tags.length <= 5, r.tags.join(' '));
  for (const t of r.tags) {
    const core = t.replace(/^#/, '');
    assert.ok(
      ['cute', 'kitty', 'chatterpaws', 'kiki', 'ricky', 'chicken', 'japan', 'sarafi', 'kikiricky'].some((w) => core === w || core.includes(w)),
      `${t} is not a page word and not an on-screen word: ${r.tags.join(' ')}`);
  }
});

// ---------------------------------------------------------------- through the caption pipeline

const ROW = { id: 'r1', file_path: 'D:\v\a.mp4', file_name: 'a.mp4', file_hash: 'h', meta_context: '', page_id: 'p1' };
const SETTINGS = { ai_caption_mode: 'local', pageName: 'Curio Animals' };
const REAL_FACTS = { width: 576, height: 1024, durationS: 87.3, fps: 30, brightness: 114, saturation: 20, hue: 140, lightJumps: 0, samples: 175 };
const frames = (files) => async () => ({ ok: true, files, reason: '', note: '' });

test('the local caption reads the screen text through the same dep seam, and leads with it', async () => {
  const C = require('../captionCompose.cjs');
  const asked = [];
  const r = await C.composeCaptionForRow(ROW, SETTINGS, {
    frames: frames([{ path: 'C:\f\a-0.jpg' }]),
    measure: async () => REAL_FACTS,
    screen: async ({ files }) => { asked.push(files.map((f) => f.path)); return { ok: true, frameText: ['Greater Sage Grouse.', '@nobody', 'Follow for more'] }; },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(asked, [['C:\f\a-0.jpg']], 'it is given the frames that were just decoded, not the video again');
  assert.match(r.caption, /^Greater Sage Grouse/i, r.caption);
  assert.doesNotMatch(r.caption, /nobody|follow/i, `watermark noise reached the caption: ${r.caption}`);
  assert.match(r.seen, /on screen: "Greater Sage Grouse"/, r.seen);
  assert.equal(r.hasSubject, true);
  assert.equal(r.costTokens, 0);
});

test('a clip with nothing written on it still gets its caption, and says it has no subject', async () => {
  const C = require('../captionCompose.cjs');
  const r = await C.composeCaptionForRow(ROW, SETTINGS, {
    frames: frames([{ path: 'C:\f\a-0.jpg' }]),
    measure: async () => REAL_FACTS,
    screen: async () => ({ ok: true, frameText: ['', '', ''] }),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.hasSubject, false);
  assert.match(r.caption, /Curio Animals/i, r.caption);
});

test('an OCR pass that fails costs the caption its subject and nothing else', async () => {
  const C = require('../captionCompose.cjs');
  for (const screen of [
    async () => { throw new Error('powershell exploded'); },
    async () => ({ ok: false, reason: 'no-powershell', frameText: [] }),
  ]) {
    const r = await C.composeCaptionForRow(ROW, SETTINGS, {
      frames: frames([{ path: 'C:\f\a-0.jpg' }]), measure: async () => REAL_FACTS, screen,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hasSubject, false);
    assert.match(r.caption, /87 seconds/, 'the measured half does not depend on the OCR working');
    assert.doesNotMatch(r.caption, /powershell|ocr|undefined|null/i, `the failure leaked into the caption: ${r.caption}`);
  }
});

test('with no frames on disk the reader is never started, because there is nothing to read', async () => {
  const C = require('../captionCompose.cjs');
  let screenAsked = 0;
  const r = await C.composeCaptionForRow(
    { ...ROW, file_path: 'D:\v\gone.mp4' }, SETTINGS,
    {
      frames: async () => ({ ok: false, files: [], reason: 'missing-file', note: 'no file' }),
      measure: async () => null,
      screen: async () => { screenAsked++; return { ok: true, frameText: ['Kiki Ricky Chicken.'] }; },
    },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(screenAsked, 0, 'with no frames there is nothing to read, so the script is not started for nothing');
  assert.equal(r.hasSubject, false);
});

// Fixtures taken from the owner's own clips on 2026-10-09, read by the real engine. The batch ran
// before these rules existed and produced "It Originates From - 2 minutes of it, ..." with a tag of
// #from: technically a quote from the picture, and still an embarrassing post. A narration line cut
// at the frame boundary starts or ends on a function word, and that is detectable.
test('a phrase that starts or ends mid-sentence is not used as the subject', () => {
  const O = require('../frameOcr.cjs');
  assert.equal(O.cleanScreenText(['It Originates From']).ok, false,
    'trailing preposition: the sentence continues in the next frame');
  assert.equal(O.cleanScreenText(['and there are hard']).ok, false, 'leading conjunction is the same signal');
  assert.equal(O.cleanScreenText(['Kiki Ricky Chicken']).subject, 'Kiki Ricky Chicken',
    'a real name survives');
  assert.equal(O.cleanScreenText(['A STUFFED ANIMAL']).subject, 'A STUFFED ANIMAL',
    'an article at the front is normal English, not a fragment');
  assert.equal(O.cleanScreenText(['The Most Spectacular Pheasants']).subject, 'The Most Spectacular Pheasants');
});

test('when one frame is a fragment and another is a name, the name wins', () => {
  const r = O.cleanScreenText(['It Originates From', 'Greater Sage Grouse']);
  assert.equal(r.subject, 'Greater Sage Grouse', JSON.stringify(r));
  assert.ok(r.dropped.includes('It Originates From'), 'and the fragment is recorded as dropped');
});

test('a row of nothing but fragments gets no subject rather than a broken one', () => {
  const r = O.cleanScreenText(['It Originates From', 'and then the', 'of']);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.subject, '');
});
