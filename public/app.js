const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { accounts: [], pages: [], currentPageId: null, connected: false, expanded: {}, settings: null, tokenCheck: undefined };

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Status is part of the contract: a 409 means the server refused this change
    // (e.g. auto-pilot without a verified token) and the control must be reverted.
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
  return body;
}

function showToast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => { el.classList.add('removing'); setTimeout(() => el.remove(), 300); }, 4000);
}
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// What the queue says when a caption was refused. The route answers 200 with `ok:false` and a
// reason - a missing caption is information, not an outage, and a 5xx would read as "the import
// broke" - so this map is the only thing left that can tell an owner "written" from "refused".
// Every reason in the ratified set has a sentence, including `caption-timeout`: a row the app can
// explain is never rendered as a word with no explanation. This is the ONE map: the toast on the
// AI button and the note on the row both read it through captionSentence(), because a second map
// is how a reason arrives at an owner as a bare machine word. `detail` is already scrubbed and
// capped by the server, and `seen` is model text - neither is ever trusted into HTML unescaped.
//
// Each entry is split in two on purpose. `why` is the fact and is always printed. `action` is a
// door the owner can still use - the one-line box, the 🤖 AI button, the Settings card - and it is
// printed only by a surface that draws that door, because a sentence telling someone to "type one
// line below instead" under a note that deliberately draws no box is two facts on the same row
// contradicting each other. `needs` names which door the action is, so the gate is data and not a
// guess made after the string was built.
const CAPTION_REASON_SENTENCES = {
  'no-ffmpeg': { why: 'No video reader was found on this machine, so nothing could be looked at', action: 'install ffmpeg and ask again', needs: 'ask' },
  'missing-file': { why: 'The video file is gone from the folder, so there was nothing to look at' },
  'unreadable-video': { why: 'That video file could not be read - it may be corrupt, or still being copied' },
  'no-frames': { why: 'No picture could be taken from that video, so there was nothing to describe' },
  'no-api-key': { why: 'No AI key is saved, so no caption was attempted', action: 'add your Groq key in Settings', needs: 'settings' },
  'provider-error': { why: 'The AI service did not answer, so no caption was written', action: 'try again shortly', needs: 'ask' },
  'not-grounded': { why: 'Nothing it wrote could be matched to what it saw, and there was no honest description to post instead', action: 'type one line below instead', needs: 'box' },
  'caption-timeout': { why: 'This clip used up the caption time for this run', action: 'ask for it on its own', needs: 'ask' },
  // The two classes of 429 the provider distinguishes and this app used to report as one. They
  // need opposite answers: one is a minute, the other is the rest of the day.
  'ai-budget': { why: 'The AI word budget for today is used up, so this clip was never asked', action: 'switch this page to prompt-only captions in Settings', needs: 'settings' },
  'rate-limited': { why: 'The AI service was still busy when this clip was asked', action: 'ask again in a minute', needs: 'ask' },
  'caption-off': { why: 'Captions are switched off for this page', action: 'type one line below, or turn them on in Settings', needs: 'box' },
  'no-prompt': { why: 'This page writes captions from its own prompt, but that prompt box is empty', action: 'write the prompt in Settings', needs: 'settings' },
  // The free mode's only refusal. It is not a failure of the clip: the writer will say anything it
  // can defend, and a page with no name and no folder gives it nothing defensible to say.
  'no-words': { why: 'This page has no name and no sync folder, so there was nothing the app is allowed to claim about the clip', action: 'name the page or set its folder in Settings', needs: 'settings' },
};
const CAPTION_NO_SENTENCE = { why: 'No caption was written for this clip' };
// Every door open: what a surface gets when it does not say which doors it draws.
const CAPTION_ALL_DOORS = { box: true, ask: true, settings: true };

// The one reader of the map. An unrecognised reason - one a newer build invented - still gets a
// sentence, because the alternative is printing `not-grounded` at a person who cannot read it.
// `can` is the calling surface's doors; the row passes them, and the toast calls this with none
// because it fires from the button the owner has just pressed, on a row that carries its own
// caption box.
function captionSentence(reason, can) {
  const line = CAPTION_REASON_SENTENCES[reason] || CAPTION_NO_SENTENCE;
  const doors = can || CAPTION_ALL_DOORS;
  return line.action && doors[line.needs] ? `${line.why} - ${line.action}` : line.why;
}

function captionRefusalMessage(r) {
  const why = captionSentence(r && r.reason);
  const detail = String((r && r.detail) || '').slice(0, 200);
  return detail ? `${why}. ${detail}` : `${why}.`;
}

function setLoading(btn, loading) { if (btn) { btn.classList.toggle('loading', loading); btn.disabled = loading; } }

// ---------- Modal focus management (accessibility) ----------
// Traps Tab focus inside an open modal and restores focus to the element that
// opened it on close, so keyboard and screen-reader users are never stranded.
const modalReturnFocus = new WeakMap();
function trapFocus(overlay) {
  const dialog = overlay.querySelector('.modal') || overlay;
  modalReturnFocus.set(overlay, document.activeElement);
  const focusables = () => [...dialog.querySelectorAll('button, [href], input, select, textarea, video[controls], [tabindex]:not([tabindex="-1"])')].filter(el => !el.disabled && el.offsetParent !== null);
  const first = focusables()[0];
  if (first) first.focus();
  overlay._trapHandler = e => {
    if (e.key !== 'Tab') return;
    const items = focusables();
    if (!items.length) return;
    const firstEl = items[0], lastEl = items[items.length - 1];
    if (e.shiftKey && document.activeElement === firstEl) { e.preventDefault(); lastEl.focus(); }
    else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
  };
  overlay.addEventListener('keydown', overlay._trapHandler);
}
function releaseFocus(overlay) {
  if (overlay._trapHandler) { overlay.removeEventListener('keydown', overlay._trapHandler); overlay._trapHandler = null; }
  const prev = modalReturnFocus.get(overlay);
  if (prev && typeof prev.focus === 'function') prev.focus();
  modalReturnFocus.delete(overlay);
}

function openVideoModal(src, title) {
  $('modalTitle').textContent = title || 'Video Preview';
  $('modalVideo').src = src;
  $('videoModal').classList.add('open');
  trapFocus($('videoModal'));
  $('modalVideo').play().catch(() => {});
}
function closeVideoModal() { if (!$('videoModal').classList.contains('open')) return; $('videoModal').classList.remove('open'); $('modalVideo').pause(); $('modalVideo').src = ''; releaseFocus($('videoModal')); }
function closeVerifyModal() { if (!$('verifyModal').classList.contains('open')) return; $('verifyModal').classList.remove('open'); releaseFocus($('verifyModal')); }
$('modalClose').onclick = closeVideoModal;
$('videoModal').onclick = e => { if (e.target === $('videoModal')) closeVideoModal(); };
$('verifyClose').onclick = closeVerifyModal;
$('verifyModal').onclick = e => { if (e.target === $('verifyModal')) closeVerifyModal(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeVideoModal(); closeVerifyModal(); } });

function showHome() {
  $('homeView').classList.remove('hidden');
  $('pageView').classList.add('hidden');
  $('monitorView').classList.add('hidden');
  stopMonitorPolling();
  renderSidebar();
  renderHomeStatusReport();
}
function showPage(page) {
  $('homeView').classList.add('hidden');
  $('pageView').classList.remove('hidden');
  $('pageTitle').textContent = page.name;
  $('pageAvatar').textContent = (page.name || '?').charAt(0).toUpperCase();
  $('folderPageName').textContent = page.name;
  $('monitorView').classList.add('hidden');
  stopMonitorPolling();
  renderSidebar();
}
function showMonitor() {
  $('homeView').classList.add('hidden');
  $('pageView').classList.add('hidden');
  $('monitorView').classList.remove('hidden');
  state.currentPageId = null;
  renderSidebar();
  refreshMonitor();
  startMonitorPolling();
}
function currentPage() { return state.pages.find(p => p.id === state.currentPageId) || null; }

// ---------- System Monitor ----------
function formatTimeAgo(iso) {
  if (!iso) return 'never';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return 'never';
  const diff = Math.max(0, Date.now() - d.getTime());
  const s = Math.round(diff / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.round(h / 24);
  return `${days}d ago`;
}

function formatClock(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}

async function refreshMonitor() {
  const view = $('monitorView');
  if (!view || view.classList.contains('hidden')) return;
  try {
    const [status, summary] = await Promise.all([
      api('/api/monitor/status'),
      api('/api/monitor/summary').catch(() => ({ counts: {}, recent: {} }))
    ]);
    const healthy = status.healthy;
    const ageMs = status.last_tick_age_ms;
    let ageLabel = 'never';
    if (ageMs != null) {
      const s = Math.round(ageMs / 1000);
      ageLabel = s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
    }
    $('monitorHealthIcon').textContent = healthy ? '●' : '○';
    $('monitorHealthIcon').className = 'monitor-icon ' + (healthy ? 'ok' : (status.started ? 'warn' : 'err'));
    $('monitorHealthTitle').textContent = healthy ? 'Healthy' : (status.started ? 'Issue' : 'Stopped');
    $('monitorHealthSub').textContent = status.started ? `Tick every 60s · last ${ageLabel}` : 'Monitor is not running';
    $('monitorLastTick').textContent = status.last_tick_at ? formatClock(status.last_tick_at) : '—';
    $('monitorLastTickSub').textContent = status.last_tick_at ? `${ageLabel} · ${status.last_tick_ok ? 'ok' : 'with error'}` : 'No ticks yet';
    const c = (summary && summary.counts) || {};
    const r = (summary && summary.recent) || {};
    $('monitorRecov24').textContent = (r.recoveries || 0);
    $('monitorTokenAlerts').textContent = (r.tokenAlerts || 0);
    $('monitorErrors24').textContent = (c.error || 0);
    $('monitorTickCount').textContent = status.tick_count || 0;
    updateHeartbeatChip(status);
    loadMonitorEvents();
  } catch (e) {
    $('monitorHealthIcon').textContent = '○';
    $('monitorHealthIcon').className = 'monitor-icon err';
    $('monitorHealthTitle').textContent = 'Unavailable';
    $('monitorHealthSub').textContent = e.message;
  }
}

function updateHeartbeatChip(status) {
  const chip = $('heartbeatChip');
  if (!chip) return;
  if (!status || !status.started) {
    chip.className = 'chip heartbeat stopped';
    chip.textContent = 'Monitor stopped';
    return;
  }
  const ageMs = status.last_tick_age_ms;
  const ok = status.healthy && ageMs != null && ageMs < 5 * 60_000;
  chip.className = 'chip heartbeat ' + (ok ? 'live' : (status.last_tick_ok ? 'warn' : 'err'));
  let age = '—';
  if (ageMs != null) {
    const s = Math.round(ageMs / 1000);
    age = s < 60 ? `${s}s` : `${Math.round(s / 60)}m`;
  }
  chip.textContent = ok ? `Monitor · live ${age}` : `Monitor · ${status.last_tick_ok ? `stale ${age}` : 'tick error'}`;
}

async function renderHomeStatusReport() {
  const box = $('homeStatusContent');
  const report = $('homeStatusReport');
  if (!box || !report) return;
  box.innerHTML = '<div class="status-loading">Loading system report...</div>';
  try {
    const [health, ready] = await Promise.all([
      api('/health').catch(e => ({ ok: false, error: e.message })),
      api('/ready').catch(e => ({ ok: false, error: e.message }))
    ]);
    const serverOk = !health.error;
    const dbOk = ready.db === true;
    const monitorOk = ready.monitor && ready.monitor.started;
    const monitorHealthy = ready.monitor && ready.monitor.healthy;
    const accounts = state.accounts || [];
    const pages = accounts.flatMap(a => a.pages || []);
    const queuePromise = Promise.all(
      pages.map(p => api(`/api/queue?pageId=${encodeURIComponent(p.id)}`).catch(() => ({ rows: [] })))
    );
    const queueResults = await queuePromise;
    let totalPending = 0, totalPosted = 0, totalFailed = 0;
    queueResults.forEach(r => {
      const rows = r.rows || [];
      totalPending += rows.filter(x => x.status === 'queued' || x.status === 'processing').length;
      totalPosted += rows.filter(x => x.status === 'posted').length;
      totalFailed += rows.filter(x => x.status === 'failed').length;
    });
    const renderStatus = (ok) => `<span class="chip ${ok ? 'ok' : 'err'}">${ok ? 'OK' : 'Issue'}</span>`;
    const renderMonitor = () => {
      if (!ready.monitor) return '<span class="chip">No data</span>';
      if (!ready.monitor.started) return '<span class="chip err">Stopped</span>';
      return monitorHealthy
        ? '<span class="chip ok">Healthy</span>'
        : '<span class="chip warn">Unhealthy</span>';
    };
    box.innerHTML = `
      <div class="status-grid">
        <div class="status-item">
          <div class="status-label">Server</div>
          <div class="status-value">${renderStatus(serverOk)}</div>
          <div class="status-meta">${serverOk ? 'Responding' : esc(health.error || 'unreachable')}</div>
        </div>
        <div class="status-item">
          <div class="status-label">Database</div>
          <div class="status-value">${renderStatus(dbOk)}</div>
          <div class="status-meta">${dbOk ? 'Connected' : esc(ready.error || 'unreachable')}</div>
        </div>
        <div class="status-item">
          <div class="status-label">Monitor</div>
          <div class="status-value">${renderMonitor()}</div>
          <div class="status-meta">${ready.monitor && ready.monitor.started ? `Tick ${ready.monitor.last_tick_age_ms != null ? Math.round(ready.monitor.last_tick_age_ms / 1000) + 's ago' : '—'}` : 'Not running'}</div>
        </div>
        <div class="status-item">
          <div class="status-label">Accounts</div>
          <div class="status-value"><span class="chip">${accounts.length} account(s)</span></div>
          <div class="status-meta">${pages.length} page(s) connected</div>
        </div>
        <div class="status-item">
          <div class="status-label">Queue</div>
          <div class="status-value"><span class="chip">${totalPending} pending</span></div>
          <div class="status-meta">${totalPosted} posted · ${totalFailed} failed</div>
        </div>
      </div>
      <div class="status-actions" style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">
        <button class="ghost small" onclick="renderHomeStatusReport()">Refresh</button>
        <button class="ghost small" onclick="showMonitor()">Open Monitor</button>
      </div>`;
    report.classList.remove('hidden');
  } catch (e) {
    box.innerHTML = `<div class="status-error">Could not load system report: ${esc(e.message)}</div>`;
    report.classList.remove('hidden');
  }
}

async function loadMonitorEvents() {
  const box = $('monitorEvents');
  if (!box) return;
  const kind = $('monitorFilterKind').value;
  const sev = $('monitorFilterSeverity').value;
  const lim = $('monitorFilterLimit').value;
  const q = ($('monitorSearch').value || '').trim().toLowerCase();
  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  if (sev) params.set('severity', sev);
  if (lim) params.set('limit', lim);
  try {
    const { events } = await api('/api/monitor/events?' + params.toString());
    const filtered = q
      ? events.filter(e =>
          (e.title || '').toLowerCase().includes(q) ||
          (e.message || '').toLowerCase().includes(q) ||
          (e.kind || '').toLowerCase().includes(q))
      : events;
    renderMonitorEvents(filtered);
    $('monitorEventCount').textContent = `${filtered.length} event${filtered.length === 1 ? '' : 's'}`;
  } catch (e) {
    box.innerHTML = `<div class="monitor-empty">Could not load events: ${esc(e.message)}</div>`;
  }
}

function renderMonitorEvents(events) {
  const box = $('monitorEvents');
  if (!box) return;
  if (!events.length) {
    box.innerHTML = '<div class="monitor-empty">No events match these filters yet.</div>';
    return;
  }
  box.innerHTML = events.map(ev => {
    const sev = (ev.severity || 'info').toLowerCase();
    const detailJson = ev.detail && Object.keys(ev.detail).length
      ? `<pre class="monitor-detail">${esc(JSON.stringify(ev.detail, null, 2))}</pre>`
      : '';
    return `<div class="monitor-row">
      <div class="monitor-time"><div>${formatClock(ev.occurred_at)}</div><div class="muted">${formatTimeAgo(ev.occurred_at)}</div></div>
      <div class="monitor-body"><div class="monitor-title">${esc(ev.title)}</div>${ev.message ? `<div class="monitor-msg">${esc(ev.message)}</div>` : ''}${detailJson}</div>
      <div class="monitor-meta"><span class="badge sev-${esc(sev)}">${esc(sev)}</span><span class="monitor-kind">${esc(ev.kind)}</span></div>
    </div>`;
  }).join('');
}

let monitorPollTimer = null;
function startMonitorPolling() {
  stopMonitorPolling();
  monitorPollTimer = setInterval(() => {
    refreshMonitor();
  }, 15000);
}
function stopMonitorPolling() {
  if (monitorPollTimer) { clearInterval(monitorPollTimer); monitorPollTimer = null; }
}

function renderSidebar() {
  const nav = $('pageNav');
  const onMonitor = !$('monitorView').classList.contains('hidden');
  const monitorLink = `<button class="page-item monitor-link ${onMonitor ? 'active' : ''}" data-nav="monitor">
    <span class="p-avatar">M</span>
    <span class="p-name">System Monitor</span>
  </button>`;
  if (!state.accounts.length) {
    nav.innerHTML = `${monitorLink}<div class="sidebar-empty">No accounts yet.<br>Add an account to start.</div>`;
    const m = nav.querySelector('[data-nav="monitor"]'); if (m) m.onclick = showMonitor;
    return;
  }
  nav.innerHTML = monitorLink + state.accounts.map(acc => {
    const open = state.expanded[acc.id] !== false;
    const pagesHtml = acc.pages.map(p => `
      <button class="page-item ${p.id === state.currentPageId ? 'active' : ''}" data-page="${esc(p.id)}">
        <span class="p-avatar">${esc((p.name || '?').charAt(0).toUpperCase())}</span>
        <span class="p-name">${esc(p.name)}</span>
        <span class="p-count" data-count="${esc(p.id)}">0</span>
      </button>`).join('') || `<div class="acc-empty">${acc.hasToken ? 'No pages on this token' : 'No token — connect one'}</div>`;
    return `
      <div class="acc-group ${open ? 'open' : ''}" data-acc="${esc(acc.id)}">
        <div class="acc-head" data-acc-toggle="${esc(acc.id)}">
          <span class="acc-caret">${open ? '▾' : '▸'}</span>
          <span class="acc-name">${esc(acc.name)}</span>
          <span class="acc-badge ${acc.hasToken ? 'ok' : 'warn'}">${acc.hasToken ? acc.pages.length + 'p' : 'no token'}</span>
        </div>
        <div class="acc-pages" style="display:${open ? 'block' : 'none'}">${pagesHtml}</div>
      </div>`;
  }).join('');
  nav.querySelectorAll('[data-acc-toggle]').forEach(el => {
    el.onclick = () => { const id = el.dataset.accToggle; state.expanded[id] = state.expanded[id] === false; renderSidebar(); refreshPageCounts(); };
  });
  const monitorBtn = nav.querySelector('[data-nav="monitor"]');
  if (monitorBtn) monitorBtn.onclick = showMonitor;
  nav.querySelectorAll('.page-item').forEach(btn => {
    if (btn.dataset.nav === 'monitor') return;
    btn.onclick = () => switchPage(btn.dataset.page);
  });
}

async function refreshPageCounts() {
  for (const p of state.pages) {
    try {
      const { rows } = await api(`/api/queue?pageId=${encodeURIComponent(p.id)}`);
      const pending = rows.filter(r => r.status === 'queued' || r.status === 'processing').length;
      const el = document.querySelector(`[data-count="${CSS.escape(p.id)}"]`);
      if (el) el.textContent = pending;
    } catch {}
  }
}

function accountOfPage(pageId) {
  return state.accounts.find(a => a.pages.some(p => p.id === pageId)) || null;
}

function savePageId(pageId) {
  try { localStorage.setItem('fbposter.currentPageId', pageId); } catch {}
}
function loadSavedPageId() {
  try { return localStorage.getItem('fbposter.currentPageId') || null; } catch { return null; }
}

function switchPage(pageId) {
  if (state.currentPageId === pageId) return;
  if (!guardUnsavedSettings()) return;
  state.currentPageId = pageId;
  savePageId(pageId);
  const page = currentPage();
  if (!page) return;
  showPage(page);
  renderSidebar();
  stopMonitorPolling();
  lastQueueSig = '';
  allRows = [];
  // A verified token belongs to one page's account; carrying the verdict across a
  // page switch would tell the user the new page is safe when it was never checked.
  state.tokenCheck = undefined;
  $('queueList').innerHTML = '';
  loadSettings();
  renderScheduleGuard();
  refreshQueue();
  refreshPreview();
  refreshLimits();
  refreshPhase2();
}

async function boot() {
  try {
    const { accounts } = await api('/api/accounts');
    state.accounts = accounts || [];
    state.pages = state.accounts.flatMap(a => a.pages);
    state.connected = state.pages.length > 0;
    const totalTokens = state.accounts.filter(a => a.hasToken).length;
    $('statusDot').className = 'status-dot ' + (state.connected ? 'connected' : 'disconnected');
    $('statusText').textContent = state.accounts.length
      ? `${state.accounts.length} account(s) · ${state.pages.length} page(s)`
      : 'No accounts';
    renderSidebar();
    renderAccountsList();
    if (state.pages.length) {
      let target = null;
      try {
        const saved = loadSavedPageId();
        const savedExists = saved && state.pages.find(p => p.id === saved);
        const currentExists = state.currentPageId && state.pages.find(p => p.id === state.currentPageId);
        target = (currentExists && state.currentPageId) || (savedExists && saved) || state.pages[0].id;
      } catch { target = state.pages[0].id; }
      switchPage(target);
    } else { state.currentPageId = null; showHome(); }
    refreshPageCounts();
  } catch (e) { showToast(e.message, 'error'); showHome(); }
  startMonitorPolling();
  renderHomeStatusReport();
}
boot();

// ---------- Monitor UI ----------
$('monitorRefresh').onclick = () => refreshMonitor();
$('monitorCsvLink').onclick = async () => {
  try {
    const res = await fetch('/api/monitor/events.csv');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'monitor-events.csv';
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) { showToast('CSV export failed: ' + e.message, 'error'); }
};
['change', 'input'].forEach(evt => {
  $('monitorFilterKind').addEventListener(evt, () => loadMonitorEvents());
  $('monitorFilterSeverity').addEventListener(evt, () => loadMonitorEvents());
  $('monitorFilterLimit').addEventListener(evt, () => loadMonitorEvents());
  $('monitorSearch').addEventListener('input', debounce(loadMonitorEvents, 250));
});

// ---------- License / server-mode (auth + credits) ----------
const licenseState = { serverMode: false, loggedIn: false, email: '', credits: 0, authTab: 'login' };

function updateLicenseBadge() {
  const badge = $('licenseBadge');
  if (!badge) return;
  if (!licenseState.serverMode) { badge.classList.add('hidden'); return; }
  badge.classList.remove('hidden');
  $('creditsChip').textContent = `⚡ ${licenseState.credits} credits`;
  $('licenseEmail').textContent = licenseState.loggedIn ? licenseState.email : '';
  $('licenseAuthBtn').textContent = licenseState.loggedIn ? 'Account' : 'Login';
}

async function refreshLicense() {
  try {
    const s = await api('/api/license/status');
    licenseState.serverMode = !!s.serverMode;
    licenseState.loggedIn = !!s.loggedIn;
    licenseState.email = s.email || '';
    licenseState.credits = s.credits || 0;
    if (licenseState.serverMode && licenseState.loggedIn) {
      try { const m = await api('/api/license/me'); licenseState.credits = m.credits; licenseState.email = m.email; } catch { /* offline server */ }
    }
    updateLicenseBadge();
  } catch { /* endpoint absent = old build */ }
}

function setLicenseAuthTab(tab) {
  licenseState.authTab = tab;
  $('tabLoginBtn').className = tab === 'login' ? 'primary' : 'ghost';
  $('tabSignupBtn').className = tab === 'signup' ? 'primary' : 'ghost';
  $('licenseSubmitBtn').querySelector('.btn-text').textContent = tab === 'login' ? 'Login' : 'Create account';
  $('licenseModalTitle').textContent = tab === 'login' ? 'Sign in' : 'Create account';
}

function renderLicenseModal() {
  const authPane = $('licenseAuthPane');
  const acctPane = $('licenseAccountPane');
  if (licenseState.loggedIn) {
    authPane.classList.add('hidden');
    acctPane.classList.remove('hidden');
    $('licenseModalTitle').textContent = 'Your account';
    $('licenseAccountEmail').textContent = licenseState.email;
    $('licenseAccountCredits').textContent = licenseState.credits;
  } else {
    authPane.classList.remove('hidden');
    acctPane.classList.add('hidden');
    setLicenseAuthTab(licenseState.authTab);
  }
}

function openLicenseModal() { renderLicenseModal(); $('licenseModal').classList.add('open'); trapFocus($('licenseModal')); }
function closeLicenseModal() { if (!$('licenseModal').classList.contains('open')) return; $('licenseModal').classList.remove('open'); releaseFocus($('licenseModal')); }

if ($('licenseAuthBtn')) {
  $('licenseAuthBtn').onclick = openLicenseModal;
  $('creditsChip').onclick = () => { openLicenseModal(); };
  $('licenseModalClose').onclick = closeLicenseModal;
  $('licenseModal').onclick = e => { if (e.target === $('licenseModal')) closeLicenseModal(); };
  $('tabLoginBtn').onclick = () => setLicenseAuthTab('login');
  $('tabSignupBtn').onclick = () => setLicenseAuthTab('signup');

  $('licenseSubmitBtn').onclick = async () => {
    const email = $('licenseEmailInput').value.trim();
    const password = $('licensePassInput').value;
    if (!email || !password) return showToast('Email and password required', 'error');
    const btn = $('licenseSubmitBtn');
    setLoading(btn, true);
    try {
      const path = licenseState.authTab === 'signup' ? '/api/license/signup' : '/api/license/login';
      const r = await api(path, { method: 'POST', body: JSON.stringify({ email, password }) });
      licenseState.loggedIn = true; licenseState.email = r.email; licenseState.credits = r.credits;
      $('licensePassInput').value = '';
      updateLicenseBadge(); renderLicenseModal();
      showToast(licenseState.authTab === 'signup' ? 'Account created' : 'Logged in', 'success');
    } catch (e) { showToast(e.message, 'error'); }
    finally { setLoading(btn, false); }
  };

  $('licenseLogoutBtn').onclick = async () => {
    try { await api('/api/license/logout', { method: 'POST' }); } catch { /* ignore */ }
    licenseState.loggedIn = false; licenseState.email = ''; licenseState.credits = 0;
    updateLicenseBadge(); renderLicenseModal();
    showToast('Logged out', 'info');
  };

  $('licenseConnectBtn').onclick = async () => {
    const token = $('licenseTokenInput').value.trim();
    if (!token) return showToast('Paste a token first', 'error');
    const btn = $('licenseConnectBtn');
    setLoading(btn, true);
    try {
      const r = await api('/api/license/connect', { method: 'POST', body: JSON.stringify({ token }) });
      $('licenseTokenInput').value = '';
      const pages = r.pages || [];
      $('licenseServerPages').textContent = pages.length
        ? `Connected pages: ${pages.map(p => p.name || p.id).join(', ')}`
        : 'Token connected (no pages found)';
      showToast(`Connected ${pages.length} page(s) to server`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
    finally { setLoading(btn, false); }
  };

  document.querySelectorAll('.buyPack').forEach(b => {
    b.onclick = async () => {
      try {
        const r = await api('/api/license/checkout', { method: 'POST', body: JSON.stringify({ priceId: b.dataset.price }) });
        if (r.url) window.open(r.url, '_blank');
        else showToast('Checkout unavailable — Stripe not configured', 'error');
      } catch (e) { showToast(e.message, 'error'); }
    };
  });

  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLicenseModal(); });
  refreshLicense();
}


function daysLeft(iso) {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - Date.now();
  if (diff <= 0) return 0;
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

// Mirrors TOKEN_WARN_DAYS in tokenWatch.cjs — the sidebar must not call a token
// healthy on the same day the app starts nagging about it.
const TOKEN_WARN_DAYS = 10;

function tokenStatusChip(acc) {
  const days = daysLeft(acc.tokenExpiresAt);
  if (days === null) return acc.hasToken ? '<span class="chip warn">Token expiry unknown</span>' : '<span class="chip">No token</span>';
  if (days <= 0) return '<span class="chip err">Token expired</span>';
  if (days <= TOKEN_WARN_DAYS) return `<span class="chip warn">Expires in ${days}d</span>`;
  return `<span class="chip ok">Expires in ${days}d</span>`;
}

function renderAccountsList() {
  const box = $('accountsList');
  if (!box) return;
  if (!state.accounts.length) { box.innerHTML = '<div class="sidebar-empty" style="padding:16px;">No accounts yet — create your first one below.</div>'; return; }
  box.innerHTML = state.accounts.map(acc => `
    <div class="account-card" data-acc="${esc(acc.id)}">
      <div class="account-card-top">
        <div>
          <div class="account-card-name">${esc(acc.name)}</div>
          <div class="account-card-sub">${acc.hasToken ? `${acc.pages.length} page(s) connected` : 'No token connected yet'}</div>
          <div class="account-card-sub">${tokenStatusChip(acc)}</div>
        </div>
        <div class="account-card-actions">
          <button class="ghost small" data-rename="${esc(acc.id)}">Rename</button>
          <button class="ghost small danger" data-delacc="${esc(acc.id)}">Delete</button>
        </div>
      </div>
      <div class="account-card-connect">
        ${acc.hasToken ? `
          <button class="primary small" data-refresh="${esc(acc.id)}"><span class="spinner"></span><span class="btn-text">Refresh Token</span></button>
          <button class="ghost small" data-disconnect="${esc(acc.id)}">Disconnect</button>
        ` : `
          <input type="password" class="acc-token" data-token="${esc(acc.id)}" placeholder="EAAG... paste this account's token" autocomplete="off">
          <button class="primary small" data-connect="${esc(acc.id)}"><span class="spinner"></span><span class="btn-text">Connect</span></button>
        `}
      </div>
      ${acc.pages.length ? `<div class="account-card-pages">${acc.pages.map(p => `<span class="pg-chip">${esc(p.name)}</span>`).join('')}</div>` : ''}
    </div>`).join('');

  box.querySelectorAll('[data-connect]').forEach(b => b.onclick = () => connectAccount(b.dataset.connect, box.querySelector(`[data-token="${CSS.escape(b.dataset.connect)}"]`), b));
  box.querySelectorAll('[data-disconnect]').forEach(b => b.onclick = () => disconnectAccount(b.dataset.disconnect));
  box.querySelectorAll('[data-refresh]').forEach(b => b.onclick = () => refreshTokenAccount(b.dataset.refresh, b));
  box.querySelectorAll('[data-rename]').forEach(b => b.onclick = () => renameAccount(b.dataset.rename));
  box.querySelectorAll('[data-delacc]').forEach(b => b.onclick = () => deleteAccount(b.dataset.delacc));
}

async function connectAccount(accId, input, btn) {
  const token = (input?.value || '').trim();
  if (!token) { showToast('Paste the token first', 'warning'); input?.focus(); return; }
  setLoading(btn, true);
  try {
    const r = await api(`/api/accounts/${accId}/connect`, { method: 'POST', body: JSON.stringify({ token }) });
    if (input) input.value = '';
    const next = r.pages.length ? ' Next: click a page in the sidebar.' : '';
    showToast(`Connected — ${r.pages.length} page(s).${next}`, 'success');
    await boot();
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
}

async function disconnectAccount(accId) {
  if (!confirm('Disconnect this token? The account, its pages, queue and stats stay saved. Reconnect the same token later to sync everything back.')) return;
  try {
    await api(`/api/accounts/${accId}/disconnect`, { method: 'POST' });
    showToast('Token disconnected — data preserved', 'info');
    await boot();
  } catch (e) { showToast(e.message, 'error'); }
}

async function refreshTokenAccount(accId, btn) {
  setLoading(btn, true);
  try {
    const r = await api(`/api/accounts/${accId}/refresh-token`, { method: 'POST' });
    const exp = r.expiresAt ? ` — expires ${new Date(r.expiresAt).toLocaleDateString()}` : '';
    showToast(`${r.message || 'Tokens renewed'}${exp}`, r.ok ? 'success' : 'warning');
    await boot();
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
}

async function renameAccount(accId) {
  const acc = state.accounts.find(a => a.id === accId);
  const name = prompt('Account name:', acc?.name || '');
  if (!name || !name.trim()) return;
  try { await api(`/api/accounts/${accId}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) }); await boot(); }
  catch (e) { showToast(e.message, 'error'); }
}

async function deleteAccount(accId) {
  if (!confirm('Delete this account permanently? This removes its token from the app. (Queue rows in the database are kept but pages will disappear until reconnected elsewhere.)')) return;
  try { await api(`/api/accounts/${accId}`, { method: 'DELETE' }); showToast('Account deleted', 'info'); await boot(); }
  catch (e) { showToast(e.message, 'error'); }
}

async function createAccount() {
  const btn = $('createAccountBtn');
  const name = $('newAccountName').value.trim();
  if (!name) { showToast('Enter an account name', 'warning'); $('newAccountName').focus(); return; }
  setLoading(btn, true);
  try {
    await api('/api/accounts', { method: 'POST', body: JSON.stringify({ name }) });
    $('newAccountName').value = '';
    showToast('Account created — now connect its token', 'success');
    await boot();
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
}
$('createAccountBtn').onclick = createAccount;
$('addAccountBtn').onclick = () => { showHome(); $('newAccountName').focus(); };

async function refreshLimits() {
  if (!state.currentPageId) return;
  try {
    const l = await api(`/api/limits?pageId=${encodeURIComponent(state.currentPageId)}`);
    const chip = $('limitChip');
    chip.className = 'chip' + (l.used >= l.limit ? ' err' : l.used >= l.blockAt ? ' warn' : '');
    chip.textContent = `${l.used}/${l.limit} used (24h)`;
  } catch {}
}

const PRESETS = {
  morning: ['08:00', '11:00', '14:00'],
  afternoon: ['12:00', '15:00', '19:00'],
  evening: ['17:00', '20:00', '22:00'],
  spread: ['09:00', '14:00', '21:00'],
};

document.querySelectorAll('[data-preset]').forEach(btn => {
  btn.onclick = () => { renderPatternInputs(PRESETS[btn.dataset.preset]); markSettingsDirty(); showToast(`Preset applied: ${PRESETS[btn.dataset.preset].join(', ')}`, 'info'); };
});

let settingsDirty = false;
function markSettingsDirty() { settingsDirty = true; renderScheduleGuard(); }

// Spreading reads the times already saved in the database, not the ones on
// screen, so an unsaved edit would silently schedule something different.
function renderScheduleGuard() {
  const el = $('scheduleGuard');
  if (el) el.hidden = !settingsDirty;
  renderSetupGuide();
}

// ---------- Guided setup: the one path, in order ----------
// Every state here comes from the server or the live queue, so the guide can never
// claim a step is done that only exists in the form.
function setupSteps() {
  const s = state.settings;
  const queued = allRows.filter(r => r.status === 'queued').length;
  const t = state.tokenCheck;
  const batch = s ? (s.import_batch_size || 25) : 25;
  return [
    {
      label: 'Pick your timezone and posting times',
      detail: s ? `${s.timezone} · ${s.reels_per_day}/day at ${(s.pattern || []).join(', ')}` : 'Loading your saved times…',
      target: 'settingsCard',
      done: !!(s && (s.pattern || []).length),
    },
    {
      label: 'Choose the folder your videos live in',
      detail: s && s.sync_folder ? s.sync_folder : 'No folder yet — videos in it join the queue automatically',
      target: 'folderCard',
      done: !!(s && s.sync_folder),
    },
    {
      label: `Put up to ${batch} videos in the queue`,
      detail: queued ? `${queued} queued and waiting to post` : 'Nothing queued yet — load the folder',
      target: 'queueCard',
      done: queued > 0,
    },
    {
      label: 'Check the token can still post',
      detail: t === undefined ? 'Not checked yet — press "Do step 4"'
        : t.ok ? (t.daysLeft === null ? 'Verified — no expiry set' : `Verified — ${t.daysLeft} day(s) left`)
          : `Could not verify: ${t.reason || 'unknown reason'}`,
      target: 'setupGuide',
      done: !!(t && t.ok),
      action: 'verify',
    },
    {
      label: 'Start auto-pilot',
      detail: s && s.auto_schedule ? 'On — videos post themselves at your times' : 'Off — press Start auto-pilot below',
      target: 'settingsCard',
      done: !!(s && s.auto_schedule),
    },
  ];
}

function renderSetupGuide() {
  const box = $('setupSteps');
  if (!box) return;
  const steps = setupSteps();
  const firstOpen = steps.findIndex(x => !x.done);
  box.innerHTML = steps.map((x, i) => `
    <li class="setup-step ${x.done ? 'done' : ''}${i === firstOpen ? ' current' : ''}" data-index="${i}" data-target="${esc(x.target)}">
      <span class="setup-num">${x.done ? '✓' : i + 1}</span>
      <span class="setup-label">${esc(x.label)}<span class="setup-detail">${esc(x.detail)}</span></span>
    </li>`).join('');
  box.querySelectorAll('.setup-step').forEach(el => {
    el.onclick = () => goToSetupStep(Number(el.dataset.index));
  });

  const next = $('setupNext');
  const note = $('setupNote');
  const start = $('setupStart');
  if (next) {
    const text = next.querySelector('.btn-text');
    if (firstOpen === -1) {
      next.disabled = true;
      if (text) text.textContent = 'All set';
      if (note) note.textContent = 'Everything is in place. Videos post themselves at your times, and new ones from the folder join as slots free up.';
    } else {
      next.disabled = false;
      if (text) text.textContent = `Do step ${firstOpen + 1}`;
      if (note) note.textContent = steps[firstOpen].label + '.';
    }
  }
  if (start) {
    // Auto-pilot is meaningless without times and without something to post, so
    // the button waits for those two rather than failing later with a vague error.
    start.disabled = !steps[0].done || !steps[2].done;
    const text = start.querySelector('.btn-text');
    if (text) text.textContent = steps[4].done ? 'Re-apply my times' : 'Start auto-pilot';
  }
  refreshPowerStrip();
}

function goToSetupStep(i) {
  const steps = setupSteps();
  const step = steps[i];
  if (!step) return;
  if (step.action === 'verify') { verifyPageToken(); return; }
  const target = document.getElementById(step.target);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const focusable = target.querySelector('select, input:not([type=hidden]), button');
  if (focusable) setTimeout(() => focusable.focus({ preventScroll: true }), 400);
}

$('setupNext')?.addEventListener('click', () => {
  const open = setupSteps().findIndex(x => !x.done);
  if (open >= 0) goToSetupStep(open);
});

// The single "reschedule everything on the times I just chose" action. It saves
// first (so the typed times are the ones applied), passes the server's
// verify-before-auto-pilot gate, then schedules the whole queue.
$('setupStart')?.addEventListener('click', async () => {
  const btn = $('setupStart');
  const queued = allRows.filter(r => r.status === 'queued').length;
  if (!queued) { showToast('Queue something first — step 3.', 'warning'); return; }
  if (!confirm(`Start auto-pilot?\n\n• Saves the times you chose\n• Checks the token can still post\n• Puts all ${queued} queued video(s) on those times\n\nNothing is posted immediately.`)) return;
  setLoading(btn, true);
  try {
    const body = collectSettings();
    body.auto_schedule = true;
    const saved = await api('/api/settings', { method: 'POST', body: JSON.stringify(body) });
    settingsDirty = false;
    if (saved.tokenWarning) showToast(saved.tokenWarning, 'warning');
    const r = await api('/api/schedule/apply', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    let text = `Auto-pilot on — ${r.scheduled} video(s) scheduled (nothing posted yet)`;
    if (r.overflow > 0) text += `. ${r.overflow} did not fit and will be picked up later`;
    showToast(text, 'success');
    await loadSettings();
    refreshQueue(); refreshPreview(); refreshPageCounts();
  } catch (e) {
    showToast(e.message, 'error');
    if (e.status === 409) $('autoSchedule').checked = false;
    renderSetupGuide();
  }
  setLoading(btn, false);
});

// What is scheduled, and when. It used to also instruct: "Keep the PC awake — do not let it
// sleep", which was an order resting on the app secretly holding the machine awake. The app
// does not do that any more, so the sentence would now be a lie twice over - a promise it
// cannot keep and a nag the user asked to have removed. Facts only: what is queued, when it
// goes out, and the one condition that actually controls it (this is running).
async function refreshPowerStrip() {
  const el = $('powerStrip');
  if (!el) return;
  try {
    const p = await api('/api/power');
    if (p.posting) {
      el.innerHTML = '⏳ <b>Uploading now</b> — one video at a time. Sleep or shutdown is never blocked: an interrupted upload resumes from where it stopped.';
    } else if (p.nextDue) {
      const when = new Date(p.nextDue.scheduledFor);
      el.innerHTML = `⏰ Next: <b>${esc(p.nextDue.fileName)}</b> at <b>${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</b> (${p.nextDue.minutesAway} min) — posts while FB Poster is running.`;
    } else if (p.overdue > 0) {
      el.innerHTML = `▶ ${p.overdue} video(s) are due and will post one at a time, oldest first.`;
    } else {
      el.innerHTML = '💤 Nothing scheduled.';
    }
  } catch {
    el.textContent = '';
  }
}

setInterval(refreshPowerStrip, 30000);

async function verifyPageToken() {
  if (!state.currentPageId) return;
  const box = $('setupSteps');
  if (!box) return;
  try {
    state.tokenCheck = await api(`/api/pages/${encodeURIComponent(state.currentPageId)}/verify-token`, { method: 'POST' });
  } catch (e) {
    state.tokenCheck = { ok: false, reason: e.message };
  }
  renderSetupGuide();
  if (state.tokenCheck.ok) showToast('Token verified — this page can post.', 'success');
  else showToast(state.tokenCheck.reason || 'Token could not be verified.', state.tokenCheck.unverified ? 'warning' : 'error');
}

function guardUnsavedSettings() {
  if (!settingsDirty) return true;
  const stay = confirm('This page has unsaved settings.\n\nOK = Stay here and click "Save Settings" first\nCancel = Discard changes and open the other page');
  if (stay) return false;
  settingsDirty = false;
  renderScheduleGuard();
  return true;
}

function tzOffsetMs(utcMs, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const map = {};
  for (const p of dtf.formatToParts(new Date(utcMs))) map[p.type] = p.value;
  let hour = +map.hour; if (hour === 24) hour = 0;
  const asUTC = Date.UTC(+map.year, +map.month - 1, +map.day, hour, +map.minute, +map.second);
  return asUTC - utcMs;
}

function convertToPkt(hhmm, sourceTz) {
  const [h, m] = hhmm.split(':').map(Number);
  const now = new Date();
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m);
  const utc = base - tzOffsetMs(base, sourceTz);
  const pktMs = utc + tzOffsetMs(utc, 'Asia/Karachi');
  const pkt = new Date(pktMs);
  const hh = String(pkt.getUTCHours()).padStart(2, '0');
  const mm = String(pkt.getUTCMinutes()).padStart(2, '0');
  const dayDiff = Math.floor(pktMs / 86400000) - Math.floor(base / 86400000);
  const tag = dayDiff > 0 ? ' (next day)' : dayDiff < 0 ? ' (prev day)' : '';
  return `${hh}:${mm}${tag}`;
}

function to12h(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  let hr = h % 12; if (hr === 0) hr = 12;
  return `${hr}:${String(m).padStart(2, '0')} ${ampm}`;
}

function pktTo12h(pkt) {
  const [time, ...rest] = pkt.split(' ');
  const tag = rest.join(' ');
  return `${to12h(time)}${tag ? ' ' + tag : ''}`;
}

function updatePktHint() {
  const el = $('pktHint');
  if (!el) return;
  const tz = $('timezone') ? $('timezone').value : 'Europe/London';
  const tzLabel = ($('timezone') && $('timezone').selectedOptions[0])
    ? $('timezone').selectedOptions[0].textContent.split('—')[0].trim()
    : 'Local';
  const times = [...document.querySelectorAll('.pattern-time')].map(x => x.value).filter(Boolean);
  if (!times.length) { el.innerHTML = ''; return; }
  const rows = times.map((t, i) =>
    `Post ${i + 1}:  ${to12h(t)} (${tzLabel})  →  ${pktTo12h(convertToPkt(t, tz))} in Pakistan`
  );
  el.innerHTML = `<strong>When it's posting time, in Pakistan it will be:</strong><br>${rows.join('<br>')}`;
}

function runScheduleAutoCheck() {
  const warnings = [];
  if ($('weeklyEnabled').checked) {
    const wp = collectWeeklyPattern();
    if (!wp) warnings.push('Weekly planner is on but no day has a time set.');
  } else {
    const times = [...document.querySelectorAll('.pattern-time')].map(x => x.value).filter(Boolean);
    if (!times.length) warnings.push('No posting time is set.');
    if (new Set(times).size !== times.length) warnings.push('Two or more posts have the exact same time (duplicate time).');
    const gapMin = (Number($('minGap').value) || 0) * 60;
    const sorted = [...times].sort();
    for (let i = 1; i < sorted.length; i++) {
      const [h1, m1] = sorted[i - 1].split(':').map(Number);
      const [h2, m2] = sorted[i].split(':').map(Number);
      if ((h2 * 60 + m2) - (h1 * 60 + m1) < gapMin) {
        warnings.push(`${sorted[i - 1]} and ${sorted[i]} do not have the full gap (${Number($('minGap').value) || 0}h) between them.`);
      }
    }
    const reels = Number($('reelsPerDay').value);
    if (times.length < reels) warnings.push(`Reels per day is set to ${reels} but only ${times.length} time(s) were provided.`);
  }
  return warnings;
}

// ---------- The model lists ----------
// Which models exist is not this file's decision, and never was: it is the account's. The two
// names that used to be typed into the markup were wrong on this machine's account (one the
// account does not have, one that cannot see a video), which is how the wrong default survived -
// nobody could tell from a dropdown that the answer had already been chosen for it.
// NO_MODEL_OPTION is what an empty list shows: a stated absence and nothing more. It deliberately
// does not name a cause - the select cannot know whether the key is missing, the account was slow
// or the app could not be reached, and this machine's Settings page proves the point: a key IS
// saved while the list is empty. The note under the selects is the one that states the cause,
// because only it has the answer from /api/ai/models.
const NO_MODEL_OPTION = 'No model to show';

function fillModelSelect(sel, chosen, models, visionModel) {
  if (!sel) return;
  const list = models.slice();
  // A saved model the account no longer offers is put in the list and MARKED. Silently selecting
  // something else instead is the exact failure this whole change exists to stop: the row, the
  // setting and the dropdown agreeing on a lie.
  if (chosen && !list.includes(chosen)) list.unshift(chosen);
  const listed = list.length > 0 && models.length > 0;
  sel.innerHTML = list.length
    ? list.map(m => `<option value="${esc(m)}">${esc(m)}${m === visionModel ? ' (sees the video)' : ''}${listed && !models.includes(m) ? ' - not on this account' : ''}</option>`).join('')
    : `<option value="">${esc(NO_MODEL_OPTION)}</option>`;
  sel.value = chosen || (list[0] || '');
}

// One renderer for both selects, because "which model reads the clip" and "which one writes text"
// come from the same answer and must not be able to disagree about what the account said.
// `saved` is the settings the page already has; `r.ok === undefined` means the account has not
// been asked yet, which is a state with its own honest copy.
function renderAiModels(r, saved = {}) {
  const vision = $('aiVisionModel');
  const text = $('aiModel');
  const note = $('aiModelNote');
  const res = r || {};
  const models = Array.isArray(res.models) ? res.models.filter(m => typeof m === 'string' && m) : [];
  const visionModel = String(res.vision || '');
  // An empty saved vision model means "the app default", and the app default is what the endpoint
  // just named - so the select shows the thing that will actually be asked, not a blank.
  fillModelSelect(vision, String(saved.ai_vision_model || '') || visionModel, models, visionModel);
  fillModelSelect(text, String(saved.ai_model || ''), models, visionModel);
  if (!note) return;
  if (res.ok === false && res.error === 'no-api-key') {
    note.textContent = 'No AI key is saved, so the app cannot ask your account which models it has. Add your Groq key below.';
  } else if (res.ok === false) {
    note.textContent = 'Your account could not be asked just now, so this list may be incomplete. Captions still use the model saved here.';
  } else if (res.ok === true && !models.length) {
    note.textContent = 'Your account reported no models.';
  } else if (models.length) {
    note.textContent = 'These are the models your account offers right now. Captions are written from frames pulled out of each video, so the vision model is the one that reads the clip.';
  }
}

// Asked wherever settings are fetched. The saved values are painted first and the account answer
// replaces them when it arrives: a settings open should never sit on an empty dropdown because a
// free HTTP call is slow.
async function loadAiModels(pageId, saved) {
  const s = saved || state.settings || {};
  renderAiModels({ models: [] }, s);
  let res;
  try {
    res = await api(`/api/ai/models?pageId=${encodeURIComponent(pageId || '')}`);
  } catch (e) {
    // The endpoint answers 200 for a refusal and a throw here means the app itself could not be
    // reached - never a verdict about the key or the account, and it is not described as one.
    res = { ok: false, models: [], error: 'unreachable' };
  }
  renderAiModels(res, s);
}

// The two controls that only mean something in one mode. Showing "Frames read per video" to a
// page whose captions come from the owner's instructions is how a settings screen teaches a
// person that nothing on it is trustworthy.
function renderAiModeRows() {
  const mode = $('aiCaptionMode') ? $('aiCaptionMode').value : 'vision';
  const framesRow = $('aiFramesRow');
  if (framesRow) framesRow.style.display = mode === 'vision' ? '' : 'none';
  const vision = $('aiVisionModel');
  const text = $('aiModel');
  if (vision) vision.closest('label').style.opacity = mode === 'vision' ? '' : '.45';
  if (text) text.closest('label').style.opacity = mode === 'custom' ? '' : '.45';
  const hint = $('aiModeHint');
  if (hint) {
    hint.innerHTML = mode === 'local'
      // The mode that never sends anything anywhere. Said in the units the owner cares about,
      // because "free" alone does not explain why the captions still describe the clip.
      ? '<b>On this PC</b> costs nothing: FB Poster reads the file with its own ffmpeg and writes the caption from what it measured - the length, the light level, how deep the colour is, whether the light jumps. It cannot name anything it did not measure, so it will never invent a subject; what it says, it can show you the number for. No AI call, no key needed, nothing that can run out.'
      : mode === 'custom'
      ? 'Prompt-only captions never look at the video, so nothing is verified against it — the text is exactly what your instructions asked for. It spends the text model\'s own daily allowance, which is separate from the one the frames spend.'
      : mode === 'off'
        ? 'Nothing is asked of the AI service on this page. Imported videos keep whatever caption you type, and the folder still posts.'
        : '<b>Frames</b> is the verified option, and the expensive one: the AI service charges a flat block of 2048 words per image whether the picture is busy or not, so one caption at one frame is about 2,545 words - and a 249-clip folder import is how a day\'s budget disappears in one click.';
  }
}

// What the owner's numbers actually do to a scheduled time, spelled out under the boxes. A
// range that will never be drawn (0% chance, or a tier that collapsed to one value) is said so
// here rather than discovered months later from a schedule that looks mechanical.
function renderJitterHint() {
  const el = $('jitterHint');
  if (!el) return;
  const n = (id, def) => { const v = Number($(id) && $(id).value); return Number.isFinite(v) ? v : def; };
  const lo = n('jitterMin', 2), hi = n('jitterMax', 3), bigLo = n('jitterBigMin', 10), bigHi = n('jitterBigMax', 15), pct = n('jitterBigPct', 15);
  if (hi <= 0 && bigHi <= 0) { el.textContent = 'Times are not shifted — every post lands on the minute you picked.'; return; }
  const small = lo === hi ? `${lo} min` : `${lo}–${hi} min`;
  const parts = [`Most posts land within ±${small} of the time you set, half earlier and half later.`];
  if (pct > 0 && bigHi > 0) parts.push(`About ${pct}% of them move ±${bigLo === bigHi ? bigLo : `${bigLo}–${bigHi}`} min instead.`);
  if (pct === 0) parts.push('The rare bigger shift is switched off (0%).');
  el.textContent = parts.join(' ');
}

// The provider's own numbers, read back from the last answer it gave this machine. An owner who
// is told "the AI service did not answer" and retries all day is the failure this exists to
// prevent; a bar that says 199,287 of 200,000, resetting at 09:52, is a fact they can plan
// around - and the reason the vision budget is the first thing to spend is that every image is
// billed a flat block of words.
async function loadAiBudget() {
  const el = $('aiBudget');
  if (!el) return;
  let b = null;
  try { b = await api('/api/ai/budget'); } catch { return; }
  const models = (b && b.models) || [];
  if (!models.length) { el.style.display = 'none'; return; }
  const worst = models.reduce((a, m) => {
    const ua = m.dailyLimit ? m.dailyUsed / m.dailyLimit : 0;
    const ub = a && a.dailyLimit ? a.dailyUsed / a.dailyLimit : 0;
    return !a || ua >= ub ? m : a;
  }, null);
  const fmt = (n) => Number(n || 0).toLocaleString();
  el.style.display = '';
  el.className = 'chip ' + (worst && worst.dailyLimit && worst.dailyUsed / worst.dailyLimit > 0.85 ? 'err' : 'ok');
  // The daily ceiling is only ever stated by a refusal, so a good answer leaves it as a kept figure
  // from an earlier one. It is shown whatever the last answer was - hiding it made the panel blank
  // out at the exact moment posting was working - and it is labelled with the time it was read,
  // because "1,591 left" from two hours ago and "1,591 left" now are not the same sentence.
  const dailyKnown = worst && worst.dailyLimit && worst.dailyUsed !== null && worst.dailyUsed !== undefined;
  if (dailyKnown) {
    const until = worst.resetsAt ? new Date(worst.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'later';
    const readAt = worst.dailySeenAt && worst.seenAt && worst.seenAt - worst.dailySeenAt > 60_000
      ? ` (read at ${new Date(worst.dailySeenAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : '';
    el.textContent = `AI word budget: ${fmt(worst.dailyUsed)} of ${fmt(worst.dailyLimit)} used today${readAt} — resets about ${until}. ${fmt(worst.dailyLimit - worst.dailyUsed)} words left (1 frame ≈ 2,100, 3 frames ≈ 7,400).`;
  } else if (worst && worst.perMinuteLimit) {
    el.textContent = `AI service is answering normally — ${fmt(worst.perMinuteRemaining)} of ${fmt(worst.perMinuteLimit)} words per minute free.`;
  } else {
    el.textContent = 'The AI service has not answered a caption from this machine yet, so its limits are unknown.';
  }
}

async function loadSettings() {
  if (!state.currentPageId) return;
  try {
    const s = await api(`/api/settings?pageId=${encodeURIComponent(state.currentPageId)}`);
    // The guide reads the *saved* settings, not the form, so an unsaved edit can
    // never make a step look complete that the server does not know about.
    state.settings = s;
    $('reelsPerDay').value = s.reels_per_day;
    if ($('timezone')) $('timezone').value = s.timezone || 'Europe/London';
    $('minGap').value = s.min_gap_minutes / 60;
    if ($('jitterMin')) $('jitterMin').value = s.jitter_min;
    if ($('jitterMax')) $('jitterMax').value = s.jitter_max;
    if ($('jitterBigMin')) $('jitterBigMin').value = s.jitter_big_min;
    if ($('jitterBigMax')) $('jitterBigMax').value = s.jitter_big_max;
    if ($('jitterBigPct')) $('jitterBigPct').value = s.jitter_big_pct;
    // A null cap is "use reels per day", and the box shows that as empty rather than as a 0
    // that would read like the page is switched off.
    if ($('dailyPageCap')) $('dailyPageCap').value = (s.daily_page_cap === null || s.daily_page_cap === undefined) ? '' : s.daily_page_cap;
    renderJitterHint();
    updatePktHint();
    $('autoSchedule').checked = s.auto_schedule;
    renderPatternInputs(s.pattern);
    $('weeklyEnabled').checked = !!s.weekly_enabled;
    renderWeeklyInputs(s.weekly_pattern);
    toggleWeeklyBox();
    $('aiEnabled').checked = s.ai_enabled;
    // Neither model select has its value set here. The list is the account's, so renderAiModels
    // owns both the options and which one is selected - loadAiModels paints what is saved first,
    // then what the account answers, so the box is never empty while that is in flight.
    if ($('aiPrompt')) $('aiPrompt').value = s.ai_prompt || '';
    if ($('aiCaptionMode')) $('aiCaptionMode').value = s.ai_caption_mode || 'vision';
    if ($('aiFrames')) $('aiFrames').value = String(s.ai_frames || 1);
    renderAiModeRows();
    loadAiModels(state.currentPageId, s);
    $('deleteAfterPost').checked = s.delete_after_post;
    if ($('syncFolder')) $('syncFolder').value = s.sync_folder || '';
    if ($('importBatchSize')) $('importBatchSize').value = s.import_batch_size || 25;
    $('aiApiKey').value = '';
    $('aiApiKey').placeholder = s.ai_api_key_set ? `Saved: ${s.ai_api_key}` : 'gsk_... (get free at console.groq.com)';
    const st = $('aiKeyStatus');
    st.className = 'chip ' + (s.ai_api_key_set ? 'ok' : 'warn');
    st.textContent = s.ai_api_key_set ? 'API key saved ✓' : 'No API key yet';
    renderSetupGuide();
    renderJitterHint();
    loadAiBudget();
  } catch (e) { $('settingsMsg').className = 'chip err'; $('settingsMsg').textContent = e.message; }
}

function collectSettings() {
  const pattern = [...document.querySelectorAll('.pattern-time')].map(x => x.value).filter(Boolean);
  return {
    pageId: state.currentPageId,
    reels_per_day: Number($('reelsPerDay').value),
    timezone: $('timezone') ? $('timezone').value : 'Europe/London',
    min_gap_minutes: Number($('minGap').value) * 60,
    jitter_min: $('jitterMin') ? Number($('jitterMin').value) : 0,
    jitter_max: $('jitterMax') ? Number($('jitterMax').value) : 0,
    jitter_big_min: $('jitterBigMin') ? Number($('jitterBigMin').value) : 10,
    jitter_big_max: $('jitterBigMax') ? Number($('jitterBigMax').value) : 15,
    jitter_big_pct: $('jitterBigPct') ? Number($('jitterBigPct').value) : 15,
    // Empty box = no override = the page's own reels-per-day, which is what `null` means to the
    // server. Sending 0 here would park every page whose owner never touched the box.
    daily_page_cap: $('dailyPageCap') && $('dailyPageCap').value !== '' ? Number($('dailyPageCap').value) : null,
    ai_caption_mode: $('aiCaptionMode') ? $('aiCaptionMode').value : 'vision',
    ai_frames: $('aiFrames') ? Number($('aiFrames').value) : 1,
    pattern,
    auto_schedule: $('autoSchedule').checked,
    ai_enabled: $('aiEnabled').checked,
    ai_model: $('aiModel').value,
    ai_vision_model: $('aiVisionModel') ? $('aiVisionModel').value : undefined,
    ai_api_key: $('aiApiKey').value.trim(),
    ai_prompt: $('aiPrompt') ? $('aiPrompt').value.trim() : '',
    delete_after_post: $('deleteAfterPost').checked,
    weekly_enabled: $('weeklyEnabled').checked,
    weekly_pattern: collectWeeklyPattern(),
    sync_folder: $('syncFolder') ? $('syncFolder').value.trim() : '',
    import_batch_size: $('importBatchSize') ? Number($('importBatchSize').value) : undefined,
  };
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function renderWeeklyInputs(weekly) {
  const box = $('weeklyBox');
  box.innerHTML = '';
  const max = Number($('reelsPerDay').value) || 3;
  for (let d = 0; d < 7; d++) {
    const times = (weekly && Array.isArray(weekly[d])) ? weekly[d] : [];
    const row = document.createElement('div');
    row.className = 'weekly-row';
    row.dataset.dow = d;
    const name = document.createElement('div');
    name.className = 'weekly-day';
    name.textContent = DAY_NAMES[d].slice(0, 3);
    row.appendChild(name);
    const inputs = document.createElement('div');
    inputs.className = 'weekly-times';
    for (let i = 0; i < max; i++) {
      const inp = document.createElement('input');
      inp.type = 'time';
      inp.className = 'weekly-time';
      if (times[i]) inp.value = times[i];
      inp.disabled = !$('weeklyEnabled').checked;
      inp.onchange = markSettingsDirty;
      inputs.appendChild(inp);
    }
    row.appendChild(inputs);
    box.appendChild(row);
  }
}

function collectWeeklyPattern() {
  const out = {};
  let any = false;
  document.querySelectorAll('#weeklyBox .weekly-row').forEach(row => {
    const dow = row.dataset.dow;
    const times = [...row.querySelectorAll('.weekly-time')].map(x => x.value).filter(Boolean);
    out[dow] = times;
    if (times.length) any = true;
  });
  return any ? out : null;
}

function toggleWeeklyBox() {
  const on = $('weeklyEnabled').checked;
  $('weeklyBox').style.display = on ? 'grid' : 'none';
  $('patternBox').style.opacity = on ? '0.4' : '1';
  $('patternBox').style.pointerEvents = on ? 'none' : 'auto';
  $('weeklyBox').style.opacity = on ? '1' : '0.4';
  $('weeklyBox').style.pointerEvents = on ? 'auto' : 'none';
  [...document.querySelectorAll('.pattern-time')].forEach(i => { i.disabled = on; });
  [...document.querySelectorAll('.weekly-time')].forEach(i => { i.disabled = !on; });
  document.querySelectorAll('[data-preset]').forEach(b => { b.disabled = on; b.style.opacity = on ? '0.4' : '1'; });
  const lp = $('learnPattern'); if (lp) { lp.disabled = on; lp.style.opacity = on ? '0.4' : '1'; }
}
$('weeklyEnabled').onchange = () => { toggleWeeklyBox(); markSettingsDirty(); };

function renderPatternInputs(pattern) {
  const n = Number($('reelsPerDay').value);
  const box = $('patternBox');
  box.innerHTML = '';
  for (let i = 0; i < n; i++) {
    const l = document.createElement('label');
    l.textContent = `Post ${i + 1} time`;
    const inp = document.createElement('input');
    inp.type = 'time';
    inp.value = pattern?.[i] || '12:00';
    inp.className = 'pattern-time';
    inp.onchange = () => { updatePktHint(); markSettingsDirty(); };
    l.appendChild(inp);
    box.appendChild(l);
  }
  if ($('weeklyEnabled') && $('weeklyEnabled').checked) {
    [...document.querySelectorAll('.pattern-time')].forEach(i => { i.disabled = true; });
  }
  updatePktHint();
}
$('reelsPerDay').onchange = () => {
  renderPatternInputs([...document.querySelectorAll('.pattern-time')].map(x => x.value));
  renderWeeklyInputs(collectWeeklyPattern());
  markSettingsDirty();
};
if ($('timezone')) $('timezone').onchange = () => { updatePktHint(); markSettingsDirty(); };
if ($('minGap')) $('minGap').onchange = markSettingsDirty;
if ($('autoSchedule')) $('autoSchedule').onchange = markSettingsDirty;
// The jitter boxes say what they will do whenever they change, because a range that collapsed
// to one fixed offset (or a big tier at 0%) is invisible until someone notices their whole
// schedule lands on the minute.
['jitterMin', 'jitterMax', 'jitterBigMin', 'jitterBigMax', 'jitterBigPct', 'dailyPageCap'].forEach(id => {
  const el = $(id);
  if (el) el.addEventListener('input', () => { renderJitterHint(); markSettingsDirty(); });
});
if ($('aiCaptionMode')) $('aiCaptionMode').onchange = () => { renderAiModeRows(); markSettingsDirty(); };
if ($('aiFrames')) $('aiFrames').onchange = markSettingsDirty;
['aiEnabled', 'aiModel', 'aiVisionModel', 'aiPrompt', 'deleteAfterPost', 'syncFolder'].forEach(id => {
  const el = $(id);
  if (el) el.addEventListener('change', markSettingsDirty);
});

$('learnPattern').onclick = async () => {
  const btn = $('learnPattern');
  btn.disabled = true;
  try {
    const r = await api(`/api/learn-pattern?pageId=${encodeURIComponent(state.currentPageId)}`);
    if (!r.pattern?.length) throw new Error('No posted videos yet on this page');
    renderPatternInputs(r.pattern);
    $('settingsMsg').className = 'chip ok';
    $('settingsMsg').textContent = `Pattern learned (${r.timezone}): ${r.pattern.join(', ')}`;
    showToast(`Pattern learned from ${r.count} post(s) in ${r.timezone}`, 'success');
  } catch (e) {
    $('settingsMsg').className = 'chip err';
    $('settingsMsg').textContent = e.message;
    showToast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
};

$('saveSettings').onclick = async () => {
  const btn = $('saveSettings');
  const warnings = runScheduleAutoCheck();
  if (warnings.length) {
    const proceed = confirm('Auto-check found these issues:\n\n• ' + warnings.join('\n• ') + '\n\nOK = Save anyway\nCancel = Fix them first');
    if (!proceed) return;
  }
  setLoading(btn, true);
  try {
    const r = await api('/api/settings', { method: 'POST', body: JSON.stringify(collectSettings()) });
    settingsDirty = false;
    renderScheduleGuard();
    $('settingsMsg').className = r && r.tokenWarning ? 'chip warn' : 'chip ok';
    const extra = r && r.scheduledDrafts ? ` — ${r.scheduledDrafts} draft${r.scheduledDrafts > 1 ? 's' : ''} scheduled to these times` : '';
    $('settingsMsg').textContent = 'Settings saved ✓' + extra;
    showToast('Settings saved' + extra, 'success');
    if (r && r.tokenWarning) {
      $('settingsMsg').textContent += ` — ${r.tokenWarning}`;
      showToast(r.tokenWarning, 'warning');
    }
    const times = [...document.querySelectorAll('.pattern-time')].map(x => x.value).filter(Boolean);
    const tz = $('timezone') ? $('timezone').value : 'Europe/London';
    const pkt = times.map(t => `${t} (UK/USA) → ${convertToPkt(t, tz)} PKT`).join('\n');
    alert('Settings saved. Please review:\n\n' +
      `Timezone: ${tz}\nReels/day: ${$('reelsPerDay').value}\nTimes:\n${pkt || '(weekly planner)'}\n\n` +
      (warnings.length ? 'Note: ' + warnings.join(' | ') : 'No time glitches found.'));
    refreshPreview();
    refreshQueue();
  } catch (e) {
    // The server refused to enable auto-pilot, so the tickbox must not stay ticked.
    if (e.status === 409) $('autoSchedule').checked = false;
    $('settingsMsg').className = 'chip err';
    $('settingsMsg').textContent = e.message;
    showToast(e.message, 'error');
    if (e.status === 409 && e.body && e.body.unverified) showToast('Could not reach Facebook — check your internet and try again.', 'warning');
  }
  setLoading(btn, false);
};

$('saveAi').onclick = async () => {
  const btn = $('saveAi');
  setLoading(btn, true);
  try {
    const payload = collectSettings();
    await api('/api/settings', { method: 'POST', body: JSON.stringify(payload) });
    settingsDirty = false;
    renderScheduleGuard();
    await loadSettings();
    if ($('aiPrompt')) {
      $('aiPrompt').value = payload.ai_prompt || '';
      $('aiPrompt').disabled = false;
      $('aiPrompt').readOnly = false;
    }
    showToast(payload.ai_prompt ? 'AI settings saved — your custom prompt is stored' : 'AI settings saved', 'success');
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
};

$('loadFolder').onclick = async () => {
  const btn = $('loadFolder');
  const folderPath = $('folderPath').value.trim();
  if (!folderPath) { showToast('Enter a folder path first', 'warning'); return; }
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  setLoading(btn, true);
  $('uploadMsg').className = 'chip warn';
  $('uploadMsg').textContent = 'Scanning folder...';
  try {
    const r = await api('/api/folder/load', { method: 'POST', body: JSON.stringify({ path: folderPath, pageId: state.currentPageId }) });
    const parts = [];
    if (r.queued) parts.push(`${r.queued} queued`);
    if (r.nameCaptions) parts.push(`${r.nameCaptions} captions taken from the file names`);
    if (r.scheduled) parts.push(`${r.scheduled} auto-scheduled`);
    if (r.aiCaptions) parts.push(`${r.aiCaptions} AI captions`);
    if (r.duplicates) parts.push(`${r.duplicates} duplicate`);
    if (r.alreadyPosted) parts.push(`${r.alreadyPosted} already posted`);
    if (r.previouslyDeleted) parts.push(`${r.previouslyDeleted} previously deleted (skipped)`);
    if (r.skipped) parts.push(`${r.skipped} non-mp4`);
    if (r.tooBig) parts.push(`${r.tooBig} too large`);
    if (r.errors) parts.push(`${r.errors} unreadable (see logs)`);
    if (r.waiting) parts.push(`${r.waiting} still in the folder — they join automatically as videos post`);
    $('uploadMsg').textContent = parts.join(' · ') || 'Nothing found.';
    $('uploadMsg').className = r.errors ? 'chip warn' : 'chip ok';
    // Auto-schedule already timed these rows, so only untimed drafts need spreading.
    const next = (r.queued && !r.scheduled) ? '. Next: press Start auto-pilot at the top.' : '';
    showToast(`${r.page}: ${parts.join(' · ') || 'Nothing found'}${next}`, r.queued ? 'success' : 'info');
    refreshQueue(); refreshPreview(); refreshPageCounts();
  } catch (e) {
    $('uploadMsg').className = 'chip err';
    $('uploadMsg').textContent = e.message;
    showToast(e.message, 'error');
  }
  setLoading(btn, false);
};

$('verifyFolder').onclick = async () => {
  const btn = $('verifyFolder');
  const folderPath = $('folderPath').value.trim();
  if (!folderPath) { showToast('Enter a folder path first', 'warning'); return; }
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  setLoading(btn, true);
  try {
    const r = await api('/api/folder/verify', { method: 'POST', body: JSON.stringify({ path: folderPath, pageId: state.currentPageId }) });
    // A file name that carries its own caption counts as ready. metadata.json is one way to
    // supply the words and the title is another; counting only metadata matches would show
    // a fully prepared folder as all-red "no match".
    const captioned = r.videos.filter(v => v.matched || v.willCaption).length;
    const dups = r.videos.filter(v => v.duplicateOnPage).length;
    const posted = r.videos.filter(v => v.alreadyPosted).length;
    const deleted = r.videos.filter(v => v.previouslyDeleted).length;
    const total = r.videos.length;
    const win = r.window || null;
    const summary = `
      <div class="verify-summary">
        <span class="chip ${r.hasMeta ? 'ok' : 'warn'}">${r.hasMeta ? 'metadata.json ✓' : 'No metadata.json'}</span>
        <span class="chip ${captioned === total ? 'ok' : 'warn'}">${captioned}/${total} will get a caption</span>
        ${win ? `<span class="chip ${win.waiting ? 'warn' : 'ok'}">${win.importing} will queue now · ${win.waiting} wait their turn (${win.batch} at a time)</span>` : ''}
        ${dups ? `<span class="chip err">${dups} already on this page</span>` : ''}
        ${posted ? `<span class="chip err">${posted} already posted</span>` : ''}
        ${deleted ? `<span class="chip warn">${deleted} previously deleted</span>` : ''}
        ${r.unmatchedMeta.length ? `<span class="chip err">${r.unmatchedMeta.length} unused keys</span>` : ''}
      </div>`;
    const rows = r.videos.map(v => {
      let status = '<span class="chip warn">No caption yet — the page\'s caption mode will write one</span>';
      if (v.alreadyPosted) status = '<span class="chip err">Already posted</span>';
      else if (v.previouslyDeleted) status = '<span class="chip warn">Previously deleted — will be skipped</span>';
      else if (v.duplicateOnPage) status = `<span class="chip err">Duplicate of ${esc(v.duplicateOnPage)}</span>`;
      else if (v.willWait) status = '<span class="chip warn">Waits in the folder for a free slot</span>';
      else if (v.willCaption) status = '<span class="chip ok">Queues now ✓ — caption ready</span>';
      else if (v.matched) status = '<span class="chip ok">Queues now ✓ — metadata matched</span>';
      return `<tr>
        <td><div class="verify-file">${esc(v.file)}</div></td>
        <td>${status}</td>
        <td class="verify-ctx">${esc(v.context || v.willCaption || '—')}</td>
      </tr>`;
    }).join('');
    const unused = r.unmatchedMeta.length
      ? `<p style="margin-top:12px;font-size:12px;color:var(--red);">⚠️ These metadata keys match no video: ${r.unmatchedMeta.map(esc).join(', ')}</p>` : '';
    $('verifyBody').innerHTML = `${summary}
      <table class="verify-table"><thead><tr><th>Video</th><th>Status</th><th>Context/Caption</th></tr></thead><tbody>${rows}</tbody></table>${unused}
      <p style="margin-top:12px;font-size:12px;color:var(--gray-500);">💡 Keys must match video filenames. Same video can be on different pages, but cannot duplicate within one page.</p>`;
    $('verifyModal').classList.add('open');
    trapFocus($('verifyModal'));
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
};

$('fileInput').onchange = () => uploadFiles($('fileInput').files);
$('dropzone').ondragover = e => { e.preventDefault(); $('dropzone').classList.add('dragover'); };
$('dropzone').ondragleave = () => $('dropzone').classList.remove('dragover');
$('dropzone').ondrop = e => { e.preventDefault(); $('dropzone').classList.remove('dragover'); uploadFiles(e.dataTransfer.files); };

function uploadFiles(fileList) {
  const files = [...fileList];
  const meta = files.find(f => /metadata\.json$/i.test(f.name));
  const vids = files.filter(f => /\.mp4$/i.test(f.name));
  if (!vids.length) { $('uploadMsg').textContent = 'No .mp4 videos found.'; $('uploadMsg').className = 'chip warn'; showToast('No .mp4 videos', 'warning'); return; }
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  $('uploadMsg').textContent = `Uploading ${vids.length} videos...`;
  $('uploadMsg').className = 'chip warn';
  const fd = new FormData();
  fd.append('pageId', state.currentPageId);
  vids.forEach(f => fd.append('files', f, f.name));
  if (meta) fd.append('metadata', meta);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  $('progressWrap').classList.remove('hidden');
  xhr.upload.onprogress = e => { if (e.lengthComputable) $('progressBar').style.width = `${Math.round((e.loaded / e.total) * 100)}%`; };
  xhr.onload = () => {
    $('progressWrap').classList.add('hidden');
    let r = {};
    try { r = JSON.parse(xhr.responseText || '{}'); }
    catch { r = { error: `Upload failed (HTTP ${xhr.status})` }; }
    if (xhr.status !== 200) { $('uploadMsg').className = 'chip err'; $('uploadMsg').textContent = r.error || 'Upload failed'; showToast(r.error || 'Upload failed', 'error'); return; }
    const parts = [];
    if (r.queued) parts.push(`${r.queued} queued`);
    if (r.duplicates) parts.push(`${r.duplicates} duplicate`);
    if (r.skipped) parts.push(`${r.skipped} non-mp4`);
    $('uploadMsg').textContent = parts.join(' · ') || 'Nothing.';
    $('uploadMsg').className = 'chip ok';
    showToast(parts.join(' · ') || 'Done', 'success');
    refreshQueue(); refreshPageCounts();
  };
  xhr.onerror = () => { $('progressWrap').classList.add('hidden'); $('uploadMsg').className = 'chip err'; $('uploadMsg').textContent = 'Upload failed'; showToast('Upload failed', 'error'); };
  xhr.send(fd);
}

// ---------- Queue tabs ----------

let currentTab = 'all';
let allRows = [];
let lastQueueSig = '';
let queueFilterStatus = '';
let queueSearch = '';
let queueSortOrder = 'desc';
let visibleCount = 10;
let lastFetchedPageId = '';

document.querySelectorAll('#queueTabs .tab').forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll('#queueTabs .tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    currentTab = tab.dataset.tab;
    visibleCount = 10;
    renderQueueList();
  };
});

function filteredRows() {
  let rows = allRows;
  if (queueFilterStatus) rows = rows.filter(r => r.status === queueFilterStatus);
  if (queueSearch) {
    const s = queueSearch.toLowerCase();
    rows = rows.filter(r => (r.file_name || '').toLowerCase().includes(s) || (r.caption || '').toLowerCase().includes(s));
  }
  if (currentTab === 'queued') rows = rows.filter(r => r.status === 'queued' || r.status === 'processing');
  else if (currentTab === 'failed') rows = rows.filter(r => r.status === 'failed');
  else if (currentTab === 'posted') rows = rows.filter(r => r.status === 'posted');
  const dir = queueSortOrder === 'asc' ? 1 : -1;
  rows = [...rows].sort((a, b) => dir * (new Date(a.created_at).getTime() - new Date(b.created_at).getTime()));
  return rows;
}

// fb_post_id is often the upload video id, and facebook.com/reel/{that} 404s.
// Prefer the stored graph permalink; fall back to the page-scoped URL.
function viewPostLink(r) {
  const u = /^https?:\/\//.test(r.fb_permalink || '') ? r.fb_permalink
    : (r.fb_post_id && r.page_id ? `https://www.facebook.com/${encodeURIComponent(r.page_id)}/posts/${encodeURIComponent(r.fb_post_id)}` : '');
  if (!u) return '';
  return `<a class="chip ok" href="${esc(u)}" target="_blank" rel="noopener">View ↗</a>`;
}

function rowHtml(r) {
  const st = { queued: ['Queued', ''], posted: ['Posted ✓', 'ok'], failed: ['Failed', 'err'], duplicate: ['Duplicate', 'warn'], processing: ['Posting...', 'info'] }[r.status] || [r.status, ''];
  const isDraft = r.status === 'queued' && !r.scheduled_for;
  if (isDraft) { st[0] = 'Draft — not scheduled'; st[1] = 'warn'; }
  if (r.status === 'processing' && r.file_size > 0 && r.upload_offset > 0) {
    st[0] = `Uploading ${Math.min(99, Math.round((r.upload_offset / r.file_size) * 100))}%...`;
  }
  const when = new Date(r.scheduled_for);
  const local = when.getTime() ? new Date(when.getTime() - when.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  const canDelete = r.status === 'queued' || r.status === 'failed' || r.status === 'duplicate';
  const postedLink = r.status === 'posted' ? viewPostLink(r) : '';
  const resumePct = r.status === 'failed' && r.upload_video_id && r.upload_offset > 0 && r.file_size > 0 ? Math.round((r.upload_offset / r.file_size) * 100) : 0;
  const retryLabel = resumePct ? `Retry (${resumePct}%)` : 'Retry';
  const aiBtn = (r.status === 'queued' || r.status === 'failed') ? `<button data-act="ai" class="ghost" title="Ask the AI model to write this. It spends your daily credits.">🤖 AI</button>` : '';
  // The same job with no bill: the caption is written on this machine from what ffmpeg measured in
  // the file and the page's own words. Beside the AI button rather than instead of it, because the
  // owner asked for free by default AND the option to spend on the clip that deserves it.
  const freeBtn = (r.status === 'queued' || r.status === 'failed')
    ? `<button data-act="freecap" class="ghost" title="Write the caption on this PC. No AI, no credits, nothing measured that it will not say.">✍ Free</button>`
    : '';
  // The free alternative to the AI button, and deliberately beside it rather than instead of
  // it. The app already decodes these frames locally to ask the model about them, so showing
  // the same pictures costs nothing - no key, no token, no ceiling. What it cannot do is write
  // the sentence; that is the owner's, and it saves through the box above as their own words.
  const framesBtn = (r.status === 'queued' || r.status === 'failed')
    ? `<button data-act="frames" class="ghost" title="Look at the frames and write it yourself. No AI, no cost.">👀 Frames</button>`
    : '';
  // Who wrote the text on show. This used to be `caption && meta_context`, which put "AI" on a line
  // the owner typed because a note happened to be attached to it, and hid the badge from a real
  // vision caption on a row with no note. The row already carries the answer.
  const aiBadge = CAPTION_SOURCE_BADGES[r.caption_source]
    ? `<span class="ai-badge">${CAPTION_SOURCE_BADGES[r.caption_source]}</span>` : '';
  return `<div class="qrow" data-id="${r.id}" data-source="${esc(r.caption_source || '')}">
    <div class="top">
      <input type="checkbox" class="row-check" ${!canDelete ? 'disabled' : ''}>
      <video class="thumb" src="/uploads/${r.id}#t=0.1" muted preload="metadata" data-preview="/uploads/${r.id}" data-name="${esc(r.file_name)}"></video>
      <span class="name">${esc(r.file_name)}</span>
      ${aiBadge}
      <span class="chip ${st[1]}">${st[0]}</span>
    </div>
    <textarea data-field="caption" placeholder="Caption (optional)">${esc(r.caption)}</textarea>
    <div class="frame-strip" data-frames hidden></div>
    ${captionWarnHtml(r)}
    <div class="bottom">
      <input type="datetime-local" data-field="scheduled_for" value="${local}">
      <button data-act="now" class="primary" ${r.status !== 'queued' ? 'disabled' : ''}>Post Now</button>
      <button data-act="retry" class="secondary" ${r.status !== 'failed' ? 'disabled' : ''}>${retryLabel}</button>
      ${aiBtn}
      ${freeBtn}
      ${framesBtn}
      <button data-act="del" class="danger" ${!canDelete ? 'disabled' : ''}>Delete</button>
      ${postedLink}
      ${r.error ? `<span class="chip err">${esc(r.error)}</span>` : ''}
    </div></div>`;
}

// Whose text is being displayed. `caption_source` is the only thing that can say it: 'owner' is a
// line somebody typed who watched the clip, 'vision' is text the grounding gate accepted off the
// decoded frames, and anything else - a caption this app wrote before the columns existed, or one
// imported from a sidecar file - is a caption nobody has vouched for, so nothing is claimed.
// The badge a row wears, keyed by the column that says who wrote the caption. No badge for `owner`:
// their own words do not need a label, and giving them one implies something was generated.
const CAPTION_SOURCE_BADGES = {
  vision: 'AI',
  custom: 'prompt',
  local: 'PC',
  owner: '',
};

function captionOwnerLine(source) {
  if (source === 'owner') return 'The caption shown is your own line, and it posts exactly as you wrote it.';
  if (source === 'vision') return 'The caption shown is one the app checked against the clip in an earlier pass.';
  // The free mode's two kinds are different claims, so they are said differently: one restates
  // numbers read off this file, the other is the page's own words because there was no file here.
  if (source === 'local') return 'The caption shown was written on this PC from what the app measured in the file. No AI was asked, so nothing was spent.';
  return 'The caption shown is the line this row already carried.';
}

// The caption note on a row. Read with the precedence the pipeline writes to the same columns:
// `caption` + `caption_source` describe the TEXT THAT IS DISPLAYED, and `caption_reason` describes
// THE LAST ATTEMPT - so a row carrying both is not a contradiction, it is two facts about two
// different things, and it gets two sentences rather than one of them losing.
//
// This block informs and gates nothing. A refused caption never stops a reel: the row keeps its
// time, its Post Now button and its place in the queue, and the only thing an owner can do from
// here is write the line themselves.
function captionWarnHtml(r) {
  if (!r.caption_reason) return '';
  // `seen` is what the model said it saw: foreign text, capped for the same reason the server
  // caps `detail`, and escaped on the way in like every other untrusted string.
  const seen = String(r.seen || '').slice(0, 2000);
  const saw = seen
    ? `<details class="saw"><summary>What the app saw</summary><p>${esc(seen)}</p></details>`
    : '';
  // Which doors this row actually renders, decided before a single word is written. `ask` is the
  // 🤖 AI button and `box` is the one-line input, and rowHtml gives both only to a queued or
  // failed row - the input not even to a row that already carries a caption. The sentence is then
  // written against them, so this note can never tell the owner to type into a box that this same
  // function decided not to draw.
  const editable = r.status === 'queued' || r.status === 'failed';
  const doors = { ask: editable, settings: true, box: editable && !r.caption };
  if (r.caption) {
    // The caption is not missing, so there is nothing to fix and no lecture to give: say what the
    // failed attempt was, and leave the box alone - which is also why no sentence here may
    // advertise one.
    return `<div class="caption-warn stale">
      <p class="why">${captionOwnerLine(r.caption_source)} The last attempt did not produce a caption: ${captionSentence(r.caption_reason, doors)}.</p>${saw}
    </div>`;
  }
  return `<div class="caption-warn">
    <p class="why">${captionSentence(r.caption_reason, doors)}.</p>${saw}${editable ? `
    <div class="caption-fix">
      <input type="text" maxlength="300" data-field="owner-caption" placeholder="What is this clip about? One line." aria-label="Caption for this clip">
      <button type="button" class="ghost" data-act="capfix">Save caption</button>
      ${!r.seen_is_measurement && seen && seen.length >= 24 ? `<button type="button" class="ghost" data-act="capsaw" title="Use the description the model wrote for the frames, exactly as it wrote it">Use what it saw</button>` : ''}
    </div>` : ''}
  </div>`;
}

function renderQueueList() {
  const rows = filteredRows();
  const list = $('queueList');
  const msgs = { all: 'No videos yet on this page.', queued: 'No queued videos.', failed: 'No failed videos. 🎉', posted: 'Nothing posted yet.' };
  if (!rows.length) { list.innerHTML = `<div class="empty-state"><div class="empty-icon">🎬</div><p>${msgs[currentTab]}</p></div>`; return; }
  const shown = rows.slice(0, visibleCount);
  const remaining = rows.length - shown.length;
  let html = shown.map(rowHtml).join('');
  if (remaining > 0) {
    html += `<div style="text-align:center;padding:12px;">
      <button id="showMoreBtn" class="secondary" style="min-width:220px;padding:10px 16px;">Show more (${remaining} more)</button>
    </div>`;
  }
  list.innerHTML = html;
  bindQueueEvents();
  const showMoreBtn = $('showMoreBtn');
  if (showMoreBtn) showMoreBtn.onclick = () => { visibleCount += 15; renderQueueList(); };
}

function bindQueueEvents() {
  const selectAll = $('selectAll');
  const deleteSelected = $('deleteSelected');
  const retrySelected = $('retrySelected');
  const cancelSelected = $('cancelSelected');
  const rescheduleSelected = $('rescheduleSelected');
  const checkboxes = document.querySelectorAll('.row-check:not(:disabled)');
  function updateDeleteBtn() {
    const checked = document.querySelectorAll('.row-check:checked').length;
    deleteSelected.disabled = checked === 0;
    if (retrySelected) retrySelected.disabled = checked === 0;
    if (cancelSelected) cancelSelected.disabled = checked === 0;
    if (rescheduleSelected) rescheduleSelected.disabled = checked === 0;
    selectAll.checked = checked === checkboxes.length && checkboxes.length > 0;
    selectAll.indeterminate = checked > 0 && checked < checkboxes.length;
  }
  selectAll.onchange = () => { checkboxes.forEach(cb => { cb.checked = selectAll.checked; }); updateDeleteBtn(); };
  checkboxes.forEach(cb => { cb.onchange = updateDeleteBtn; });
  deleteSelected.onclick = async () => {
    const ids = [...document.querySelectorAll('.row-check:checked')].map(cb => cb.closest('.qrow').dataset.id);
    if (!ids.length) return;
    if (!confirm(`Delete ${ids.length} selected video(s) from this page?\n\nThey will be removed from the queue and will not be re-imported from the sync folder. The original files on your computer are NOT deleted.`)) return;
    let ok = 0, fail = 0;
    for (const id of ids) {
      try { await api(`/api/queue/${id}?pageId=${encodeURIComponent(state.currentPageId)}`, { method: 'DELETE' }); ok++; }
      catch { fail++; }
    }
    showToast(fail ? `${ok} deleted, ${fail} failed` : `${ok} item(s) deleted`, fail ? 'warning' : 'info');
    refreshQueue(); refreshPageCounts();
  };
  if (retrySelected) {
    retrySelected.onclick = async () => {
      const ids = [...document.querySelectorAll('.row-check:checked')].map(cb => cb.closest('.qrow').dataset.id);
      if (!ids.length) return;
      if (!confirm(`Retry ${ids.length} selected video(s)? Failed and queued videos will be retried.`)) return;
      try {
        const r = await api('/api/queue/bulk-action', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, action: 'retry', ids }) });
        showToast(`Retrying ${r.retried} video(s)`, 'success');
        refreshQueue(); refreshPageCounts();
      } catch (e) { showToast(e.message, 'error'); }
    };
  }
  if (cancelSelected) {
    cancelSelected.onclick = async () => {
      const ids = [...document.querySelectorAll('.row-check:checked')].map(cb => cb.closest('.qrow').dataset.id);
      if (!ids.length) return;
      if (!confirm(`Cancel/delete ${ids.length} selected video(s)?`)) return;
      try {
        const r = await api('/api/queue/bulk-action', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, action: 'cancel', ids }) });
        showToast(`Deleted ${r.deleted} video(s)`, 'success');
        refreshQueue(); refreshPageCounts();
      } catch (e) { showToast(e.message, 'error'); }
    };
  }
  if (rescheduleSelected) {
    rescheduleSelected.onclick = async () => {
      const ids = [...document.querySelectorAll('.row-check:checked')].map(cb => cb.closest('.qrow').dataset.id);
      if (!ids.length) return;
      const whenStr = prompt('Reschedule to (date-time, e.g. 2025-01-01T12:00):');
      if (!whenStr) return;
      try {
        const r = await api('/api/queue/bulk-action', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, action: 'reschedule', ids, when: whenStr }) });
        showToast(`Rescheduled ${r.rescheduled} video(s)`, 'success');
        refreshQueue(); refreshPreview();
      } catch (e) { showToast(e.message, 'error'); }
    };
  }
  document.querySelectorAll('.qrow .thumb').forEach(thumb => {
    thumb.onclick = () => openVideoModal(thumb.dataset.preview, thumb.dataset.name);
  });
  document.querySelectorAll('.qrow').forEach(row => {
    const id = row.dataset.id;
    // A manual post, and the one refusal that is a CHOICE rather than a wait. The server answers
    // 409 with `pageDailyCap` and the two numbers, so the owner is asked - in the page's own
    // numbers - whether they mean to publish past the count they set. Everything else (the
    // per-page wait, the cross-page gap, the account ceilings) comes back as a toast, because
    // there is nothing to confirm about a rule that only says "not yet".
    const postByHand = async (act, path, said) => {
      const btn = row.querySelector(`[data-act=${act}]`);
      if (btn) btn.disabled = true;
      const send = async (force) => {
        await api(`/api/queue/${id}/${path}`, { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, force }) });
      };
      try {
        await send(false);
        showToast(said, 'success');
      } catch (e) {
        if (e.status === 409 && e.body && e.body.pageDailyCap) {
          const ok = confirm(`${e.message}\n\nPost it anyway?\n\nThis is the page's own daily count, which you set - not a Facebook limit. Posting past it is allowed, but it is the kind of thing that makes a page look automated.`);
          if (ok) {
            try { await send(true); showToast('Posted past your daily count.', 'success'); }
            catch (e2) { showToast(e2.message, 'error'); }
          }
        } else showToast(e.message, 'error');
      }
      refreshQueue(); refreshLimits(); refreshPageCounts(); refreshPreview();
      if (btn) btn.disabled = false;
    };
    row.querySelector('[data-act=now]').onclick = () => postByHand('now', 'now', 'Posting started');
    row.querySelector('[data-act=retry]').onclick = () => postByHand('retry', 'retry', 'Retry started');
    // One handler behind two buttons, because the only difference between them is what they are
    // allowed to spend. `engine` rides to the route, which decides the mode from it rather than
    // from the page's setting - a press is a request, not a reflection of a dropdown.
    const askCaption = (engine) => async () => {
      const btn = row.querySelector(engine === 'free' ? '[data-act=freecap]' : '[data-act=ai]');
      const label = engine === 'free' ? '✍ Free' : '🤖 AI';
      if (!btn) return;
      // The box may hold a line the owner typed while watching the clip. Both writers replace it,
      // and a press is a request to do that — but "your own words are never overwritten" is the one
      // promise this queue has made since the caption feature began, so the replace is said out
      // loud before it happens rather than discovered afterwards.
      const ta0 = row.querySelector('[data-field=caption]');
      if (ta0 && ta0.value.trim() && row.dataset.source === 'owner'
        && !confirm(`Replace the caption you typed for this clip?\n\nYours: "${ta0.value.trim().slice(0, 120)}"\n\nCancel keeps your line.`)) return;
      btn.disabled = true; btn.textContent = '⏳...';
      try {
        const wrote = await api(`/api/queue/${id}/ai-caption`, { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, engine }) });
        // A refusal arrives as HTTP 200 with ok:false, and that is correct: the reel still posts.
        // It also means this branch is the last place that can be honest about the difference -
        // reporting a refusal under a success tick was a lie, and the only other thing it did was
        // blank the caption box with an empty string, deleting whatever the owner had typed there.
        // On a refusal the box keeps its text and the toast says why.
        if (!wrote.ok) {
          showToast(captionRefusalMessage(wrote), 'warning');
        } else if (!wrote.saved) {
          // `ok` answers "did the gate accept this caption"; `saved` answers "does the row carry
          // it". A reel that posted, or left the queue, or a statement the database could not run
          // gives ok:true with saved:false - and a tick next to "generated" at that moment is a
          // caption the owner will look for on a row that never got one. Nothing is written into
          // the box either: the text is not on the clip, so putting it here would say it was.
          showToast('That caption was not saved on this reel - it left the queue, or the app could not write it. The clip still posts as scheduled.', 'warning');
        } else {
          const ta = row.querySelector('[data-field=caption]'); if (ta) ta.value = wrote.caption;
          showToast(engine === 'free'
            ? 'Written on this PC from what it measured - no credits, nothing spent.'
            : 'AI caption generated', 'success');
        }
      } catch (e) { showToast(e.message, 'error'); }
      btn.disabled = false; btn.textContent = label;
      refreshQueue();
    };
    const aiBtn = row.querySelector('[data-act=ai]');
    if (aiBtn) aiBtn.onclick = askCaption('ai');
    const freeBtnEl = row.querySelector('[data-act=freecap]');
    if (freeBtnEl) freeBtnEl.onclick = askCaption('free');
    // The one-line fix for a row whose caption was refused. The owner's words are stored as
    // trusted, because whoever watched the clip outranks whatever a model inferred from three
    // frames of it - and it is the only action this note offers, so it must not eat what was typed.
    const capFix = row.querySelector('[data-act=capfix]');
    if (capFix) capFix.onclick = async () => {
      const input = row.querySelector('[data-field=owner-caption]');
      const text = ((input && input.value) || '').trim();
      if (!text) { showToast('Type one line first.', 'warning'); if (input) input.focus(); return; }
      capFix.disabled = true;
      try {
        await api(`/api/queue/${id}/caption-owner`, { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, text }) });
        showToast('Saved. It posts exactly as you wrote it.', 'success');
        // The row is re-read, so the note goes with the reason it was reporting: the row now has a
        // caption, which is the whole point.
        refreshQueue();
      } catch (e) {
        // On a failure the line stays exactly where it was typed. Clearing it would cost the owner
        // the work they just did for a problem that is the app's, not theirs.
        showToast(e.message, 'error');
        capFix.disabled = false;
      }
    };
    // One press fewer between the owner and a caption. The observation is the model's own
    // sentence about the frames, which is the one thing on this row that cannot be a fiction -
    // so offering it is not "post the AI's guess", it is posting what was actually seen. It goes
    // through the OWNER path, which is honest: a human chose this line, and `caption_source`
    // says so rather than claiming the gate vouched for it.
    const capSaw = row.querySelector('[data-act=capsaw]');
    if (capSaw) capSaw.onclick = async () => {
      const seen = String(((row.querySelector('.saw p') || {}).textContent) || '').trim();
      if (!seen) { showToast('There is no recorded observation on this row.', 'warning'); return; }
      capSaw.disabled = true;
      try {
        await api(`/api/queue/${id}/caption-owner`, { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, text: seen }) });
        showToast('Posted what it saw.', 'success');
        refreshQueue();
      } catch (e) {
        showToast(e.message, 'error');
        capSaw.disabled = false;
      }
    };
    // Look at the clip, then write what is actually in it. The frames come back from the app's
    // own local ffmpeg - no Groq call, no key, no token, nothing that can hit a daily ceiling -
    // and the text goes into the row's existing caption box, which already saves as the owner's
    // words. This is the free path, so it is placed next to the paid one, not hidden away.
    const framesBtnEl = row.querySelector('[data-act=frames]');
    if (framesBtnEl) {
      framesBtnEl.onclick = async () => {
        const strip = row.querySelector('[data-frames]');
        if (!strip) return;
        // Second press closes it. Frames of a clip are cached server-side, so this costs
        // nothing either way, and a strip that stays open forever would just push the queue down.
        if (!strip.hidden) { strip.hidden = true; strip.textContent = ''; return; }
        framesBtnEl.disabled = true;
        strip.hidden = false;
        strip.textContent = 'Reading the video…';
        try {
          const f = await api(`/api/queue/${id}/frames?pageId=${encodeURIComponent(state.currentPageId)}`);
          strip.textContent = '';
          if (!f.ok || !Array.isArray(f.frames) || !f.frames.length) {
            const line = document.createElement('p');
            line.className = 'frame-note';
            // `note` is built from a path on this machine; it goes through esc() like every
            // other untrusted string, because a folder name is still somebody's text.
            line.textContent = `${f.note || 'No picture could be taken from that video.'}`;
            strip.appendChild(line);
            return;
          }
          for (const fr of f.frames) {
            // createElement + .src, never an innerHTML string: a data URL is a URL, and
            // interpolating one into markup is how a `javascript:` value gets run.
            const img = document.createElement('img');
            img.src = fr.dataUrl;
            img.alt = 'A frame from ' + (row.querySelector('.name')?.textContent || 'this video');
            img.loading = 'lazy';
            strip.appendChild(img);
          }
          const hint = document.createElement('p');
          hint.className = 'frame-note';
          hint.textContent = 'Write what you see in the box above. Nothing here costs anything — no AI, no tokens.';
          strip.appendChild(hint);
        } catch (e) {
          strip.textContent = `Could not read the frames: ${e.message}`;
        } finally {
          framesBtnEl.disabled = false;
        }
      };
    }
    row.querySelector('[data-act=del]').onclick = async () => {
      const nameEl = row.querySelector('.name');
      const fname = nameEl ? nameEl.textContent : 'this video';
      if (!confirm(`Delete ${fname}?\n\nIt will be removed from the queue and will not be re-imported from the sync folder. The original file on your computer is NOT deleted.`)) return;
      try { await api(`/api/queue/${id}?pageId=${encodeURIComponent(state.currentPageId)}`, { method: 'DELETE' }); showToast('Deleted', 'info'); }
      catch (e) { showToast(e.message, 'error'); }
      refreshQueue(); refreshPageCounts();
    };
    const when = row.querySelector('[data-field=scheduled_for]');
    when.onchange = async () => {
      const d = new Date(when.value);
      if (!when.value || isNaN(d.getTime())) { showToast('Please pick a valid date and time', 'warning'); return; }
      try {
        await api(`/api/queue/${id}/schedule`, { method: 'PATCH', body: JSON.stringify({ scheduled_for: d.toISOString(), pageId: state.currentPageId }) });
        showToast('Schedule updated', 'success'); refreshQueue();
      } catch (e) { showToast(e.message, 'error'); }
    };
    const cap = row.querySelector('[data-field=caption]');
    cap.onchange = async () => {
      try {
        await api(`/api/queue/${id}/caption`, { method: 'PATCH', body: JSON.stringify({ caption: cap.value, pageId: state.currentPageId }) });
        showToast('Caption saved', 'success');
      } catch (e) { showToast(e.message, 'error'); }
    };
  });
}

async function refreshHealth(pageId) {
  const el = $('preflight');
  if (!el) return;
  if (!pageId) { el.hidden = true; return; }
  try {
    const h = await api(`/api/queue/health?pageId=${encodeURIComponent(pageId)}`);
    if (pageId !== state.currentPageId) return;
    if (!h.total) { el.hidden = true; el.className = 'preflight'; el.textContent = ''; return; }
    const parts = [];
    if (h.blockers?.includes('token')) parts.push('<b>✗ no page token connected</b>');
    if (h.ready) parts.push(`<b>✓ ${h.ready}</b> ready`);
    if (h.noTime) parts.push(`<b>⚠ ${h.noTime}</b> have no time set`);
    if (h.missing) parts.push(`<b>✗ ${h.missing}</b> video files missing`);
    el.className = 'preflight ' + (h.ok ? 'ready' : ((h.missing || h.blockers?.includes('token')) ? 'blocked' : 'warn'));
    el.innerHTML = parts.join(' · ')
      + (h.missing_dirs?.length
        ? `<p class="pf-dirs">missing from: ${h.missing_dirs.map(esc).join(' · ')}</p>`
        : '');
    el.hidden = false;
  } catch {
    el.hidden = true;
  }
}

async function refreshQueue() {
  if (!state.currentPageId) return;
  const reqPageId = state.currentPageId;
  refreshHealth(reqPageId);
  try {
    const params = new URLSearchParams({ pageId: reqPageId });
    if (queueFilterStatus) params.set('status', queueFilterStatus);
    if (queueSearch) params.set('search', queueSearch);
    const { rows } = await api(`/api/queue/search?${params.toString()}`);
    if (reqPageId !== state.currentPageId) return;
    if (lastFetchedPageId !== reqPageId) { visibleCount = 10; lastQueueSig = ''; }
    lastFetchedPageId = reqPageId;
    allRows = rows;
    const pending = rows.filter(r => r.status === 'queued' || r.status === 'processing').length;
    const posted = rows.filter(r => r.status === 'posted').length;
    const failed = rows.filter(r => r.status === 'failed').length;
    $('queueCount').textContent = `${pending} pending · ${posted} posted · ${failed} failed`;
    $('countAll').textContent = rows.length;
    $('countQueued').textContent = pending;
    $('countFailed').textContent = failed;
    $('countPosted').textContent = posted;
    // Before the unchanged-signature early return below: the guide tracks queue
    // counts, and it must refresh even when the list itself does not need repainting.
    renderSetupGuide();
    const sig = rows.map(r => `${r.id}|${r.status}|${r.scheduled_for}|${r.error}|${r.caption}|${r.fb_post_id}`).join('~');
    if (sig === lastQueueSig && $('queueList').childElementCount > 0) return;
    lastQueueSig = sig;
    renderQueueList();
  } catch (e) { $('queueList').innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><p>${esc(e.message)}</p></div>`; }
}

$('scheduleAll').onclick = async () => {
  const btn = $('scheduleAll');
  const queued = allRows.filter(r => r.status === 'queued');
  if (!queued.length) { showToast('No queued videos', 'warning'); return; }
  if (settingsDirty) {
    showToast('Save Step 1 settings first, then schedule', 'warning');
    return;
  }
  if (!confirm(`Schedule ${queued.length} queued video(s) to the Step 1 times above?\n\nNothing will be posted now — only dates/times will be set. If a day's slots fill up, the next videos roll over to the next day at the same time.`)) return;
  setLoading(btn, true);
  try {
    const r = await api('/api/schedule/apply', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    let text = `✓ ${r.scheduled} video${r.scheduled === 1 ? '' : 's'} scheduled (nothing posted)`;
    if (r.overflow > 0) text += ` — ${r.overflow} did not fit`;
    showToast(text, r.overflow > 0 ? 'warning' : 'success');
  } catch (e) {
    showToast(e.message, 'error');
  }
  setLoading(btn, false);
  refreshQueue(); refreshPreview(); refreshPageCounts();
};

$('postAll').onclick = async () => {
  const btn = $('postAll');
  const queued = allRows.filter(r => r.status === 'queued');
  if (!queued.length) { showToast('No queued videos', 'warning'); return; }
  if (!confirm(`Schedule all ${queued.length} queued video(s) across your daily pattern, post the first one now, and let the rest auto-post one-by-one at safe intervals?\n\nThis protects your account from being flagged for spam.`)) return;
  setLoading(btn, true);
  try {
    // 1) Give every queued draft a real scheduled time across the pattern.
    await api('/api/schedule/apply', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    // 2) Post ONLY one now. The scheduler auto-posts the rest with anti-burst spacing.
    const first = queued[0];
    await api(`/api/queue/${first.id}/now`, { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    const rest = queued.length - 1;
    showToast(rest > 0
      ? `Posting first video. Remaining ${rest} scheduled to auto-post safely one at a time.`
      : 'Posting video now.', 'success');
  } catch (e) {
    showToast(e.message, e.message.includes('Anti-burst') || e.message.includes('in progress') ? 'warning' : 'error');
  }
  setLoading(btn, false);
  refreshQueue(); refreshLimits(); refreshPageCounts(); refreshPreview();
};

// The free batch, as a job the owner can watch and stop. Measured on a real clip here: about 5.6
// seconds of local work per row (decode the frames, measure them, read the text off them), so a
// 249-clip queue is ~23 minutes and no button may pretend to be a single click-to-answer action.
// The same button stops it, and the rows fill in underneath while it runs.
let freeBatchWatching = null;
$('freeCaptionAllBtn').onclick = async () => {
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  const btn = $('freeCaptionAllBtn');
  const label = btn.querySelector('.btn-text');
  if (btn.dataset.running === '1') {
    try {
      const s = await api('/api/queue/caption-free-all/stop', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
      showToast(s.stopping ? 'Finishing the clip it is on, then stopping.' : 'That run had already finished.', 'info');
    } catch (e) { showToast(e.message, 'error'); }
    return;
  }
  setLoading(btn, true);
  const startedOn = state.currentPageId;
  try {
    const started = await api('/api/queue/caption-free-all', { method: 'POST', body: JSON.stringify({ pageId: startedOn }) });
    if (!started.total) { showToast('Nothing to write — every queued clip on this page already has a caption.', 'info'); setLoading(btn, false); return; }
    btn.dataset.running = '1';
    if (label) label.textContent = `✍ Writing 0/${started.total} (press to stop)`;
    freeBatchWatching = setInterval(async () => {
      let st = null;
      // Every number shown here belongs to the page the press started, not the page that happens to
      // be open now - clicking to another page mid-run used to make the count describe nothing.
      try { st = await api(`/api/queue/caption-free-all?pageId=${encodeURIComponent(startedOn)}`); } catch { return; }
      if (label) label.textContent = st.running
        ? `✍ Writing ${st.done}/${Math.max(st.total, st.done)} (${st.written} written${st.refused ? `, ${st.refused} no words` : ''} — press to stop)`
        : '✍ Free captions for all (no credits)';
      btn.dataset.running = st.running ? '1' : '';
      if (state.currentPageId === startedOn) refreshQueue();
      if (!st.running) {
        clearInterval(freeBatchWatching); freeBatchWatching = null;
        setLoading(btn, false);
        const tail = st.stopped ? ' — you stopped it, the rest still have no caption' : '';
        const bad = st.refused ? ` · ${st.refused} wrote nothing (no page name or folder)` : '';
        showToast(`✍ ${st.written} captions written on this PC, nothing spent${bad}${tail}.`, st.written ? 'success' : 'warning');
      }
    }, 2000);
  } catch (e) {
    showToast(e.message, 'error');
    setLoading(btn, false);
    if (label) label.textContent = '✍ Free captions for all (no credits)';
    btn.dataset.running = '';
  }
};

$('aiCaptionAll').onclick = async () => {
  const regenerate = confirm('AI Captions:\n\nOK = Regenerate ALL videos (existing captions will be REPLACED using your current custom instructions)\n\nCancel = Only generate for videos that have no caption yet');
  const btn = $('aiCaptionAll');
  setLoading(btn, true);
  try {
    const r = await api('/api/queue/ai-caption-all', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId, regenerate }) });
    showToast(`AI: ${r.generated} generated${r.failed ? `, ${r.failed} failed` : ''} of ${r.total}`, r.failed ? 'warning' : 'success');
    refreshQueue();
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
};

$('refreshQueue').onclick = () => {
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  refreshQueue(); refreshLimits(); refreshPageCounts(); refreshPreview();
  showToast('Refreshed', 'info');
};

$('clearPosted').onclick = async () => {
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  if (!confirm('Delete all already-posted videos from this page? Their identity is remembered so they will never be re-imported.\n\nIf "Delete folder video after successful post" is enabled in Settings, the original files are deleted from disk too. That cannot be undone.')) return;
  const btn = $('clearPosted');
  setLoading(btn, true);
  try {
    const r = await api('/api/queue/clear-posted', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    // sourceRemoved is the part that cannot be undone, so it is never silent.
    const removed = r.sourceRemoved ? ` · ${r.sourceRemoved} file${r.sourceRemoved === 1 ? '' : 's'} deleted from disk` : '';
    showToast(`Cleared ${r.cleared} posted video${r.cleared === 1 ? '' : 's'}${removed}`, 'success');
    refreshQueue(); refreshPageCounts(); refreshPreview();
  } catch (e) { showToast(e.message, 'error'); }
  setLoading(btn, false);
};

$('saveSyncFolder').onclick = async () => {
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  const btn = $('saveSyncFolder');
  setLoading(btn, true);
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify(collectSettings()) });
    $('syncMsg').className = 'chip ok';
    $('syncMsg').textContent = $('syncFolder').value.trim() ? 'Sync folder saved ✓' : 'Sync folder cleared';
    showToast('Sync folder saved', 'success');
  } catch (e) { $('syncMsg').className = 'chip err'; $('syncMsg').textContent = e.message; showToast(e.message, 'error'); }
  setLoading(btn, false);
};

$('syncNow').onclick = async () => {
  if (!state.currentPageId) { showToast('Select a page first', 'warning'); return; }
  const btn = $('syncNow');
  setLoading(btn, true);
  $('syncMsg').className = 'chip warn';
  $('syncMsg').textContent = 'Syncing folder...';
  try {
    const r = await api('/api/folder/sync', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    const parts = [];
    if (r.queued) parts.push(`${r.queued} queued`);
    if (r.scheduled) parts.push(`${r.scheduled} scheduled`);
    if (r.aiCaptions) parts.push(`${r.aiCaptions} AI captions`);
    if (r.duplicates) parts.push(`${r.duplicates} duplicate`);
    if (r.alreadyPosted) parts.push(`${r.alreadyPosted} already posted`);
    if (r.previouslyDeleted) parts.push(`${r.previouslyDeleted} previously deleted (skipped)`);
    if (r.tooBig) parts.push(`${r.tooBig} too large`);
    if (r.errors) parts.push(`${r.errors} unreadable (see logs)`);
    if (r.waiting) parts.push(`${r.waiting} still in the folder — they join automatically as videos post`);
    $('syncMsg').className = r.errors ? 'chip warn' : 'chip ok';
    $('syncMsg').textContent = parts.join(' · ') || 'Nothing new.';
    showToast(parts.join(' · ') || 'Nothing new', r.queued ? 'success' : 'info');
    refreshQueue(); refreshPreview(); refreshPageCounts();
  } catch (e) { $('syncMsg').className = 'chip err'; $('syncMsg').textContent = e.message; showToast(e.message, 'error'); }
  setLoading(btn, false);
};

// The window a displayed time was actually drawn from. "12:02" on a card with no explanation
// reads as a mistake in the plan; "12:00 ±3m" says the same time is exactly what was asked for,
// and it is the sentence that tells an owner why nothing ever lands on the hour.
function jitterWindowLabel(j) {
  if (!j || !(j.max > 0) && !(j.bigMax > 0)) return '';
  const small = j.max > 0 ? (j.min === j.max ? `±${j.max}m` : `±${j.min}–${j.max}m`) : '';
  const big = j.bigPct > 0 && j.bigMax > 0 ? `${j.bigPct}% ±${j.bigMin === j.bigMax ? j.bigMin : `${j.bigMin}–${j.bigMax}`}m` : '';
  return [small, big].filter(Boolean).join(', ');
}

async function refreshPreview() {
  if (!state.currentPageId) return;
  const numDays = Number($('previewDays')?.value) || 7;
  try {
    const v = await api(`/api/schedule/preview?pageId=${encodeURIComponent(state.currentPageId)}&days=${numDays}`);
    const days = v.days || [];
    $('previewGrid').innerHTML = days.map((d, i) => {
      const posts = d.posts.length
        ? d.posts.map(p => `<div class="kanban-card" draggable="true" data-id="${p.id}" data-preview="/uploads/${p.id}" data-name="${esc(p.name)}">
            <video class="k-thumb" src="/uploads/${p.id}#t=0.1" muted preload="metadata"></video>
            <div class="k-info"><span class="k-time">🕐 ${esc(p.time)}</span><span class="k-name">${esc(p.name)}</span></div>
          </div>`).join('')
        : '<div class="kanban-empty">No posts</div>';
      const slotHint = d.slots && d.slots.length ? d.slots.join(' · ') : 'off';
      return `<div class="day-col ${i === 0 ? 'today' : ''}" data-date="${esc(d.date)}" data-slots="${esc((d.slots || []).join(','))}">
        <div class="day-head"><div><div class="day-label">${esc(d.label)}</div><div class="day-date">${esc(slotHint)}</div></div><span class="day-badge">${d.posts.length}</span></div>
        <div class="day-body">${posts}</div>
      </div>`;
    }).join('');
    renderScheduleSummary(v);
    wirePreviewInteractions();
  } catch {}
}

// The one line that answers "is this page going to post today, and how many times". It is built
// from the same cap and the same calendar day the post path enforces, so a page cannot be told
// it has 2 slots left and then refused for having 3.
function renderScheduleSummary(v) {
  const el = $('scheduleSummary');
  if (!el) return;
  const t = v.today || { posted: 0, cap: v.reels_per_day, remaining: 0 };
  const days = v.days || [];
  const next = days.flatMap(d => d.posts).find(p => p.status === 'queued' || p.status === 'processing');
  const parts = [];
  parts.push(t.remaining > 0
    ? `<b>${t.posted}/${t.cap}</b> posted today · ${t.remaining} left`
    : `<b>${t.posted}/${t.cap}</b> today — this page is done for today`);
  if (next) parts.push(`next: ${esc(next.time)}${days[0] && days[0].posts.some(p => p.id === next.id) ? ' today' : ' tomorrow'}`);
  else parts.push('nothing queued');
  const j = jitterWindowLabel(v.jitter);
  if (j) parts.push(`times move ${esc(j)}`);
  if (v.page_gap_minutes > 0) parts.push(`${v.page_gap_minutes} min between pages`);
  el.innerHTML = parts.join(' &nbsp;·&nbsp; ');
  el.className = 'chip ' + (t.remaining > 0 ? 'ok' : 'warn');
  el.style.display = '';
}

let dragId = null;
function wirePreviewInteractions() {
  document.querySelectorAll('.kanban-card').forEach(card => {
    card.onclick = (e) => { if (!card.classList.contains('dragging')) openVideoModal(card.dataset.preview, card.dataset.name); };
    card.ondragstart = () => { dragId = card.dataset.id; card.classList.add('dragging'); };
    card.ondragend = () => { card.classList.remove('dragging'); dragId = null; };
  });
  document.querySelectorAll('.day-col').forEach(col => {
    col.ondragover = (e) => { e.preventDefault(); col.classList.add('drop-target'); };
    col.ondragleave = () => col.classList.remove('drop-target');
    col.ondrop = async (e) => {
      e.preventDefault();
      col.classList.remove('drop-target');
      if (!dragId) return;
      const date = col.dataset.date;
      const slots = (col.dataset.slots || '').split(',').filter(Boolean);
      const time = slots[0] || '12:00';
      const when = `${date}T${time}`;
      try {
        await api('/api/schedule/reschedule', { method: 'POST', body: JSON.stringify({ id: dragId, when, pageId: state.currentPageId }) });
        showToast(`Moved to ${date} ${time}`, 'success');
        refreshPreview(); refreshQueue();
      } catch (err) { showToast(err.message, 'error'); }
    };
  });
}

$('previewDays').onchange = refreshPreview;

$('bulkSpread').onclick = async () => {
  const btn = $('bulkSpread');
  const startDate = $('campaignStart').value || null;
  const endDate = $('campaignEnd').value || null;
  if (!confirm('Spread ALL queued videos on this page across your schedule' + (endDate ? ' within the campaign window' : '') + '?\n\nThis overwrites their current scheduled times.')) return;
  setLoading(btn, true);
  try {
    const body = { pageId: state.currentPageId };
    if (startDate) body.startDate = new Date(startDate + 'T00:00').toISOString();
    if (endDate) body.endDate = new Date(endDate + 'T23:59').toISOString();
    const r = await api('/api/schedule/apply', { method: 'POST', body: JSON.stringify(body) });
    const msg = $('bulkMsg');
    msg.className = 'chip ok';
    let text = `✓ Scheduled ${r.scheduled} video${r.scheduled === 1 ? '' : 's'}`;
    if (r.overflow > 0) { msg.className = 'chip warn'; text += ` — ${r.overflow} didn't fit in the window (widen the range or add more daily slots)`; }
    msg.textContent = text;
    showToast(text, r.overflow > 0 ? 'warning' : 'success');
    refreshPreview(); refreshQueue();
  } catch (e) {
    $('bulkMsg').className = 'chip err';
    $('bulkMsg').textContent = e.message;
    showToast(e.message, 'error');
  }
  setLoading(btn, false);
};

setInterval(() => { refreshQueue(); refreshPageCounts(); }, 5000);
setInterval(refreshPreview, 15000);
setInterval(refreshLimits, 60000);
setInterval(() => { if (state.currentPageId) refreshQueueStats(); }, 8000);

// ---------- Phase 2: Search/filter UI bindings ----------

function bindQueueFilters() {
  const statusFilter = $('queueFilterStatus');
  const searchInput = $('queueSearch');
  const sortSel = $('queueSort');
  if (statusFilter) {
    statusFilter.value = queueFilterStatus;
    statusFilter.onchange = () => { queueFilterStatus = statusFilter.value; visibleCount = 10; lastQueueSig = ''; renderQueueList(); refreshQueueStats(); };
  }
  if (searchInput) {
    searchInput.value = queueSearch;
    searchInput.oninput = () => { queueSearch = searchInput.value; visibleCount = 10; lastQueueSig = ''; renderQueueList(); };
  }
  if (sortSel) {
    sortSel.value = queueSortOrder;
    sortSel.onchange = () => { queueSortOrder = sortSel.value; lastQueueSig = ''; renderQueueList(); };
  }
}

async function refreshQueueStats() {
  if (!state.currentPageId) return;
  try {
    const stats = await api(`/api/queue/stats?pageId=${encodeURIComponent(state.currentPageId)}`);
    const q = $('queueStats');
    if (!q) return;
    q.innerHTML = `<div class="stat-grid">
      <div class="stat"><div class="stat-label">Queued</div><div class="stat-value">${stats.queued}</div></div>
      <div class="stat"><div class="stat-label">Processing</div><div class="stat-value">${stats.processing}</div></div>
      <div class="stat"><div class="stat-label">Posted</div><div class="stat-value">${stats.posted}</div></div>
      <div class="stat"><div class="stat-label">Failed</div><div class="stat-value">${stats.failed}</div></div>
      <div class="stat"><div class="stat-label">Total</div><div class="stat-value">${stats.total}</div></div>
      <div class="stat"><div class="stat-label">Size</div><div class="stat-value">${formatBytes(stats.totalSize)}</div></div>
    </div>`;
  } catch {}
}

function formatBytes(b) {
  const n = Number(b);
  // log(0) is -Infinity, which used to render as "NaN undefined"; clamping the
  // index keeps sizes above the last unit from doing the same.
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const k = 1024, s = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(k)), s.length - 1);
  return `${parseFloat((n / Math.pow(k, i)).toFixed(1))} ${s[i]}`;
}

// ---------- Phase 2: Reports ----------

async function refreshReports(range = '7d') {
  if (!state.currentPageId) return;
  try {
    const summary = await api(`/api/reports/summary?pageId=${encodeURIComponent(state.currentPageId)}&range=${range}`);
    const analytics = await api(`/api/reports/analytics?pageId=${encodeURIComponent(state.currentPageId)}&days=${summary.days}`);
    const reportSummary = $('reportSummary');
    const reportAnalytics = $('reportAnalytics');
    if (reportSummary) {
      reportSummary.innerHTML = `
        <div class="report-cards">
          <div class="report-card"><div class="report-label">Success Rate</div><div class="report-value">${summary.successRate}%</div></div>
          <div class="report-card"><div class="report-label">Posted</div><div class="report-value">${summary.posted}</div></div>
          <div class="report-card"><div class="report-label">Failed</div><div class="report-value">${summary.failed}</div></div>
          <div class="report-card"><div class="report-label">Total Size</div><div class="report-value">${formatBytes(summary.totalSize)}</div></div>
        </div>
        <div class="report-meta">Last posted: ${summary.lastPostedAt ? new Date(summary.lastPostedAt).toLocaleString() : 'Never'}</div>`;
    }
    if (reportAnalytics) {
      const daysArr = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
      reportAnalytics.innerHTML = `
        <div class="report-cards">
          <div class="report-card"><div class="report-label">Best Hour</div><div class="report-value">${String(analytics.bestHour).padStart(2,'0')}:00</div></div>
          <div class="report-card"><div class="report-label">Best Day</div><div class="report-value">${analytics.bestDowLabel}</div></div>
          <div class="report-card"><div class="report-label">Success</div><div class="report-value">${analytics.successRate}%</div></div>
          <div class="report-card"><div class="report-label">Errors</div><div class="report-value">${analytics.topErrors.length}</div></div>
        </div>
        <div class="chart-row">
          <div><div class="chart-title">By Hour</div><div class="chart-bars">${analytics.byHour.map((v,i)=>`<div class="chart-bar"><div style="height:${v?Math.max(4,(v/Math.max(...analytics.byHour))*100):0}%"></div><span>${String(i).padStart(2,'0')}</span></div>`).join('')}</div></div>
          <div><div class="chart-title">By Day</div><div class="chart-bars">${analytics.byDow.map((v,i)=>`<div class="chart-bar"><div style="height:${v?Math.max(4,(v/Math.max(...analytics.byDow))*100):0}%"></div><span>${daysArr[i].slice(0,3)}</span></div>`).join('')}</div></div>
        </div>
        <div class="errors"><div class="chart-title">Top Errors</div><ul>${analytics.topErrors.slice(0,10).map(e=>`<li>${esc(e.error)} <span class="muted">${new Date(e.time).toLocaleString()}</span></li>`).join('')||'<li class="muted">No errors</li>'}</ul></div>`;
    }
  } catch {}
}

// ---------- Phase 2: Notifications ----------

async function refreshNotificationSettings() {
  try {
    const s = await api('/api/notifications/settings');
    const fields = ['discord_webhook','slack_webhook','telegram_bot_token','telegram_chat_id','email_address'];
    for (const k of fields) {
      const el = $(k);
      if (el) el.value = s[k] || '';
    }
    const checks = ['notify_on_success','notify_on_failure','notify_on_rate_limit','notify_on_summary'];
    for (const k of checks) {
      const el = $(k);
      if (el) el.checked = !!s[k];
    }
  } catch {}
}

async function saveNotificationSettings() {
  const b = {
    discord_webhook: $('discord_webhook')?.value || '',
    slack_webhook: $('slack_webhook')?.value || '',
    telegram_bot_token: $('telegram_bot_token')?.value || '',
    telegram_chat_id: $('telegram_chat_id')?.value || '',
    email_address: $('email_address')?.value || '',
    notify_on_success: !!$('notify_on_success')?.checked,
    notify_on_failure: !!$('notify_on_failure')?.checked,
    notify_on_rate_limit: !!$('notify_on_rate_limit')?.checked,
    notify_on_summary: !!$('notify_on_summary')?.checked,
  };
  try {
    await api('/api/notifications/settings', { method: 'POST', body: JSON.stringify(b) });
    showToast('Notification settings saved', 'success');
  } catch (e) { showToast(e.message, 'error'); }
}

async function sendTestNotification() {
  try {
    await api('/api/notifications/send-test', { method: 'POST', body: JSON.stringify({ pageId: state.currentPageId }) });
    showToast('Test notification sent', 'success');
  } catch (e) { showToast(e.message, 'error'); }
}

// ---------- Phase 2: Initialization ----------

function initPhase2() {
  bindQueueFilters();
  const reportRange = $('reportRange');
  if (reportRange) {
    reportRange.onchange = () => refreshReports(reportRange.value);
  }
  const refreshReportsBtn = $('refreshReports');
  if (refreshReportsBtn) {
    refreshReportsBtn.onclick = () => refreshReports(reportRange?.value || '7d');
  }
  const saveNotifications = $('saveNotifications');
  if (saveNotifications) {
    saveNotifications.onclick = async () => {
      setLoading(saveNotifications, true);
      await saveNotificationSettings();
      setLoading(saveNotifications, false);
    };
  }
  const testNotification = $('testNotification');
  if (testNotification) {
    testNotification.onclick = async () => {
      setLoading(testNotification, true);
      await sendTestNotification();
      setLoading(testNotification, false);
    };
  }
}

async function refreshPhase2() {
  if (!state.currentPageId) return;
  refreshQueueStats();
  refreshReports($('reportRange')?.value || '7d');
  refreshNotificationSettings();
}

// ---------- In-app update detection ----------

let updateDismissed = false;
let lastUpdateInfo = null;

// /api/health answers "which build is running"; /api/version answers "is there a
// newer one, and can this machine install it itself". The banner needs both, and
// used to read the update fields out of health - which never returns them, so the
// banner sat hidden no matter what was staged.
async function checkForUpdates() {
  try {
    const v = await api('/api/health');
    const versionEl = $('appVersion');
    if (versionEl) versionEl.textContent = `v${v.version}${v.env === 'development' ? ' (dev)' : ''}`;
  } catch {}
  let info = null;
  try { info = await api('/api/version'); } catch { return; }
  const banner = $('updateBanner');
  if (!banner) return;
  lastUpdateInfo = info;
  if (info.updateAvailable && !updateDismissed) {
    const notes = info.notes ? ` — ${esc(String(info.notes).slice(0, 160))}` : '';
    $('updateBannerText').innerHTML =
      `Update available: <b>v${esc(info.latest)}</b> (you are on v${esc(info.current)})${notes}`;
    const btn = $('updateBannerBtn');
    // Only a package already on this disk can be applied; a feed version is a link
    // the owner chooses to follow, exactly as before.
    if (btn) btn.textContent = info.applyAvailable ? `Update to v${esc(info.latest)}` : 'How to update';
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

const UPDATE_PHASES = {
  backup: 'backing up the database',
  extract: 'unpacking the package',
  stop: 'stopping FB Poster',
  swap: 'installing the new files',
  migrate: 'updating the database schema',
  verify: 'starting the new version',
  applied: 'installed, restarting now',
  stopped: 'stopped, restarting now',
  done: 'done',
  failed: 'failed — rolling back',
};

let applyingUpdate = false;

// The update is run by the launcher, not by this process: it is the app's own
// supervisor that stops node, swaps the code and brings it back, so nothing has to
// kill the process that is answering these requests.
async function applyUpdate(btn) {
  if (applyingUpdate) return;
  const note = $('updateApplyNote');
  const show = (t) => { if (note) { note.hidden = false; note.textContent = t; } };
  const info = lastUpdateInfo || {};
  applyingUpdate = true;
  setLoading(btn, true);
  show('Queuing the update…');
  try {
    await api('/api/update/apply', { method: 'POST' });
  } catch (e) {
    show(`Could not start the update: ${e.message}`);
    setLoading(btn, false);
    applyingUpdate = false;
    return;
  }
  // Every request from here fails for a few seconds on purpose — the process being
  // asked is the process being replaced. Treat unreachable as progress until the
  // budget runs out, and call success only when health reports a different version.
  const from = info.current || '';
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 2000));
    try {
      const st = await api('/api/update/status');
      const ph = st && st.status && st.status.phase;
      if (ph) show(`Updating — ${UPDATE_PHASES[ph] || ph}`);
      if (ph === 'failed') { show(`Update failed: ${(st.status.error || 'see launcher.log').slice(0, 200)}`); break; }
    } catch { show('Restarting FB Poster…'); }
    try {
      const h = await api('/api/health');
      if (h.version && h.version !== from) {
        show(`Updated to v${h.version}. Reloading…`);
        showToast(`Updated to v${h.version}`, 'success');
        updateDismissed = false;
        setTimeout(() => location.reload(), 1500);
        break;
      }
    } catch { /* still mid-swap */ }
  }
  setLoading(btn, false);
  applyingUpdate = false;
}

// The feed's own failure text is an engineer's sentence - "GitHub said HTTP 404" is literally
// what the release lookup returns when the repository has no releases yet, which is the normal
// state of a private or freshly-created repo. It reads as "the app is broken". What the owner
// needs to know is which of the three things actually happened: no list there, no internet, or
// the internet answered slowly. Anything unrecognised is passed through rather than guessed at,
// because a wrong reassurance is worse than a confusing one.
function updateFeedSentence(err) {
  const e = String(err || '');
  if (!e) return '';
  if (/HTTP\s*404/i.test(e)) return 'this app has no public release list yet';
  if (/HTTP\s*40[13]/i.test(e)) return 'the release list is not readable by this machine';
  if (/HTTP\s*(429|5\d\d)/i.test(e)) return 'the release list is busy or unavailable right now';
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED/i.test(e)) return 'this machine could not reach the internet';
  if (/ETIMEDOUT|timeout|timed out|abort/i.test(e)) return 'the release list took too long to answer';
  return e;
}

function renderUpdateStatus(v) {
  const status = $('updateStatus');
  const link = $('updateLink') || $('updateDownload');
  if (!status) return;
  const when = v.checkedAt ? new Date(v.checkedAt).toLocaleString() : 'never';
  const why = updateFeedSentence(v.error);
  // A package sitting in the local update folder is installable whether or not the feed is
  // reachable, and on this install the feed is usually NOT reachable - so the sentence has to
  // say what still works, not only what did not.
  const local = v.applyAvailable ? ' An update package on this PC is still ready to install.' : '';
  if (v.pending) {
    status.textContent = `Checking for a newer version now… Newest known to this build: v${v.latest}. You are on v${v.current}.`;
  } else if (v.source === 'none' && v.error) {
    status.textContent = `Checked ${when} — the online update feed could not be read (${why}). Your app still works, and this only means we cannot tell whether a newer version exists.${local}`;
  } else if (v.source === 'bundled') {
    status.textContent = `Newest version known to this build: v${v.latest}. Checked live ${when}${why ? ` — online feed unavailable (${why})` : ''}.${local}`;
  } else {
    status.textContent = `Live check ${when} (${v.source === 'feed' ? 'release feed' : 'GitHub Releases'}): newest is v${v.latest}, you are on v${v.current}.`;
  }
  if (link) {
    if (v.updateAvailable && v.url) {
      link.href = v.url;
      link.textContent = `⬇ Download v${v.latest}`;
      link.hidden = false;
    } else {
      link.hidden = true;
      link.removeAttribute('href');
    }
  }
  // [Update Now] appears only when a package is already sitting on this machine. A
  // version the feed knows about but this disk does not have is a link, not a button.
  const applyBtn = $('updateApplyBtn');
  if (applyBtn) applyBtn.hidden = !(v.applyAvailable && v.updateAvailable);
  // A download that stopped halfway still opens as a .exe and then fails in a way
  // that looks like the app is broken, so say what the finished file weighs. When the
  // feed carries no integrity at all the line stays hidden rather than guessing.
  const info = $('updateIntegrity');
  if (info) {
    const parts = [];
    if (v.updateAvailable && v.installerSize) {
      parts.push(`The new setup file${v.installerName ? ` (${v.installerName})` : ''} is ${formatBytes(v.installerSize)}. If the file you downloaded is smaller, it did not finish — download it again before opening it.`);
    }
    if (v.updateAvailable && v.installerSha256) {
      parts.push(`Check code: ${v.installerSha256.slice(0, 12)}… (only needed if someone asks you for it)`);
    }
    info.textContent = parts.join(' ');
    info.hidden = parts.length === 0;
  }
}

function bindUpdateUI() {
  const bannerBtn = $('updateBannerBtn');
  const bannerClose = $('updateBannerClose');
  const modal = $('updateModal');
  const modalClose = $('updateModalClose');
  if (bannerBtn && modal) {
    bannerBtn.onclick = async () => {
      // When a package is staged locally the banner button is the update itself;
      // otherwise it is the "How to update" dialog it always was.
      if (lastUpdateInfo && lastUpdateInfo.applyAvailable) return applyUpdate(bannerBtn);
      try {
        const v = await api('/api/version');
        const notes = $('updateModalNotes');
        if (notes) notes.textContent = v.notes ? `What's new in v${v.latest}: ${v.notes}` : '';
        renderUpdateStatus(v);
      } catch {}
      modal.classList.add('open');
    };
  }
  const applyBtn = $('updateApplyBtn');
  if (applyBtn) applyBtn.onclick = () => applyUpdate(applyBtn);
  // The badge is the entry point that is never missing. The banner above only appears once a
  // newer build is *known*, which on a machine whose release feed is unreachable is never - so
  // without this the honest answer to "where is the update option" was "there isn't one".
  const openBtn = $('updateOpenBtn');
  if (openBtn && modal) {
    openBtn.onclick = async () => {
      let v = null;
      try { v = await api('/api/version'); } catch { /* the modal says "unknown" rather than nothing */ }
      if (v) {
        renderUpdateStatus(v);
        const notes = $('updateModalNotes');
        if (notes) notes.textContent = v.updateAvailable ? `What's new in v${v.latest}: ${v.notes || ''}` : '';
      }
      modal.classList.add('open');
      trapFocus(modal);
    };
  }
  const checkNow = $('updateCheckNow');
  if (checkNow) {
    checkNow.onclick = async () => {
      setLoading(checkNow, true);
      try {
        // Ask the server to re-hit the feed, then wait for it: the first response
        // still shows the previous answer, so poll briefly rather than lie.
        await api('/api/version?refresh=1');
        let v = null;
        for (let i = 0; i < 8; i++) {
          await new Promise(r => setTimeout(r, 700));
          v = await api('/api/version');
          if (!v.checking) break;
        }
        if (v) {
          renderUpdateStatus(v);
          const notes = $('updateModalNotes');
          if (notes && v.notes) notes.textContent = `What's new in v${v.latest}: ${v.notes}`;
          showToast(v.updateAvailable ? `Update available: v${v.latest}` : `You are on the newest version (v${v.current})`, v.updateAvailable ? 'success' : 'info');
        }
      } catch (e) { showToast(e.message, 'error'); }
      setLoading(checkNow, false);
    };
  }
  if (bannerClose) {
    bannerClose.onclick = () => { updateDismissed = true; $('updateBanner').classList.add('hidden'); };
  }
  // The deliberate way to stop the app. One press, one question, and the question states what
  // stopping costs in videos rather than asking "are you sure" - an owner with 272 clips
  // queued cannot infer from the word "Quit" that nothing will post until they reopen it.
  const quitBtn = $('quitAppBtn');
  if (quitBtn) {
    quitBtn.onclick = async () => {
      let q = null;
      try { q = await api('/api/app/quit-ask'); }
      catch (e) { showToast(`Could not check what is still queued: ${e.message}`, 'error'); return; }
      const caveat = q.supervisor === false
        ? '\n\nNo launcher is running on this copy, so this stops the app itself only.'
        : '';
      const data = '\n\nYour connected pages, queue and settings are not changed.';
      if (!confirm(`Quit FB Poster?\n\n${q.sentence || ''}${caveat}${data}`)) return;
      quitBtn.disabled = true;
      try {
        await api('/api/app/quit', { method: 'POST', body: JSON.stringify({ reason: 'user-quit' }) });
      } catch (e) {
        // The server answers and then leaves, so a failed request here is the race, not a
        // refusal. Say what actually happened instead of claiming it is still running.
        showToast(`Quit did not complete: ${e.message}`, 'error');
        quitBtn.disabled = false;
        return;
      }
      // Node is stopping, so this window is now a picture of an app that has gone. Saying so
      // beats leaving a UI whose every button will start throwing.
      document.body.innerHTML = `<div style="font-family:system-ui;padding:48px;max-width:560px;margin:0 auto;line-height:1.7">
        <h2 style="margin:0 0 12px;">FB Poster has stopped</h2>
        <p style="margin:0 0 18px;color:#475569;">${esc((q.sentence || '').replace(/\n/g, ' '))}</p>
        <p style="margin:0;">Open <b>FB Poster</b> from the Desktop or Start Menu to start posting again.</p>
      </div>`;
    };
  }
  if (modalClose && modal) {
    modalClose.onclick = () => modal.classList.remove('open');
  }
  if (modal) {
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('open'); });
  }
}

// Initialize on load
// Injected once, outside any re-render, so expanding it survives boot().
if ($('tokenHelp')) $('tokenHelp').innerHTML = renderTokenHelp();
initPhase2();
bindUpdateUI();
checkForUpdates();
setInterval(checkForUpdates, 300000);
if (state.currentPageId) refreshPhase2();
