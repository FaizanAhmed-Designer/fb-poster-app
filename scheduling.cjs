const DEFAULT_SETTINGS = {
  reels_per_day: 3,
  min_gap_minutes: 120,
  jitter_min: 0,
  jitter_max: 0,
  pattern: ['12:00', '15:00', '19:00'],
  auto_schedule: false,
  ai_enabled: false,
  // Not a literal, and not a name this file owns. This value is WRITTEN into page_settings.ai_model
  // whenever a save arrives without a usable model id - which is what the Settings screen does when
  // the account's model list could not be fetched - so it is a stored default, not a display
  // fallback. It used to read 'llama-3.3-70b-versatile', a model this account does not offer, and
  // that is how a retired value kept coming back after the schema default was fixed: the v11
  // migration repairs the rows, this line stops them regrowing. The one place a text model id
  // lives is aicaption.cjs, same reasoning as ai_vision_model below.
  ai_model: require('./aicaption.cjs').TEXT_MODEL,
  // Empty means "whatever this app defaults to", which is what captionCompose already implements
  // (`s.ai_vision_model || VISION_MODEL`). The name is deliberately not repeated here: the one
  // place a model id lives is aicaption.cjs, and a second copy is how a default goes stale
  // without anyone noticing for a year.
  ai_vision_model: '',
  ai_api_key: '',
  delete_after_post: true,
  weekly_enabled: false,
  weekly_pattern: null,
  sync_folder: '',
  timezone: 'Europe/London',
  ai_prompt: '',
  import_batch_size: require('./importWindow.cjs').DEFAULT_IMPORT_BATCH,
};

// A model id is chosen by the account, not by this file. `AI_MODELS` used to be the gate and it
// held two names: one the owner's account does not offer, the other not a vision model at all, so
// every model the account really had was rewritten back to the retired default on each save -
// including from a dropdown that had started listing the truth. Membership is Groq's decision,
// asked once per Settings open by GET /api/ai/models. What this file still decides is whether
// what arrived could be an id: bounded length, and nothing that can be more than one token, so a
// value can never be anything but a name on the way into a request body.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@\/+-]{0,119}$/;

function validModelId(model) {
  return typeof model === 'string' && MODEL_ID_RE.test(model.trim());
}

// Timezones we support (UK + USA audiences only).
const ALLOWED_TIMEZONES = [
  'Europe/London',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Phoenix',
  'America/Anchorage',
  'Pacific/Honolulu',
];

function validTimezone(tz) {
  return typeof tz === 'string' && ALLOWED_TIMEZONES.includes(tz);
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_PATTERN = 4;
const DAY_KEYS = ['0', '1', '2', '3', '4', '5', '6'];

function validTime(t) {
  return typeof t === 'string' && TIME_RE.test(t);
}

function sortTimes(times) {
  return [...times].sort((a, b) => {
    const [ah, am] = a.split(':').map(Number);
    const [bh, bm] = b.split(':').map(Number);
    return (ah * 60 + am) - (bh * 60 + bm);
  });
}

function validatePattern(entries) {
  if (!Array.isArray(entries)) return null;
  const times = [...new Set(entries.filter(validTime))].slice(0, MAX_PATTERN);
  return times.length ? times : null;
}

// Weekly pattern: { "0": ["09:00"], "1": [], ... } keyed by JS day-of-week (0=Sun).
// A day with an empty array means "no posts that day". Returns null if input is unusable.
function validateWeeklyPattern(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  let anyValid = false;
  for (const key of DAY_KEYS) {
    const raw = obj[key];
    if (!Array.isArray(raw)) { out[key] = []; continue; }
    const times = sortTimes([...new Set(raw.filter(validTime))]).slice(0, MAX_PATTERN);
    out[key] = times;
    if (times.length) anyValid = true;
  }
  return anyValid ? out : null;
}

function mergeSettings(row) {
  const r = row || {};
  const num = (v, def) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  const minGap = num(r.min_gap_minutes, DEFAULT_SETTINGS.min_gap_minutes);
  const jitterMin = Math.min(120, Math.max(0, num(r.jitter_min, DEFAULT_SETTINGS.jitter_min)));
  let weekly = null;
  if (r.weekly_pattern != null) {
    const parsed = typeof r.weekly_pattern === 'string'
      ? (() => { try { return JSON.parse(r.weekly_pattern); } catch { return null; } })()
      : r.weekly_pattern;
    weekly = validateWeeklyPattern(parsed);
  }
  return {
    reels_per_day: Math.min(4, Math.max(1, num(r.reels_per_day, DEFAULT_SETTINGS.reels_per_day))),
    min_gap_minutes: Math.min(240, Math.max(60, minGap)),
    jitter_min: jitterMin,
    jitter_max: Math.min(120, Math.max(jitterMin, num(r.jitter_max, DEFAULT_SETTINGS.jitter_max))),
    pattern: validatePattern(r.pattern) || [...DEFAULT_SETTINGS.pattern],
    auto_schedule: typeof r.auto_schedule === 'boolean' ? r.auto_schedule : DEFAULT_SETTINGS.auto_schedule,
    ai_enabled: typeof r.ai_enabled === 'boolean' ? r.ai_enabled : DEFAULT_SETTINGS.ai_enabled,
    ai_model: validModelId(r.ai_model) ? String(r.ai_model).trim() : DEFAULT_SETTINGS.ai_model,
    ai_vision_model: validModelId(r.ai_vision_model) ? String(r.ai_vision_model).trim() : DEFAULT_SETTINGS.ai_vision_model,
    ai_api_key: typeof r.ai_api_key === 'string' ? r.ai_api_key : DEFAULT_SETTINGS.ai_api_key,
    delete_after_post: typeof r.delete_after_post === 'boolean' ? r.delete_after_post : DEFAULT_SETTINGS.delete_after_post,
    weekly_enabled: typeof r.weekly_enabled === 'boolean' ? r.weekly_enabled : DEFAULT_SETTINGS.weekly_enabled,
    weekly_pattern: weekly,
    sync_folder: typeof r.sync_folder === 'string' ? r.sync_folder : DEFAULT_SETTINGS.sync_folder,
    timezone: validTimezone(r.timezone) ? r.timezone : DEFAULT_SETTINGS.timezone,
    ai_prompt: typeof r.ai_prompt === 'string' ? r.ai_prompt.slice(0, 2000) : DEFAULT_SETTINGS.ai_prompt,
    import_batch_size: require('./importWindow.cjs').normalizeBatchSize(r.import_batch_size),
  };
}

function minutesToMs(m) { return m * 60 * 1000; }
function randInt(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }

// Returns the offset (ms) of a timezone at a given instant: (wall-clock-as-UTC) - instant.
function tzOffsetMs(tz, date) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const map = {};
    for (const p of dtf.formatToParts(date)) map[p.type] = p.value;
    let hour = Number(map.hour);
    if (hour === 24) hour = 0;
    const asUTC = Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), hour, Number(map.minute), Number(map.second));
    return asUTC - date.getTime();
  } catch { return 0; }
}

// Build the UTC instant for a wall-clock time (h:m) on the calendar day `day`
// interpreted in timezone `tz`. Falls back to server-local time if tz missing.
function zonedSlot(day, h, m, tz) {
  if (!tz) return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
  const guessUTC = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
  const off1 = tzOffsetMs(tz, new Date(guessUTC));
  let utc = guessUTC - off1;
  const off2 = tzOffsetMs(tz, new Date(utc));
  if (off2 !== off1) utc = guessUTC - off2;
  return new Date(utc);
}

// Format a Date's wall-clock "HH:MM" as seen in timezone `tz`.
function formatInZone(date, tz) {
  if (!tz) return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  try {
    const dtf = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit' });
    const map = {};
    for (const p of dtf.formatToParts(date)) map[p.type] = p.value;
    let hh = map.hour === '24' ? '00' : map.hour;
    return `${hh}:${map.minute}`;
  } catch {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
}

// Returns {year, month, date, dow} of an instant as seen in timezone `tz`.
function zonedDayParts(date, tz) {
  if (!tz) return { year: date.getFullYear(), month: date.getMonth(), date: date.getDate(), dow: date.getDay() };
  try {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
    const map = {};
    for (const p of dtf.formatToParts(date)) map[p.type] = p.value;
    const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return { year: Number(map.year), month: Number(map.month) - 1, date: Number(map.day), dow: dowMap[map.weekday] };
  } catch {
    return { year: date.getFullYear(), month: date.getMonth(), date: date.getDate(), dow: date.getDay() };
  }
}

// Returns the list of daily slot times ("HH:MM") for a given day-of-week (0=Sun),
// honoring a weekly pattern when enabled, otherwise the flat daily pattern.
function slotsForDay(s, dow) {
  if (s.weekly_enabled && s.weekly_pattern) {
    return sortTimes(s.weekly_pattern[String(dow)] || []).slice(0, s.reels_per_day);
  }
  const slots = [...s.pattern];
  while (slots.length && slots.length < s.reels_per_day) {
    const last = slots[slots.length - 1].split(':').map(Number);
    const m = last[0] * 60 + last[1] + s.min_gap_minutes;
    if (m >= 24 * 60) break;
    slots.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  return sortTimes(slots.slice(0, s.reels_per_day));
}

// Core planner. Produces `count` future Date slots starting from `now`, walking
// forward day-by-day, honoring per-day slots, min-gap and jitter. Supports an
// optional campaign window: `startDate` (don't post before) and `endDate`
// (don't post after). Returns as many slots as fit (may be < count if endDate caps it).
function planSchedule(s, count, now, opts = {}) {
  const tz = s.timezone || null;
  const startBoundary = opts.startDate ? new Date(opts.startDate) : now;
  const effectiveNow = startBoundary > now ? startBoundary : now;
  const endBoundary = opts.endDate ? new Date(opts.endDate) : null;
  const times = [];
  const dp0 = zonedDayParts(effectiveNow, tz);
  let cursor = { year: dp0.year, month: dp0.month, date: dp0.date, dow: dp0.dow };
  let prev = null;
  let guard = 0;
  while (times.length < count) {
    if (++guard > 3660) break; // ~10 years of days; avoid infinite loop on empty patterns
    const dayObj = { getFullYear: () => cursor.year, getMonth: () => cursor.month, getDate: () => cursor.date };
    const daySlots = slotsForDay(s, cursor.dow);
    for (const t of daySlots) {
      const [h, m] = t.split(':').map(Number);
      const slot = zonedSlot(dayObj, h, m, tz);
      if (slot > effectiveNow) {
        let cand = new Date(slot.getTime() + randInt(s.jitter_min, s.jitter_max) * 60000);
        if (prev) {
          const minAt = prev.getTime() + minutesToMs(s.min_gap_minutes);
          if (cand.getTime() < minAt) cand = new Date(minAt);
        }
        if (endBoundary && cand > endBoundary) return times;
        times.push(cand);
        prev = cand;
        if (times.length >= count) break;
      }
    }
    const next = new Date(Date.UTC(cursor.year, cursor.month, cursor.date + 1, 12));
    cursor = { year: next.getUTCFullYear(), month: next.getUTCMonth(), date: next.getUTCDate(), dow: next.getUTCDay() };
    const nextMidnight = zonedSlot({ getFullYear: () => cursor.year, getMonth: () => cursor.month, getDate: () => cursor.date }, 0, 0, tz);
    if (endBoundary && nextMidnight > endBoundary) break;
  }
  // Backward-compatible contract: without a campaign end date, the caller expects
  // exactly `count` slots. If the pattern is degenerate (e.g. empty), fail loudly
  // instead of returning a short list. With an endDate, a partial list is valid.
  if (!endBoundary && times.length < count) {
    throw new Error('could not fit schedule — check your posting pattern/times');
  }
  return times;
}

// Given already-occupied future slot instants (from the queue), return the earliest
// instant at which NEW posts may be planned: just after the last occupied slot plus
// min_gap_minutes. Slots in the past (due backlog) don't block planning from now.
// Returns null when nothing relevant is occupied, so callers can plan from now.
function nextFreeStart(s, occupied, now) {
  const nowMs = new Date(now).getTime();
  const list = (occupied || [])
    .map(t => new Date(t))
    .filter(d => !isNaN(d.getTime()) && d.getTime() > nowMs - 60000)
    .sort((a, b) => a - b);
  if (!list.length) return null;
  const last = list[list.length - 1];
  return new Date(last.getTime() + minutesToMs(s.min_gap_minutes || 0));
}

// How many posts can physically fit between now (or startDate) and endDate given
// the pattern + reels_per_day. Used to warn the user before a bulk spread.
function capacityInRange(s, now, startDate, endDate) {
  const tz = s.timezone || null;
  const start = startDate ? new Date(startDate) : now;
  const end = endDate ? new Date(endDate) : null;
  if (!end) return Infinity;
  const effectiveNow = start > now ? start : now;
  const dp0 = zonedDayParts(effectiveNow, tz);
  let cursor = { year: dp0.year, month: dp0.month, date: dp0.date, dow: dp0.dow };
  let capacity = 0;
  let guard = 0;
  for (;;) {
    if (++guard > 3660) break;
    const dayStart = zonedSlot({ getFullYear: () => cursor.year, getMonth: () => cursor.month, getDate: () => cursor.date }, 0, 0, tz);
    if (dayStart > end) break;
    const dayObj = { getFullYear: () => cursor.year, getMonth: () => cursor.month, getDate: () => cursor.date };
    for (const t of slotsForDay(s, cursor.dow)) {
      const [h, m] = t.split(':').map(Number);
      const slot = zonedSlot(dayObj, h, m, tz);
      if (slot > effectiveNow && slot <= end) capacity++;
    }
    const next = new Date(Date.UTC(cursor.year, cursor.month, cursor.date + 1, 12));
    cursor = { year: next.getUTCFullYear(), month: next.getUTCMonth(), date: next.getUTCDate(), dow: next.getUTCDay() };
  }
  return capacity;
}

module.exports = {
  DEFAULT_SETTINGS, validModelId, DAY_KEYS, ALLOWED_TIMEZONES,
  validTime, validTimezone, validatePattern, validateWeeklyPattern, sortTimes,
  mergeSettings, slotsForDay, planSchedule, capacityInRange, nextFreeStart,
  zonedSlot, formatInZone, zonedDayParts,
};
