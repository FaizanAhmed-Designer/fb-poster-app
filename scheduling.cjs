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
  while (slots.length && slots.length < s.reels_per_day) {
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
