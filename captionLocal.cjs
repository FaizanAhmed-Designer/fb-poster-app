// The caption path that costs nothing: no API key, no provider, no tokens.
//
// Why this exists next to the paid one. Groq bills a flat 2048 tokens for a single image whoever
// the picture is, so one caption at one frame is ~2,545 tokens and a folder import of 249 clips
// asks for ~630,000 of them against a 200,000/day ceiling. The owner watched that happen and asked
// for a way to caption without paying for it. Seeing the frames was never the expensive part -
// `GET /api/queue/:id/frames` already decodes them with the bundled ffmpeg for zero tokens.
// Writing the sentence was the expensive part, so this module writes it from what the machine
// actually knows:
//
//   1. numbers ffmpeg measured off this exact file (length, shape, light level, colour depth,
//      how much the frame changes), and
//   2. the words the page itself is made of (its name and its sync folder).
//
// That list is the whole vocabulary. The paid path enforced "say only what you saw" with a gate
// that checked the model's answer after it had been written and paid for; here it is a property of
// the construction - there is no channel through which a lion, a beach or a rescue can arrive. The
// cost of that honesty is visible in the output: it will never say "a lion crosses a dry
// riverbed", because nothing on this machine measured a lion.
//
// The writer is pure and deterministic. Same facts, same seed, same caption - which is what makes
// it testable, and what keeps a regenerated row from drifting.
const fs = require('fs');
const { spawn } = require('child_process');
const { isFunctionWord } = require('./wordClasses.cjs');

// ------------------------------------------------------------------ the words it may use

// Everything below this line is the entire lexicon, plus the page's own words. Adding a noun here
// is adding a claim the machine can defend; nothing else can reach a caption.
// The measured facts always appear: a hook carries the length and the frame-change count, and a
// light line carries the brightness and the colour depth. A hook that named an animal would be a
// claim; these name only numbers that came off the file.
// When the frame itself named something, that name leads and the measurements follow it. This is the
// whole difference between "87 seconds of curio animals" and "Greater Sage Grouse, 87 seconds of it" -
// and the second one is only possible because the words were read out of the picture, not guessed.
const HOOKS_SUBJECT = [
  '{subject} - {dur} of it, and {change}.',
  '{subject}. {dur}, and {change}.',
  '{subject}, {dur} long, and {change}.',
  '{subject}: {dur} of it, {change}.',
  '{subject}. {dur} as it happened, and {change}.',
];
const HOOKS_MEASURED = [
  '{niche}, {dur} of it, and {change}.',
  '{dur} of {niche}, and {change}.',
  'This is {niche}: {dur}, and {change}.',
  '{niche}, {dur} long, and {change}.',
  '{dur} of {niche} exactly as it happened, and {change}.',
];
const LIGHT_LINES = [
  'Shot in {light}, {sat}.',
  'The light reads {light} and the colour is {sat}.',
  '{light}, {sat}, start to finish.',
];
const CHANGE_PHRASES = [
  [[0, 0], 'the light never jumps'],
  [[0, 0], 'it stays evenly lit throughout'],
  [[1, Infinity], 'the light jumps and settles'],
  [[1, Infinity], 'there are hard light changes in it'],
];
// The bands above are keyed on `luma jumps`, and the whole design rests on that being a narrower
// claim than "cuts". Measured on this machine's own binary at 2 samples a second: a test pattern
// with continuous movement reads 0 jumps, a still colour bar reads 0, and a black-to-white join
// reads 1. So the caption can say the light jumped, which is true, and must not say the reel was
// cut, which is an inference about intent that no pixel carries.
const DUR_UNITS = ['seconds', 'minutes'];
const SATURATION_BANDS = [
  [12, 'muted'],
  [35, 'natural'],
  [Infinity, 'strong'],
];
const CLOSERS_MEASURED = [
  'No re-shoot, no additions.',
  'Straight off the camera.',
  'What you see is the whole file.',
  'One run, start to end.',
  'Nothing layered on top.',
];
// A caption written without a file has no picture to describe, so this bank does not touch the
// picture at all. The banned words in the test are the ones that would sneak in here by accident.
const HOOKS_WORDS_ONLY = [
  '{niche}, again today.',
  'A look at {niche}.',
  'From the {niche} pile.',
  '{niche}, for the feed.',
];
const CLOSERS_WORDS_ONLY = [
  'Here it is.',
  'Post by post.',
  'That is the one.',
  'As it comes.',
];
const CONNECTIVES = [
  'Watch it to the end.',
  'No need for sound.',
  'Small thing, worth the watch.',
  'The kind of post that stays up.',
];

const LIGHT_BANDS = [
  [45, 'low light'],
  [100, 'indoor light'],
  [170, 'daylight'],
  [Infinity, 'very bright daylight'],
];

const wordsOf = (s) => String(s || '').toLowerCase().match(/[a-z][a-z']+/g) || [];

// Derived from the banks rather than maintained beside them: a test that hand-copied this list
// would pass while the writer drifted away from it.
const LOCAL_VOCAB = Object.freeze(new Set([
  ...HOOKS_SUBJECT, ...HOOKS_MEASURED, ...LIGHT_LINES, ...CLOSERS_MEASURED,
  ...HOOKS_WORDS_ONLY, ...CLOSERS_WORDS_ONLY, ...CONNECTIVES,
  ...CHANGE_PHRASES.map(([, phrase]) => phrase),
  ...LIGHT_BANDS.map(([, name]) => name),
  ...SATURATION_BANDS.map(([, name]) => name),
  ...DUR_UNITS,
].flatMap((t) => wordsOf(t))));

// ------------------------------------------------------------------ the two helpers

// The plumbing in a path is not the niche. `#1 Curio animals\Curio Animals` means "curio animals"
// and `tiktok_wildlife7773_2026-08-17` means "wildlife" - the digits are a batch number and a date.
// Only the deepest two segments are read, because the rest of the path is this machine's furniture:
// `C:\Users\Faizan ahmed\Downloads\...` is somebody's home folder, not a subject, and a caption that
// called a clip "faizan" would be exactly the invention the paid path's gate was built to stop.
const FOLDER_STOPWORDS = new Set([
  'tiktok', 'content', 'mangement', 'management', 'new', 'downloads', 'download', 'users', 'user',
  'projects', 'facebook', 'videos', 'video', 'files', 'file', 'folder', 'data', 'backup',
  'test', 'final', 'edited', 'raw', 'hd', 'sd', '4k', 'v2', 'v3', 'the', 'and', 'of', 'page',
  'pages', 'reel', 'reels', 'shorts', 'clip', 'clips', 'posts', 'post', 'all', 'batch', 'media',
]);

// Two lists, because a path and a name mean different things. This one is what may be dropped from
// a PAGE NAME, and it is short on purpose: "Batch Page" is a name a person chose, and filtering the
// folder furniture out of it left the writer with nothing to say and the row with `no-words`.
const NAME_STOPWORDS = new Set(['page', 'pages', 'the', 'of', 'and', 'official', 'home', 'app']);

function folderWords(folder) {
  const segments = String(folder || '').split(/[\\/]+/).filter(Boolean);
  const readable = segments.slice(-2).join(' ');
  const parts = readable.split(/[\-_.\s#]+/).filter(Boolean);
  const out = [];
  for (const raw of parts) {
    const w = String(raw).toLowerCase().replace(/[0-9]+/g, '');
    if (w.length < 3) continue;               // "uk", "cat", stray initials are not a niche
    if (FOLDER_STOPWORDS.has(w)) continue;
    if (out.indexOf(w) === -1) out.push(w);
  }
  return out.slice(0, 4);
}

function band(value, bands) {
  for (const [limit, name] of bands) if (value < limit) return name;
  return bands[bands.length - 1][1];
}

// The evidence line, kept in the column the paid path already uses for it. Numbers rather than
// prose: this is what the caption was built from, and an owner can check one against the file.
function factsToSeen(facts) {
  if (!facts) return '';
  const f = facts;
  return [
    `${Math.round(f.width)}x${Math.round(f.height)}`,
    `${Math.round(f.durationS)}s`,
    `${Math.round(f.fps) || '-'} fps`,
    `brightness ${Math.round(f.brightness)}/255`,
    `saturation ${Math.round(f.saturation)}`,
    `hue ${Math.round(f.hue)}`,
    `${Math.round(f.lightJumps)} luma jumps`,
    `${Math.round(f.samples)} samples`,
  ].filter(Boolean).join(' · ');
}

// The evidence line the caption is stored with. The quoted overlay is part of the evidence and is
// marked as a quote, because "the picture said this" is a different claim from "the picture was
// bright" - and the owner deserves to see which of the two the caption was built on.
function seenLine(facts, subject) {
  const numbers = factsToSeen(facts);
  const quoted = subject ? `on screen: "${subject}"` : '';
  return [quoted, numbers].filter(Boolean).join(' · ');
}

// ------------------------------------------------------------------ the pure writer

// FNV-1a with a per-slot salt, so three slots on one seed pick three different things without
// needing a random number - a caption that must reproduce itself in a test cannot use Math.random.
function pick(list, seed, salt) {
  if (!list.length) return '';
  const s = `${salt}:${String(seed)}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return list[h % list.length];
}

// The page's own words are the only thing that may act as a subject. The page name comes first
// because it is the words the owner chose AND in the case they chose them - "Curio Animals", not
// "curio animals". The folder is the fallback for a page that has no usable name.
function nicheOf(pageName, given) {
  const fromName = wordsOf(pageName).filter((w) => w.length > 2 && !NAME_STOPWORDS.has(w));
  const original = String(pageName || '').split(/[\s\-_.,&]+/).filter((w) => w.length > 2 && !NAME_STOPWORDS.has(w.toLowerCase()));
  if (original.length && fromName.length) return original.slice(0, 4).join(' ');
  const fw = (Array.isArray(given) ? given : []).filter(Boolean);
  if (fw.length) return fw.join(' ');
  return fromName.join(' ');
}

// Tags come from three places and nowhere else: the noun the frame ended its phrase with, what the
// folder is called, and what the page is called. Padding to five with a trending tag is exactly what
// the paid path's gate was refusing, so a clip with two honest words gets two tags.
function tagsOf(pageName, given, screenWords) {
  const sw = (Array.isArray(screenWords) ? screenWords : []).filter(Boolean);
  const fw = (Array.isArray(given) ? given : []).filter(Boolean);
  const pw = wordsOf(pageName).filter((w) => w.length > 2 && !NAME_STOPWORDS.has(w));
  const clean = (s) => `#${s}`.replace(/[^a-z0-9#]/g, '');
  const tags = [];
  // One compound tag, from the last two words of whatever led the caption - the noun phrase where the
  // video named its subject, otherwise the folder's niche. Gluing a folder word onto a page-name word
  // made "#wildlifedraw" out of a wildlife clip filed under "Draw & Alive", which is two ideas rather
  // than one tag.
  const compoundSource = sw.length === 2 ? sw : (sw.length === 1 ? [] : (fw.length >= 2 ? fw.slice(0, 2) : []));
  if (compoundSource.length === 2) tags.push(clean(`${compoundSource[0]}${compoundSource[1]}`));
  for (const r of [...new Set([...sw, ...fw, ...pw])]) {
    // A single function word is never a hashtag, however faithfully it was read off the frame:
    // #from went out on a real post before this rule existed.
    if (isFunctionWord(r)) continue;
    const t = clean(r);
    if (t.length > 2 && tags.indexOf(t) === -1) tags.push(t);
    if (tags.length >= 5) break;
  }
  return tags.slice(0, 5);
}

// Which words of the phrase become tags: the last two, because that is where an English noun phrase
// keeps its noun. `Greater Sage Grouse` gives #sagegrouse and #grouse; #greater would be a tag made
// out of grammar, which is a real word off a real frame and still noise on a post.
function subjectTagWords(subject) {
  const w = wordsOf(subject).filter((x) => x.length > 2 && !FOLDER_STOPWORDS.has(x));
  return w.slice(-2);
}

// Whether an observation is a measurements line rather than a description. The queue needs to know,
// because its "Use what it saw" button posts the observation as a caption - which is a real choice
// when the column holds a sentence about the clip, and a bug when it holds `576x1024 · 87s ·
// brightness 114/255`. Keyed on the markers this module itself writes, so it cannot drift from them.
const MEASUREMENT_MARKERS = ['brightness ', '/255', ' luma jumps', ' samples', 'on screen:'];
function isMeasurementSeen(seen) {
  const s = String(seen || '');
  if (!s.trim()) return false;
  return MEASUREMENT_MARKERS.some((m) => s.includes(m));
}

function writeLocalCaption({ pageName = '', folderWords: given = [], facts = null, screen = null, seed = '', tagsRequired = true } = {}) {
  // The subject, if the video named one on screen, outranks the page's own words - it is about THIS
  // clip rather than about the page in general. Without it nothing may act as a subject except the
  // page's words, and that is the honest limit of what this machine knows.
  const subject = String((screen && screen.subject) || '').trim();
  const niche = subject || nicheOf(pageName, given);
  if (!niche) {
    return { ok: false, reason: 'no-words', caption: '', tags: [], seen: '', measured: !!facts, hasSubject: false };
  }

  const measured = !!facts && Number(facts.samples) > 0;
  const fills = { '{niche}': niche, '{subject}': subject || niche };
  let parts;
  if (measured) {
    const seconds = Math.round(Number(facts.durationS) || 0);
    const minutes = seconds >= 90;
    fills['{dur}'] = `${minutes ? Math.max(1, Math.round(seconds / 60)) : seconds} ${DUR_UNITS[minutes ? 1 : 0]}`;
    fills['{light}'] = band(Number(facts.brightness) || 0, LIGHT_BANDS);
    fills['{sat}'] = band(Number(facts.saturation) || 0, SATURATION_BANDS);
    const jumps = Number(facts.lightJumps) || 0;
    const said = CHANGE_PHRASES.filter(([range]) => jumps >= range[0] && jumps <= range[1]);
    fills['{change}'] = pick(said.map(([, phrase]) => phrase), seed, 'change');
    parts = [
      fill(pick(subject ? HOOKS_SUBJECT : HOOKS_MEASURED, seed, 'hook'), fills),
      fill(pick(LIGHT_LINES, seed, 'light'), fills),
      fill(pick(CLOSERS_MEASURED, seed, 'close'), fills),
    ];
  } else {
    parts = [
      fill(pick(subject ? HOOKS_SUBJECT : HOOKS_WORDS_ONLY, seed, 'hook'), fills)
        .replace(/\{dur\}|\{change\}/g, '').replace(/\s+/g, ' ').trim(),
      fill(pick(CONNECTIVES, seed, 'connect'), fills),
      fill(pick(CLOSERS_WORDS_ONLY, seed, 'close'), fills),
    ];
    if (subject) parts[0] = `${subject}.`;
  }

  // The banks are sentence fragments chosen independently, so whichever three land together has to
  // be joined into something that reads as written: one space, and every sentence starting capital.
  const caption = `${parts[0]} ${parts[1]} ${parts[2]}`
    .replace(/\s+/g, ' ').trim()
    .replace(/(^|[.!?] )([a-z])/g, (m, pre, ch) => pre + ch.toUpperCase());
  return {
    ok: true,
    reason: '',
    caption,
    tags: tagsRequired ? tagsOf(pageName, given, subject ? subjectTagWords(subject) : []) : [],
    seen: measured ? seenLine(facts, subject) : (subject ? `on screen: "${subject}"` : ''),
    measured,
    hasSubject: !!subject,
    costTokens: 0,
  };
}

const fill = (template, values) => Object.entries(values).reduce(
  (s, [k, v]) => s.split(k).join(v), String(template));

// ------------------------------------------------------------------ the ffmpeg seam
//
// Everything above is a string machine. This is the part that touches the file, and it is a
// separate export so the writer can be tested - and used, on a row whose video is not on this
// machine - without it. Both steps are read-only, bounded by a timeout, and answer `null` on any
// failure: an unmeasured caption is a caption, and it must never cost a reel its post.

const ANALYSIS_FPS = 2;         // two samples a second is enough for a light level
const ANALYSIS_CAP_S = 180;     // and the first three minutes are enough for a reel
const PROBE_TIMEOUT_MS = 15_000;
const STATS_TIMEOUT_MS = 60_000;
// A frame-to-frame luma jump of this size is a CUT. Measured on this machine's own binary, three
// clips, 2 fps: ordinary movement (testsrc2) tops out at YDIF 9.9, a still pattern is 0, and one
// black-to-white cut reads 219. So the gap between "the camera moved" and "the reel changed shot"
// is enormous, and 60 sits in it with room on both sides.
//
// This is the number that decides the phrase "the light never jumps", and a threshold borrowed from
// motion would have made that claim false on almost every clip - which is the mistake the paid
// path's gate existed to catch, reproduced here in the other direction.
const SHARP_JUMP = 60;

const runCapture = (bin, args, timeoutMs) => new Promise((resolve) => {
  let out = '';
  let child = null;
  try { child = spawn(bin, args, { windowsHide: true }); } catch { return resolve(null); }
  const kill = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
  child.stdout.on('data', (b) => { out += b; if (out.length > 4_000_000) { clearTimeout(kill); try { child.kill(); } catch {} resolve(null); } });
  child.stderr.on('data', () => {});
  child.on('error', () => { clearTimeout(kill); resolve(null); });
  child.on('close', () => { clearTimeout(kill); resolve(out); });
});

function parseProbe(json) {
  try {
    const j = JSON.parse(json);
    const st = (j && j.streams && j.streams[0]) || {};
    const fmt = (j && j.format) || {};
    const [num, den] = String(st.r_frame_rate || '0/1').split('/').map(Number);
    return {
      width: Number(st.width) || 0,
      height: Number(st.height) || 0,
      fps: den ? (num / den) || 0 : 0,
      durationS: Number(fmt.duration ?? st.duration) || 0,
    };
  } catch { return null; }
}

function parseSignalstats(raw) {
  const text = String(raw || '');
  const grab = (key) => [...text.matchAll(new RegExp(`lavfi\\.signalstats\\.${key}=(-?[0-9.]+)`, 'g'))].map(m => Number(m[1]));
  const y = grab('YAVG');
  const sat = grab('SATAVG');
  const hue = grab('HUEMED');
  const dif = grab('YDIF');
  const mean = (a) => (a.length ? a.reduce((s, n) => s + n, 0) / a.length : 0);
  return {
    samples: y.length,
    brightness: Math.round(mean(y)),
    saturation: Math.round(mean(sat)),
    hue: Math.round(mean(hue)),
    lightJumps: dif.filter((d) => d >= SHARP_JUMP).length,
  };
}

// One ffprobe for the shape, one decode pass for the pixels. On an 87-second clip that is about a
// second of CPU, which is why this belongs at post time (18 a day) and not on a folder import
// (249 at once).
async function measureFacts({ ffmpeg, ffprobe, filePath, timeoutMs = STATS_TIMEOUT_MS } = {}) {
  const file = String(filePath || '');
  if (!ffmpeg || !ffprobe || !file || !fs.existsSync(file)) return null;
  const probe = await runCapture(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', file,
  ], PROBE_TIMEOUT_MS);
  const shape = parseProbe(probe);
  if (!shape || !shape.width || !shape.height) return null;
  const args = ['-hide_banner', '-v', 'error', '-i', file, '-an'];
  if (shape.durationS > ANALYSIS_CAP_S) args.push('-t', String(ANALYSIS_CAP_S));
  // Every signalstats key, not one of them. `metadata=print:key=lavfi.signalstats.YAVG` filters the
  // output to that single key, and the four fields the caption is built from arrive as absent -
  // saturation 0, hue 0, and zero luma jumps for every clip on the machine, which reads as a
  // true statement about a still photo and as a false one about a cut montage. The key names are
  // pinned by a real-decode test, not by this string.
  args.push('-vf', `fps=${ANALYSIS_FPS},signalstats,metadata=print:file=-`, '-f', 'null', '-');
  const stats = parseSignalstats(await runCapture(ffmpeg, args, timeoutMs));
  if (!stats.samples) return null;
  return { ...shape, ...stats };
}

module.exports = {
  LOCAL_VOCAB, FOLDER_STOPWORDS, SHARP_JUMP, ANALYSIS_FPS, ANALYSIS_CAP_S,
  LIGHT_BANDS, SATURATION_BANDS, HOOKS_MEASURED, CLOSERS_MEASURED, HOOKS_WORDS_ONLY, CLOSERS_WORDS_ONLY,
  folderWords, factsToSeen, writeLocalCaption, measureFacts, parseSignalstats, parseProbe, wordsOf,
  isMeasurementSeen, MEASUREMENT_MARKERS,
};
