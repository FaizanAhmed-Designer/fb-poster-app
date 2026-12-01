// Reading the words that are already in the video.
//
// The free caption mode could describe a clip's light, length and shape but never its subject,
// because nothing on this machine knew what was in the picture. For these kinds of clips that was
// wrong information sitting in plain sight: the narration is burned into the frames as text. So read
// it. Windows 10 ships an OCR engine (`Windows.Media.Ocr`, en-US installed here), ffmpeg already
// decodes the frames, and between them the app can put "Greater Sage Grouse" in a caption because it
// is a QUOTE from the picture rather than a guess about it.
//
// Two rules hold this together:
//   1. Frame text is quoted, never interpreted. No line is completed, corrected or merged into
//      something the video did not say, and a garbled line is dropped rather than repeated.
//   2. Everything that is not text content is dropped - handles, URLs, "follow for more" - because a
//      caption that advertises somebody else's watermark is worse than one with no subject at all.
const { spawn } = require('child_process');
const path = require('path');
const { isCompletePhrase } = require('./wordClasses.cjs');

const FRAME_EXT = /\.(jpg|jpeg|png)$/i;      // what frameExtract writes, plus the png a probe may use
const SCRIPT = path.join(__dirname, 'installer', 'launcher', 'Read-FrameText.ps1');
const OCR_TIMEOUT_MS = 60_000;

// Words that are on screen but not about the clip. Matched as whole words so "share" in
// "shared habitat" cannot make a real subject disappear - and the ones below are the ones actually
// seen in the owner's frames.
const CALL_TO_ACTION = /\b(follow|subscribe|like|comment|share|link in bio|for more|part \d+|wait(?:s)? for (?:it|the end)|full video)\b/i;
const NOISE = {
  handle: /^@[\w.]+$/,
  url: /(https?:|www\.|\.com\b|\.xyz\b|\.net\b|\/u\/|\/watch\?)/i,
  // A line with no letters at all is a counter, a timestamp or a fragment of one.
  bare: /^[^a-z]+$/i,
};
// A misread first character is the engine saying it could not see the start of the word, and
// ";reater Sage Grouse" is what it actually answered for a frame that plainly said "Greater". The
// fix is to drop the line, not to repair it: guessing the missing letter is the same invention the
// paid path's gate was built to refuse, and it is exactly what a broken glyph on Facebook costs.
const startsClean = (line) => /^[A-Za-z0-9'"(\[]/.test(line);
// Stopwords that would otherwise become a tag or a "subject" out of connective tissue.
const NOT_A_WORD = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'is', 'are',
  'it', 'its', 'this', 'that', 'these', 'those', 'with', 'for', 'from', 'as', 'by', 'be', 'so', 'no',
  'not', 'but', 'if', 'then', 'than', 'very', 'more', 'most', 'just', 'all', 'you', 'your', 'we']);

// What a mojibake signature looks like when OCR meets a glyph it has no codepoint for. Measured on
// this machine's own frames: `Sarafil Chicken.` and ` broken `. Anything
// carrying one of these is a broken read, not a foreign word, and it must not reach a Facebook
// caption. Sequence literals rather than one character-class regex: the ranges these codepoints
// would form are not ordered, and a silently-wrong regex here means a caption with garbage in it.
const BROKEN_MARKERS = ['\uFFFD', '\u00ef\u00bf\u00bd', '\u00c3\u00a2', '\u00e2\u20ac', '\u00c2\u0080', '\u00e5\u00a5', '\u00ee\u00a9'];
const isBroken = (line) => BROKEN_MARKERS.some((m) => line.includes(m));

const wordsOf = (s) => String(s || '').toLowerCase().match(/[a-z][a-z']+/g) || [];

function cleanScreenText(lines) {
  const kept = [];
  const dropped = [];
  const seen = new Set();

  for (const rawLine of (Array.isArray(lines) ? lines : [])) {
    const line = String(rawLine ?? '').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (isBroken(line)) { dropped.push(line); continue; }
    if (!startsClean(line)) { dropped.push(line); continue; }
    if (NOISE.handle.test(line)) { dropped.push(line); continue; }
    if (NOISE.url.test(line)) { dropped.push(line); continue; }
    if (NOISE.bare.test(line)) { dropped.push(line); continue; }
    if (CALL_TO_ACTION.test(line)) { dropped.push(line); continue; }
    const meaningful = wordsOf(line).filter((w) => !NOT_A_WORD.has(w) && w.length > 1);
    if (!meaningful.length) { dropped.push(line); continue; }
    // A phrase whose first or last word only makes sense next to other words is a sentence cut at
    // the frame edge, and quoting half a sentence as the subject of a post reads as broken.
    if (!isCompletePhrase(wordsOf(line))) { dropped.push(line); continue; }
    const key = line.toLowerCase();
    if (seen.has(key)) continue;              // the same overlay read off three frames is one line
    seen.add(key);
    kept.push({ line, words: meaningful });
  }

  if (!kept.length) return { ok: false, subject: '', words: [], lines: [], dropped };

  // The subject is the fullest thing the video wrote: more real words first, then length, then the
  // order the frames came in - time order, so the earlier overlay wins a tie rather than a coin flip.
  const ranked = kept.map((k, i) => ({ ...k, i }))
    .sort((a, b) => (b.words.length - a.words.length) || (b.line.length - a.line.length) || (a.i - b.i));
  // Trailing punctuation is how a subtitle ends, not part of a name. Leading quote marks and brackets
  // are how an overlay starts. What is NOT stripped is a leading `;` or `*`, because those are the
  // engine's own misreads and `startsClean` already threw the line away before it got here.
  const subject = ranked[0].line
    .replace(/^["'(\[]+/, '')
    .replace(/[.,;:!?'"\)\]]+$/, '')
    .trim();

  const words = [];
  for (const k of kept) for (const w of k.words) if (words.indexOf(w) === -1) words.push(w);

  return { ok: true, subject, words, lines: kept.map((k) => k.line), dropped };
}

const frameFiles = (paths) => (Array.isArray(paths) ? paths : [])
  .filter((p) => typeof p === 'string' && p.trim() && FRAME_EXT.test(p));

// One PowerShell call per clip, one frame list. Everything about running it is a seam so the parsing
// and the failure classes are testable without a shell.
function readFrameText({ framePaths = [], runPowerShell = null, timeoutMs = OCR_TIMEOUT_MS } = {}) {
  const frames = frameFiles(framePaths);
  if (!frames.length) return Promise.resolve({ ok: false, reason: 'no-frames', frameText: [], language: '', detail: 'no frame files were given to read' });

  // The Windows OCR engine is reached through PowerShell. On Linux (the cloud VM)
  // spawning powershell.exe is pointless and, if a binary of that name is present,
  // dangerous. Answer as a missing tool so the caption composer falls back to its
  // other facts. An explicitly injected runner is still allowed, for the tests.
  if (!runPowerShell && process.platform !== 'win32') {
    return Promise.resolve({ ok: false, reason: 'no-powershell', frameText: [], language: '', detail: 'frame OCR needs Windows PowerShell; captions still work from video facts' });
  }

  const run = runPowerShell || defaultRun;
  return Promise.resolve()
    .then(() => run(SCRIPT, { frames, timeoutMs }))
    .then((stdout) => {
      let parsed = null;
      try { parsed = JSON.parse(String(stdout || '')); } catch { parsed = null; }
      const rows = parsed && Array.isArray(parsed.frames) ? parsed.frames : null;
      const language = (parsed && parsed.language) || '';
      // The language is read before the frame list, because "none-installed" arrives with no frames
      // and the two answers mean different things to the owner: one is this machine has no recognizer,
      // the other is this script did not run. Collapsing them would send someone hunting a broken
      // install when the real gap is a Windows feature that is not there.
      if (language === 'none-installed' || language === 'no-engine') {
        return { ok: false, reason: 'ocr-failed', frameText: [], language, detail: `Windows has no OCR recognizer installed (the script reported "${language}")` };
      }
      if (!rows) return { ok: false, reason: 'ocr-unparseable', frameText: [], language, detail: 'the OCR script answered with something that is not its JSON' };
      if (!rows.length) return { ok: false, reason: 'ocr-unparseable', frameText: [], language, detail: 'the OCR script answered with no frames' };
      return { ok: true, reason: '', frameText: rows.map((r) => String((r && r.text) || '')), language, detail: '' };
    })
    .catch((e) => {
      const msg = String((e && (e.stderr || e.message)) || e).slice(0, 240);
      // A machine with no PowerShell at all is a different problem from one where the script ran and
      // the engine failed, and only the first is worth telling the owner about as a missing tool.
      const noShell = /ENOENT|not recognized|powershell/i.test(String((e && e.code) || '')) && /ENOENT/.test(String((e && e.code) || ''));
      return { ok: false, reason: noShell ? 'no-powershell' : 'ocr-failed', frameText: [], language: '', detail: msg };
    });
}

// The default runner: `execFile` with an argument ARRAY, never a shell string - these paths come
// from the queue, and a file called `a";rm -rf;b.jpg` must stay a filename.
const defaultRun = (script, { frames, timeoutMs }) => new Promise((resolve, reject) => {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Frames', frames.join(';')];
  const child = spawn('powershell.exe', args, { windowsHide: true });
  let out = '';
  let err = '';
  const kill = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
  child.stdout.on('data', (b) => { out += b; });
  child.stderr.on('data', (b) => { err += b; });
  child.on('error', (e) => { clearTimeout(kill); reject(e); });
  child.on('close', (code) => {
    clearTimeout(kill);
    if (code === 0) return resolve(out);
    const e = new Error(`powershell exited ${code}: ${err.slice(0, 200)}`);
    e.code = code; e.stderr = err;
    reject(e);
  });
});

module.exports = { cleanScreenText, readFrameText, frameFiles, SCRIPT, CALL_TO_ACTION, NOT_A_WORD, BROKEN_MARKERS, isBroken };
