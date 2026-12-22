/* Session Archive — vanilla JS SPA */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// grease-pencil colour codes per category
const CAT_COLORS = {
  'debugging': '#C4553D',
  'incident-rca': '#B03A2E',
  'infra-ops': '#4A7DB5',
  'feature-dev': '#4E9490',
  'code-review': '#6B7B8C',
  'data-analysis': '#D9A73B',
  'docs-writing': '#5E8C5A',
  'tooling-config': '#9C7A54',
  'experiments': '#8A6FA8',
  'personal': '#C27690',
  'other': '#8D8D85',
  'uncategorised': '#5A6058',
};
const catColor = (c) => CAT_COLORS[c] || CAT_COLORS.uncategorised;

const state = {
  home: '',
  sessions: [],
  labelStatus: {},
  filterCat: null,
  filterProj: null,
  query: '',
  results: null,
  live: [],
  drawer: null, // {session, tab, messages, total, offset, subagentDoc}
};

const api = async (path, opts) => {
  const r = await fetch(path, { cache: 'no-store', ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { body: j, status: r.status });
  return j;
};

/* ————— formatting ————— */
function relTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso), diff = Date.now() - d.getTime();
  if (diff < 3600e3) return `${Math.max(1, Math.round(diff / 60e3))}m ago`;
  if (diff < 86400e3) return `${Math.round(diff / 3600e3)}h ago`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
function duration(a, b) {
  if (!a || !b) return '';
  const mins = Math.round((new Date(b) - new Date(a)) / 60e3);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  return h < 24 ? `${h}h ${mins % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
function dayLabel(iso) {
  const d = new Date(iso), today = new Date();
  const day = (x) => x.toISOString().slice(0, 10);
  if (day(d) === day(today)) return 'Today';
  const y = new Date(today.getTime() - 86400e3);
  if (day(d) === day(y)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}
function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + 'k';
  return String(n);
}
function daysLeft(iso) {
  return Math.max(0, Math.round((new Date(iso) - Date.now()) / 86400e3));
}
function projName(s) {
  return s.cwd ? (s.cwd === state.home ? '~' : s.cwd.split('/').pop()) : s.projectSlug;
}

/* ————— data ————— */
async function loadSessions() {
  const j = await api('/api/sessions');
  state.home = j.home || '';
  state.sessions = j.sessions;
  state.labelStatus = j.labelStatus || {};
  render();
}
async function pollLive() {
  try {
    const j = await api('/api/live');
    state.live = j.sessions;
    const badge = $('#livebadge');
    badge.classList.toggle('on', j.sessions.length > 0);
    $('#livecount').textContent = `${j.sessions.length} live`;
    for (const s of state.sessions) s.live = j.sessions.some((l) => l.sessionId === s.sessionId);
  } catch {}
}
async function pollLabels() {
  try {
    const st = await api('/api/labels/status');
    const was = state.labelStatus;
    state.labelStatus = st;
    if (st.done !== was.done || st.queued !== was.queued) await loadSessions();
    renderRail();
  } catch {}
}

/* ————— render root ————— */
function render() {
  const route = location.hash || '#/';
  $('#nav-browse').classList.toggle('active', !route.startsWith('#/config'));
  $('#nav-config').classList.toggle('active', route.startsWith('#/config'));
  if (route.startsWith('#/config')) {
    closeDrawer(false);
    $('#rail').innerHTML = '';
    renderConfig();
  } else {
    renderRail();
    renderMain();
    const sid = route.startsWith('#/session/') ? route.slice(10).split('/')[0] : null;
    if (sid && state.drawer?.session.sessionId !== sid) openDrawer(sid);
    else if (!sid) closeDrawer(false);
  }
}

/* ————— rail ————— */
function renderRail() {
  if ((location.hash || '#/').startsWith('#/config')) return;
  const counts = {};
  for (const s of state.sessions) {
    const c = s.category || 'uncategorised';
    counts[c] = (counts[c] || 0) + 1;
  }
  const cats = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const projects = [...new Set(state.sessions.map(projName))].sort();
  const ls = state.labelStatus;
  const expiring = state.sessions.filter((s) => daysLeft(s.expiresAt) < 5).length;

  $('#rail').innerHTML = `
    <div class="railhead">Categories</div>
    <button class="cat ${!state.filterCat ? 'active' : ''}" data-cat="">
      <span class="dot" style="background:var(--cream)"></span>All sessions<span class="n">${state.sessions.length}</span>
    </button>
    ${cats.map((c) => `
      <button class="cat ${state.filterCat === c ? 'active' : ''}" data-cat="${esc(c)}">
        <span class="dot" style="background:${catColor(c)}"></span>${esc(c)}<span class="n">${counts[c]}</span>
      </button>`).join('')}
    <div class="railnote" style="margin-top:.6rem">
      ${ls.running ? `labelling… ${ls.queued || 0} in queue` : ls.failed ? `${ls.failed} failed to label` : ''}
      ${!ls.running ? `<button id="relabel">re-label all</button>` : ''}
    </div>
    <div class="railhead">Project</div>
    <select class="projfilter" id="projfilter">
      <option value="">All projects</option>
      ${projects.map((p) => `<option ${state.filterProj === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
    </select>
    ${expiring ? `<div class="railhead">Retention</div>
      <div class="railnote">${expiring} session${expiring > 1 ? 's' : ''} erase${expiring > 1 ? '' : 's'} within 5 days — <a href="#/config" style="color:var(--amber)">details</a></div>` : ''}
  `;
  $('#rail').querySelectorAll('.cat').forEach((b) =>
    b.addEventListener('click', () => { state.filterCat = b.dataset.cat || null; render(); }));
  $('#projfilter')?.addEventListener('change', (e) => { state.filterProj = e.target.value || null; render(); });
  $('#relabel')?.addEventListener('click', async () => {
    await api('/api/relabel', { method: 'POST', body: '{}' });
    toast('Re-labelling queued', 'ok');
    setTimeout(pollLabels, 2000);
  });
}

/* ————— main list / search results ————— */
function filtered() {
  return state.sessions.filter((s) =>
    (!state.filterCat || (s.category || 'uncategorised') === state.filterCat) &&
    (!state.filterProj || projName(s) === state.filterProj));
}

function spineHTML(s, extra = '') {
  const c = s.category || 'uncategorised';
  const dl = daysLeft(s.expiresAt);
  return `
  <div class="spine" data-id="${s.sessionId}" role="button" tabindex="0" ${extra}>
    <span class="band" style="background:${catColor(c)}"></span>
    <span class="mid">
      <span class="title">${esc(s.title || s.firstPrompt || '(untitled session)')}</span>
      <span class="sub">
        <span>${esc(projName(s))}${s.gitBranch && s.gitBranch !== 'HEAD' ? ' · ' + esc(s.gitBranch) : ''}</span>
        <span class="tag">${esc(c)}${s.tag ? ' · ' + esc(s.tag) : ''}</span>
        <span>${(s.counts?.user || 0) + (s.counts?.assistant || 0)} msgs${s.subagentCount ? ` · ${s.subagentCount} agents` : ''}</span>
      </span>
    </span>
    <span class="right">
      ${s.live ? '<span class="livechip"><span class="recdot"></span>LIVE</span>' : ''}
      ${!s.live && dl < 5 ? `<span class="expiring">erases in ${dl}d</span>` : ''}
      <span>${relTime(s.endedAt)}</span>
      <button class="resume" data-resume="${s.sessionId}" ${s.live ? 'disabled title="Session is currently open"' : ''}>Resume</button>
    </span>
  </div>`;
}

function renderMain() {
  const main = $('#main');
  if (state.query && state.results) {
    const r = state.results;
    main.innerHTML = `
      <div class="results-head">${r.total} session${r.total === 1 ? '' : 's'} match — ranked, ${r.tookMs}ms · Esc to clear</div>
      ${r.results.length === 0 ? `<div class="empty"><div class="big">Nothing on the shelves</div>Try fewer or different words.</div>` : ''}
      ${r.results.map((res) => `
        <div class="result">
          ${spineHTML(res.session)}
          <div class="snips">${res.snippets.map((sn) => `
            <div class="snip">${markSnippet(sn)}${res.matchedIn === 'subagent' ? '<span class="whence">matched inside a subagent transcript</span>' : ''}</div>`).join('')}
          </div>
        </div>`).join('')}
    `;
  } else {
    const list = filtered();
    let html = '';
    let lastDay = null;
    const groups = new Map();
    for (const s of list) {
      const d = dayLabel(s.endedAt);
      if (!groups.has(d)) groups.set(d, []);
      groups.get(d).push(s);
    }
    for (const [day, sessions] of groups) {
      html += `<div class="shelf"><span class="label">${esc(day)}</span><span class="rule"></span><span class="count">${sessions.length}</span></div>`;
      html += sessions.map((s) => spineHTML(s)).join('');
    }
    if (!list.length) html = `<div class="empty"><div class="big">Empty shelf</div>No sessions match this filter.</div>`;
    main.innerHTML = html;
  }
  main.querySelectorAll('.spine').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.resume')) return;
      location.hash = `#/session/${el.dataset.id}`;
    });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') location.hash = `#/session/${el.dataset.id}`; });
  });
  main.querySelectorAll('[data-resume]').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); doResume(b.dataset.resume, {}, b); }));
}

function markSnippet(sn) {
  const t = sn.text;
  let out = '', pos = 0;
  for (const [s, e] of sn.ranges || []) {
    if (s < pos) continue;
    out += esc(t.slice(pos, s)) + '<mark>' + esc(t.slice(s, e)) + '</mark>';
    pos = e;
  }
  return out + esc(t.slice(pos));
}

/* ————— search ————— */
let searchTimer = null;
$('#search').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);
  if (q.length < 2) { state.query = ''; state.results = null; renderMain(); return; }
  searchTimer = setTimeout(async () => {
    state.query = q;
    try {
      state.results = await api(`/api/search?q=${encodeURIComponent(q)}&limit=30`);
      renderMain();
    } catch {}
  }, 180);
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== $('#search') && !state.drawer) {
    e.preventDefault(); $('#search').focus(); $('#search').select();
  }
  if (e.key === 'Escape') {
    if (state.drawer) { location.hash = '#/'; return; }
    if (state.query) { $('#search').value = ''; state.query = ''; state.results = null; renderMain(); }
  }
});

/* ————— resume ————— */
// Resume asks where to open: a new tab (default, Enter) or a new window.
function doResume(sessionId, { fork = false } = {}, anchor = null) {
  document.querySelectorAll('.where').forEach((w) => w.remove());
  const el = document.createElement('div');
  el.className = 'where';
  el.innerHTML = '<span>Open in</span><button class="resume" data-t="tab">New tab</button><button class="resume ghost" data-t="window">New window</button>';
  document.body.appendChild(el);
  const r = anchor?.getBoundingClientRect();
  if (r) {
    el.style.left = Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = (r.bottom + 6 + el.offsetHeight > innerHeight ? r.top - el.offsetHeight - 6 : r.bottom + 6) + 'px';
  } else {
    el.style.left = (innerWidth - el.offsetWidth) / 2 + 'px';
    el.style.top = '30%';
  }
  const close = () => { el.remove(); document.removeEventListener('keydown', onKey, true); document.removeEventListener('mousedown', onDown, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const onDown = (e) => { if (!el.contains(e.target)) close(); };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('mousedown', onDown, true);
  el.querySelectorAll('button').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); close(); sendResume(sessionId, fork, b.dataset.t); }));
  el.querySelector('button').focus();
}
async function sendResume(sessionId, fork, target) {
  const post = (force) => api('/api/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, fork, target, force }) });
  const done = (r) => {
    if (r.fellBackToWindow) return toast(r.hint, 'err', 9000);
    toast(`Opening a Terminal ${r.openedIn} in ${r.cwd}${r.usedFallbackCwd ? ' (original folder is gone — using home)' : ''}`, 'ok');
  };
  try {
    done(await post(false));
  } catch (e) {
    if (e.status === 409) {
      if (confirm('This session is already open in a terminal. Resume anyway?')) {
        try { done(await post(true)); } catch (e2) { resumeErr(e2); }
      }
      return;
    }
    resumeErr(e);
  }
}
function resumeErr(e) {
  const cmd = e.body?.command;
  toast(`${e.body?.hint || e.message}${cmd ? ` — command copied to clipboard` : ''}`, 'err', 9000);
  if (cmd) navigator.clipboard?.writeText(cmd).catch(() => {});
}

let toastTimer = null;
function toast(msg, cls = 'ok', ms = 4000) {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const el = document.createElement('div');
  el.className = `toast ${cls}`;
  el.textContent = msg;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), ms);
}

/* ————— drawer ————— */
async function openDrawer(sessionId) {
  let detail;
  try { detail = await api(`/api/session/${sessionId}`); }
  catch { location.hash = '#/'; return; }
  state.drawer = { session: detail, tab: 'overview', messages: [], total: 0, offset: 0, doc: sessionId };
  renderDrawer();
}
function closeDrawer(nav = true) {
  state.drawer = null;
  $('#overlay').innerHTML = '';
  if (nav) location.hash = '#/';
}

function renderDrawer() {
  const d = state.drawer;
  if (!d) return;
  const s = d.session;
  const c = s.category || 'uncategorised';
  const usage = s.usage || {};
  const maxTok = Math.max(usage.in || 0, usage.out || 0, usage.cacheRead || 0, 1);
  $('#overlay').innerHTML = `
    <div class="scrim" id="scrim"></div>
    <section class="drawer" role="dialog" aria-label="Session detail">
      <div class="drawer-head">
        <div class="toprow">
          <h2><span class="catband" style="background:${catColor(c)}"></span>${esc(s.title || s.firstPrompt || '(untitled session)')}</h2>
          <button class="close" id="closedrawer" aria-label="Close">✕</button>
        </div>
        <div class="drawer-meta">
          <span>Folder<b>${esc(s.cwd || '—')}</b></span>
          <span>Recorded<b>${s.startedAt ? new Date(s.startedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'} · ${duration(s.startedAt, s.endedAt)}</b></span>
          <span>Category<b>${esc(c)}${s.tag ? ' · ' + esc(s.tag) : ''}</b></span>
          <span>Model<b>${esc((s.models || []).join(', ') || '—')}</b></span>
          <span>Session ID<b>${s.sessionId.slice(0, 8)}…</b></span>
          <span>Erases<b>${daysLeft(s.expiresAt)} days from now</b></span>
        </div>
        <div class="drawer-actions">
          <button class="resume" id="dresume" ${s.live ? 'disabled title="Session is currently open"' : ''}>Resume</button>
          <button class="resume ghost" id="dfork" title="Resume as a copy, leaving the original untouched">Resume as copy</button>
          ${s.live ? '<span class="note"><span class="recdot" style="display:inline-block"></span> live in a terminal right now</span>' : ''}
        </div>
        <div class="tabs">
          <button class="tab ${d.tab === 'overview' ? 'active' : ''}" data-tab="overview">Overview</button>
          <button class="tab ${d.tab === 'transcript' ? 'active' : ''}" data-tab="transcript">Transcript</button>
        </div>
      </div>
      <div class="drawer-body" id="drawerbody">
        ${d.tab === 'overview' ? overviewHTML(s, usage, maxTok) : `<div id="transcript"></div>`}
      </div>
    </section>`;
  $('#scrim').addEventListener('click', () => closeDrawer());
  $('#closedrawer').addEventListener('click', () => closeDrawer());
  $('#dresume').addEventListener('click', (e) => doResume(s.sessionId, {}, e.currentTarget));
  $('#dfork').addEventListener('click', (e) => doResume(s.sessionId, { fork: true }, e.currentTarget));
  $('#overlay').querySelectorAll('.tab').forEach((t) =>
    t.addEventListener('click', () => { d.tab = t.dataset.tab; renderDrawer(); }));
  $('#overlay').querySelectorAll('[data-agentdoc]').forEach((b) =>
    b.addEventListener('click', () => { d.tab = 'transcript'; d.doc = b.dataset.agentdoc; d.messages = []; renderDrawer(); }));
  if (d.tab === 'transcript') loadTranscript();
}

function overviewHTML(s, usage, maxTok) {
  return `<div class="sheet">
    <h3>First prompt</h3>
    <div class="prompt">${esc(s.firstPrompt || '—')}</div>
    <h3>Last prompt</h3>
    <div class="prompt">${esc(s.lastPrompt || '—')}</div>
    <h3>Token usage</h3>
    <div class="vu">
      ${[['input', usage.in], ['output', usage.out], ['cache read', usage.cacheRead], ['cache write', usage.cacheWrite]].map(([k, v]) => `
        <div class="row"><span>${k}</span><span class="bar"><span class="fill" style="width:${v ? Math.min(100, (Math.log10(v) / Math.log10(Math.max(maxTok, 10))) * 100) : 0}%"></span></span><span class="num">${fmtTokens(v || 0)}</span></div>`).join('')}
    </div>
    <h3>Subagents (${(s.subagents || []).length})</h3>
    ${(s.subagents || []).length === 0 ? '<div class="cfgnote" style="color:var(--ink-soft)">No subagents were spawned in this session.</div>' : ''}
    ${(s.subagents || []).map((a) => `
      <div class="agentrow" style="padding-left:${((a.spawnDepth || 1) - 1) * 1.2}rem">
        <span class="atype">${esc(a.agentType)}</span>
        <button data-agentdoc="${esc(a.docId)}">${esc(a.description || '(no description)')}</button>
        <span class="amsgs">${a.messageCount} msgs</span>
      </div>`).join('')}
  </div>`;
}

/* ————— transcript ————— */
async function loadTranscript(prepend = false) {
  const d = state.drawer;
  if (!d) return;
  const el = $('#transcript');
  const docParam = d.doc !== d.session.sessionId ? `&doc=${encodeURIComponent(d.doc)}` : '';
  let j;
  if (!prepend) {
    j = await api(`/api/session/${d.session.sessionId}/messages?offset=tail&limit=50${docParam}`);
    d.messages = j.messages; d.total = j.total; d.offset = j.offset;
  } else {
    const newOffset = Math.max(0, d.offset - 50);
    j = await api(`/api/session/${d.session.sessionId}/messages?offset=${newOffset}&limit=${d.offset - newOffset}${docParam}`);
    d.messages = [...j.messages, ...d.messages];
    d.offset = newOffset;
  }
  if (!el) return;
  el.innerHTML = `
    ${d.doc !== d.session.sessionId ? `<div class="cfgnote" style="color:var(--ink-soft);margin-bottom:.8rem">Subagent transcript · <button class="loadmore" style="display:inline;width:auto;padding:.1rem .5rem" id="backmain">back to main transcript</button></div>` : ''}
    ${d.offset > 0 ? `<button class="loadmore" id="earlier">Load ${Math.min(50, d.offset)} earlier messages (${d.offset} before this point)</button>` : ''}
    ${d.messages.map((m) => turnHTML(m)).join('')}
  `;
  $('#backmain')?.addEventListener('click', () => { d.doc = d.session.sessionId; d.messages = []; renderDrawer(); });
  $('#earlier')?.addEventListener('click', () => loadTranscript(true));
  el.querySelectorAll('[data-full]').forEach((b) =>
    b.addEventListener('click', async () => {
      const [idx, bi] = b.dataset.full.split(':').map(Number);
      const docParam2 = d.doc !== d.session.sessionId ? `?doc=${encodeURIComponent(d.doc)}` : '';
      try {
        const full = await api(`/api/session/${d.session.sessionId}/message/${idx}/full${docParam2}`);
        const blk = full.blocks[bi];
        const pre = document.createElement('div');
        pre.className = 'fullblock';
        pre.textContent = blk ? (blk.text || blk.input || '(empty)') + (full.clipped ? '\n…(clipped at 2MB)' : '') : '(unavailable)';
        b.after(pre);
        b.disabled = true;
      } catch { toast('Could not load full content', 'err'); }
    }));
  if (!prepend) el.parentElement.scrollTop = el.parentElement.scrollHeight;
}

function turnHTML(m) {
  const who = m.role === 'user' ? (m.isMeta ? 'system' : 'you') : 'claude';
  const blocks = m.blocks.map((b, bi) => {
    if (b.t === 'text') return `<div class="bubble">${esc(b.text)}${b.truncated ? ` <button class="pill" data-full="${m.i}:${bi}">show full text</button>` : ''}</div>`;
    if (b.t === 'thinking') return `<button class="pill thinking" data-full="${m.i}:${bi}">thinking <span class="sz">${fmtTokens(b.chars)} chars</span></button>`;
    if (b.t === 'tool_use') return `<button class="pill" data-full="${m.i}:${bi}" title="${esc(b.inputPreview)}">▸ ${esc(b.name)}</button>`;
    if (b.t === 'tool_result') return `<button class="pill" data-full="${m.i}:${bi}">result <span class="sz">${fmtTokens(b.chars)} chars</span></button>`;
    if (b.t === 'image') return `<span class="pill">image</span>`;
    return '';
  }).join('');
  return `<div class="turn ${m.role === 'user' && !m.isMeta ? 'user' : ''}">
    <div class="who">${who}${m.ts ? ` · ${new Date(m.ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}</div>
    ${blocks}
  </div>`;
}

/* ————— config panel ————— */
async function renderConfig() {
  const main = $('#main');
  main.innerHTML = '<div class="empty">Loading settings…</div>';
  let cfg;
  try { cfg = await api('/api/config'); }
  catch (e) { main.innerHTML = `<div class="empty">Could not load settings: ${esc(e.message)}</div>`; return; }
  const soon = cfg.expiry.slice(0, 12);
  main.innerHTML = `
  <div class="cfg">
    <h2>Settings</h2>
    <div class="cfgcard">
      <h3>Session retention</h3>
      <div class="cfgrow">
        <span class="k">cleanupPeriodDays</span>
        <span class="v">${cfg.retentionDays} days</span>
        <span class="srcbadge ${cfg.settings[0].source === 'default' ? 'default' : ''}">${esc(cfg.settings[0].source)}</span>
      </div>
      <div class="cfgnote">${esc(cfg.settings[0].note || '')}</div>
      <div class="cfgnote">Last cleanup ran ${cfg.lastCleanup ? new Date(cfg.lastCleanup).toLocaleString('en-GB') : 'never'}.</div>
      <h3 style="margin-top:1.2rem">Erasing soonest</h3>
      ${soon.map((e) => `
        <div class="expirybar">
          <span class="d ${e.daysLeft < 5 ? 'hot' : ''}">${e.daysLeft}d</span>
          <span class="t">${esc(e.title || e.sessionId.slice(0, 8))}</span>
        </div>`).join('')}
    </div>
    <div class="cfgcard">
      <h3>Claude Code configuration</h3>
      ${cfg.settings.slice(1).map((s) => `
        <div class="cfgrow">
          <span class="k">${esc(s.key)}</span>
          <span class="v">${esc(typeof s.effective === 'object' && s.effective !== null ? JSON.stringify(s.effective) : s.effective ?? '—')}</span>
          <span class="srcbadge ${s.source === 'default' ? 'default' : ''}">${esc(s.source)}</span>
        </div>`).join('')}
      <div class="cfgrow"><span class="k">permissions.allow</span><span class="v">${cfg.permissionsAllowCount} rules</span><span class="srcbadge">~/.claude/settings.local.json</span></div>
      ${Object.entries(cfg.misc).filter(([, v]) => v !== null).map(([k, v]) => `
        <div class="cfgrow"><span class="k">${esc(k)}</span><span class="v">${esc(String(v))}</span><span class="srcbadge">~/.claude.json</span></div>`).join('')}
    </div>
    <div class="cfgcard">
      <h3>Hooks</h3>
      ${cfg.hooks.length ? cfg.hooks.map((h) => `
        <div class="cfgrow"><span class="k">${esc(h.event)}</span><span class="v">${esc(h.command)}</span><span></span></div>`).join('') : '<div class="cfgnote">No hooks configured.</div>'}
    </div>
  </div>`;
}

/* ————— boot ————— */
window.addEventListener('hashchange', render);
loadSessions().then(() => { pollLive(); });
setInterval(pollLive, 10_000);
setInterval(() => { if (state.labelStatus.running || state.labelStatus.queued) pollLabels(); }, 5_000);
setTimeout(pollLabels, 6_000);
