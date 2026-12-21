// Warloader3 renderer. Talks to the main process through window.wl (see src/main/preload.js).

const wl = window.wl;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const S = {
  state: null,
  mods: new Map(), // key -> mod
  entries: [], // working copy of the active profile: [{ pack, enabled, workshopId, isNew }]
  saved: '[]',
  analysis: null,
  view: 'mods',
  search: '',
  status: 'all',
  cats: new Set(),
  viewSort: 'order',
  sortDir: 1, // 1 = the column's natural direction (A–Z, largest, newest, problems first), -1 = reversed
  selected: null,
  undo: [],
  autoSort: true,
  crashes: null,
  issueSev: 'all',
  conflictKind: 'risky',
  conflictSearch: '',
};

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const keyOf = (pack) => pack.toLowerCase();
const SORT_KEYS = ['order', 'name', 'enabled', 'workshop', 'category', 'size', 'updated', 'status'];
const SORT_LABEL = { order: 'load order', name: 'name', enabled: 'on/off', workshop: 'Workshop ID', category: 'category', size: 'size', updated: 'last update', status: 'status' };
function loadSortPref() {
  try {
    const p = JSON.parse(localStorage.getItem('wl.sort') || 'null');
    if (p && SORT_KEYS.includes(p.by)) { S.viewSort = p.by; S.sortDir = p.dir === -1 ? -1 : 1; }
  } catch { /* ignore a broken preference */ }
}
function setSort(by, dir = 1) {
  S.viewSort = SORT_KEYS.includes(by) ? by : 'order';
  S.sortDir = S.viewSort === 'order' ? 1 : dir;
  try { localStorage.setItem('wl.sort', JSON.stringify({ by: S.viewSort, dir: S.sortDir })); } catch { /* storage full or off */ }
  renderMods();
}
const LARGE_PACK = 500 * 1024 * 1024;
/** Profiles that enable this pack, with the active profile's unsaved changes taken into account. */
function profilesUsing(key) {
  const active = S.state && S.state.active && S.state.active.name;
  const names = ((S.state && S.state.usage && S.state.usage[key]) || []).filter((n) => n !== active);
  if (active && S.entries.some((e) => e.enabled && keyOf(e.pack) === key)) names.push(active);
  return names.sort((a, b) => a.localeCompare(b));
}
function fmtSize(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
function fmtDate(sec) {
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  return d.toISOString().slice(0, 10);
}
function fmtAgo(ms) {
  if (!ms) return 'never';
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
async function api(fn, ...args) {
  const r = await fn(...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}
function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.innerHTML = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 9000 : 5000);
}
function fail(err) {
  console.error(err);
  toast(esc(err.message || err), 'error');
}
const modFor = (e) => S.mods.get(keyOf(e.pack)) || null;
const displayName = (m, e) => (m && m.title) || (e ? e.pack : m.pack).replace(/\.pack$/i, '');
const snapshot = (entries, auto) => JSON.stringify([auto, entries.map(({ pack, enabled, pin }) => [pack, enabled, pin || 0])]);
const isDirty = () => snapshot(S.entries, S.autoSort) !== S.saved;

// ---------- dialog ----------
function dialog({ title, body, buttons }) {
  return new Promise((resolve) => {
    const d = $('#dialog');
    d.innerHTML = `<p class="eyebrow">Warloader3</p><h2>${title}</h2>${body}<div class="buttons"></div>`;
    const bar = $('.buttons', d);
    const close = (v) => {
      d.hidden = true;
      $('#scrim').hidden = true;
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') close(null); };
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = `btn ${b.kind || 'ghost'}`;
      el.innerHTML = b.label;
      el.onclick = () => close(typeof b.value === 'function' ? b.value(d) : b.value);
      bar.append(el);
    }
    $('#scrim').hidden = false;
    d.hidden = false;
    document.addEventListener('keydown', onKey);
    const input = $('input', d);
    (input || bar.lastChild).focus();
  });
}
async function prompt(title, label, value = '') {
  return dialog({
    title,
    body: `<label class="eyebrow" for="dlgInput">${esc(label)}</label><input type="text" id="dlgInput" value="${esc(value)}">`,
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'OK', kind: 'primary', value: (d) => $('#dlgInput', d).value.trim() || null },
    ],
  });
}

// ---------- state ----------
function applyState(st, { keepEntries = false } = {}) {
  S.state = st;
  S.mods = new Map(st.mods.filter((m) => m.pack).map((m) => [m.key, m]));
  if (!keepEntries) {
    S.entries = st.active ? st.active.entries.map((e) => ({ ...e })) : [];
    S.autoSort = st.active ? st.active.autoSort !== false : true;
    S.saved = snapshot(st.active ? st.active.entries : [], S.autoSort);
    S.undo = [];
  }
  renderProfiles();
  renderTopStatus();
  renderCategoryFilters();
  renderSidebarFoot();
  renderAll();
  refreshAnalysis();
  renderAutoSort();
  if (!keepEntries && S.autoSort) resort({ quiet: true });
  refreshUpdates();
}

// ---------- update watch ----------
async function refreshUpdates() {
  if (!S.state || !S.state.ready) { S.updates = null; renderUpdates(); return; }
  try {
    const u = await api(wl.updatesGet, S.entries);
    S.updates = { ...u, keys: new Set(u.updated.map((x) => x.key)) };
  } catch {
    S.updates = null;
  }
  renderUpdates();
}

function renderUpdates() {
  const el = $('#updatesBanner');
  if (!el) return;
  const u = S.updates;
  const list = u ? u.enabledUpdated : [];
  $('#continueBtn').disabled = !(S.state && S.state.ready);
  if (!u || !list.length || u.dismissed) { el.innerHTML = ''; return; }
  const names = list.slice(0, 6).map((x) => esc(x.title || x.pack)).join(' · ');
  el.innerHTML = `<div class="updates">
    <b>${list.length} enabled mod${list.length > 1 ? 's were' : ' was'} updated</b> since you last played (${esc(fmtTime(u.since))}).
    <div class="names">${names}${list.length > 6 ? ` and ${list.length - 6} more` : ''}</div>
    <div class="row">
      <button class="btn outline sm" id="upShow">Show them</button>
      <button class="btn ghost sm" id="upPreflight" title="Start the game until the main menu with this mod set, then close it">Pre-flight check</button>
      <button class="btn ghost sm" id="upHunt" title="Crash bisect that only suspects the updated mods">Crash hunt among these</button>
      <button class="btn ghost sm" id="upDismiss">Dismiss</button>
    </div></div>`;
  $('#upShow').onclick = () => {
    S.status = 'sinceplay';
    $$('#statusFilters .chip').forEach((c) => c.classList.toggle('active', c.dataset.status === 'sinceplay'));
    renderMods();
  };
  $('#upPreflight').onclick = () => preflight();
  $('#upHunt').onclick = () => { S.huntFocus = true; showView('crash'); };
  $('#upDismiss').onclick = async () => {
    try { await api(wl.updatesDismiss, S.entries); u.dismissed = true; renderUpdates(); } catch (e) { fail(e); }
  };
}

let analyzeTimer = null;
let analyzeSeq = 0;
function refreshAnalysis() {
  clearTimeout(analyzeTimer);
  analyzeTimer = setTimeout(async () => {
    const seq = ++analyzeSeq;
    try {
      const a = await api(wl.analyze, S.entries, S.state.active && S.state.active.name);
      if (seq !== analyzeSeq) return;
      S.analysis = a;
      renderAll();
      renderTopStatus();
    } catch (e) {
      fail(e);
    }
  }, 180);
}

function change(mutator, { sort = true } = {}) {
  S.undo.push(JSON.stringify({ entries: S.entries, auto: S.autoSort }));
  if (S.undo.length > 100) S.undo.shift();
  mutator();
  if (sort && S.autoSort) resort();
  else {
    renderAll();
    refreshAnalysis();
  }
}

/** Auto-sort the list (enabled first: alphabetical, patches above base, dependencies above dependents; pins kept). */
let sortSeq = 0;
async function resort({ quiet = false } = {}) {
  const seq = ++sortSeq;
  try {
    const prevEntries = JSON.parse(JSON.stringify(S.entries));
    const before = S.entries.map((e) => e.pack).join('\n');
    const isNew = new Map(S.entries.map((e) => [e.pack, e.isNew]));
    const sorted = await api(wl.sortEntries, S.entries, 'smart');
    if (seq !== sortSeq) return;
    S.entries = sorted.map((e) => ({ ...e, isNew: isNew.get(e.pack) }));
    if (quiet && before !== S.entries.map((e) => e.pack).join('\n')) {
      toast('Auto-sort put the load order in the recommended order. Review it, then <b>Save profile</b> (or Undo).');
      S.undo.push(JSON.stringify({ entries: prevEntries, auto: S.autoSort }));
    }
  } catch (e) {
    fail(e);
  }
  renderAll();
  refreshAnalysis();
}

function renderAutoSort() {
  const b = $('#autoSortBtn');
  b.classList.toggle('on', S.autoSort);
  b.setAttribute('aria-checked', String(S.autoSort));
  $('#sortSmartBtn').hidden = S.autoSort;
}

/** Position (1-based) of an entry among the enabled mods. */
function enabledPosition(key) {
  let n = 0;
  for (const e of S.entries) {
    if (!e.enabled) continue;
    n++;
    if (keyOf(e.pack) === key) return n;
  }
  return 0;
}

/** Move entry `from` so it becomes the n-th enabled mod. */
function moveToEnabledPosition(list, from, n) {
  const out = [...list];
  const [item] = out.splice(from, 1);
  const idxs = out.map((e, i) => (e.enabled ? i : -1)).filter((i) => i >= 0);
  let at;
  if (!idxs.length) at = 0;
  else if (n <= 1) at = idxs[0];
  else if (n > idxs.length) at = idxs[idxs.length - 1] + 1;
  else at = idxs[n - 1];
  out.splice(at, 0, item);
  return out;
}

/** Put a mod at load-order position n. With auto-sort on the position is pinned. */
function placeAt(key, n) {
  const i = S.entries.findIndex((e) => keyOf(e.pack) === key);
  if (i < 0 || !S.entries[i].enabled) return;
  const total = S.entries.filter((e) => e.enabled).length;
  n = Math.max(1, Math.min(total, Math.round(n)));
  change(() => {
    if (S.autoSort) S.entries[i] = { ...S.entries[i], pin: n };
    else S.entries = moveToEnabledPosition(S.entries, i, n);
  });
}

function unpin(key) {
  const i = S.entries.findIndex((e) => keyOf(e.pack) === key);
  if (i < 0 || !S.entries[i].pin) return;
  change(() => { S.entries[i] = { ...S.entries[i] }; delete S.entries[i].pin; });
}

/** Ctrl+↑ / Ctrl+↓: move the selected mod one place among the enabled mods. */
function nudge(key, dir) {
  const i = S.entries.findIndex((e) => keyOf(e.pack) === key);
  if (i < 0) return;
  const e = S.entries[i];
  if (!e.enabled) {
    if (S.autoSort) { toast('Disabled mods are kept in alphabetical order. Enable the mod to move it.'); return; }
    const j = i + dir;
    if (j < 0 || j >= S.entries.length) return;
    change(() => { [S.entries[i], S.entries[j]] = [S.entries[j], S.entries[i]]; });
    return;
  }
  const pos = enabledPosition(key);
  const total = S.entries.filter((x) => x.enabled).length;
  const target = pos + dir;
  if (target < 1 || target > total) return;
  placeAt(key, target);
}

function startNumberEdit(td, key) {
  if (td.querySelector('input')) return;
  const e = S.entries.find((x) => keyOf(x.pack) === key);
  if (!e || !e.enabled) return;
  const pos = enabledPosition(key);
  td.innerHTML = `<input type="number" min="1" value="${pos}" aria-label="Load order position for ${esc(e.pack)}">`;
  const input = td.querySelector('input');
  input.focus();
  input.select();
  let done = false;
  const finish = (apply) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (apply && v === '' && e.pin) unpin(key);
    else if (apply && v !== '' && Number(v) !== pos) placeAt(key, Number(v));
    else if (apply && v !== '' && S.autoSort && !e.pin) placeAt(key, Number(v));
    else renderMods();
    const tr = $(`#modsBody tr[data-key="${CSS.escape(key)}"]`);
    if (tr) tr.focus();
  };
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    ev.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (ev) => ev.stopPropagation());
}

// ---------- top bar ----------
function renderProfiles() {
  const sel = $('#profileSelect');
  sel.innerHTML = S.state.profiles.map((n) => `<option ${S.state.active && S.state.active.name === n ? 'selected' : ''}>${esc(n)}</option>`).join('');
}

function renderTopStatus() {
  const st = S.state;
  const enabled = S.entries.filter((e) => e.enabled).length;
  const c = (S.analysis && S.analysis.counts) || { error: 0, warn: 0, info: 0 };
  const g = st.game || {};
  $('#topStatus').innerHTML = `
    <div class="stat"><span class="eyebrow">Game</span><b>${esc(g.version || '?')} <span class="muted build">· build ${esc(g.buildId || '?')}</span></b></div>
    <div class="stat"><span class="eyebrow">Enabled</span><b>${enabled} <span class="muted">/ ${S.entries.length}</span></b></div>
    <div class="stat"><span class="eyebrow">Errors</span><b class="${c.error ? 'err' : ''}">${c.error}</b></div>
    <div class="stat"><span class="eyebrow">Warnings</span><b class="${c.warn ? 'warn' : ''}">${c.warn}</b></div>`;
  const dirty = isDirty();
  $('#saveBtn').disabled = !dirty || !(S.state && S.state.ready);
  $('#launchBtn').disabled = !(S.state && S.state.ready);
  $('#launchBtn').title = S.state && S.state.ready ? '' : 'Warhammer III was not found. Set the game folder in Settings.';
  $('#saveBtn').classList.toggle('dirty', dirty);
  $('#undoBtn').disabled = !S.undo.length;
}

function renderSidebarFoot() {
  const st = S.state;
  const lines = [];
  if (st.usedMods) lines.push(`<span>used_mods.txt: <b>${st.usedMods.exists ? `${st.usedMods.count} mods` : 'not found'}</b></span>`);
  if (st.modifiedLog) lines.push(`<span>Last game start: <b>${fmtAgo(st.modifiedLog.time)}</b> (${st.modifiedLog.count} mods)</span>`);
  if (st.history && st.history.crashes && st.history.crashes[0]) {
    const cr = st.history.crashes[0];
    const after = !st.history.lastSave || cr.time > st.history.lastSave.time;
    lines.push(`<span>Last crash dump: <b style="color:${after ? 'var(--err)' : 'inherit'}">${fmtAgo(cr.time)}</b></span>`);
  }
  if (st.vanilla && st.ready) lines.push(`<span>Scanned ${st.mods.length} mods + ${st.vanilla.packs} game packs in ${st.scanMs} ms</span>`);
  lines.push(`<span>Workshop data: <b>${st.workshopFetchedAt ? fmtAgo(st.workshopFetchedAt) : 'not fetched'}</b></span>`);
  $('#sidebarFoot').innerHTML = lines.join('');
}

function renderCategoryFilters() {
  const counts = new Map();
  for (const m of S.state.mods) for (const c of m.categories || []) counts.set(c, (counts.get(c) || 0) + 1);
  const none = S.state.mods.filter((m) => !(m.categories || []).length).length;
  const cats = [...counts.keys()].sort();
  $('#categoryFilters').innerHTML =
    cats.map((c) => `<button class="chip ${S.cats.has(c) ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}<span class="n">${counts.get(c)}</span></button>`).join('') +
    (none ? `<button class="chip ${S.cats.has('—') ? 'active' : ''}" data-cat="—">Uncategorised<span class="n">${none}</span></button>` : '');
}

// ---------- mods view ----------
function filteredRows() {
  const q = S.search.trim().toLowerCase();
  const perMod = (S.analysis && S.analysis.perMod) || {};
  const weekAgo = Date.now() / 1000 - 7 * 86400;
  const rows = S.entries.map((e, i) => ({ e, i, m: modFor(e) }));
  let out = rows.filter(({ e, m }) => {
    if (S.status === 'enabled' && !e.enabled) return false;
    if (S.status === 'disabled' && e.enabled) return false;
    if (S.status === 'problems' && !perMod[keyOf(e.pack)] && m) return false;
    if (S.status === 'new' && !e.isNew) return false;
    if (S.status === 'recent' && !(m && m.timeUpdated > weekAgo)) return false;
    if (S.status === 'sinceplay' && !(S.updates && S.updates.keys.has(keyOf(e.pack)))) return false;
    if (S.status === 'unused' && (!m || profilesUsing(keyOf(e.pack)).length)) return false;
    if (S.status === 'large' && !(m && m.packSize >= LARGE_PACK)) return false;
    if (S.cats.size) {
      const cs = (m && m.categories) || [];
      if (!(cs.length ? cs.some((c) => S.cats.has(c)) : S.cats.has('—'))) return false;
    }
    if (q) {
      const hay = `${e.pack} ${(m && m.title) || ''} ${e.workshopId || ''} ${(m && m.categories || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const sevRank = { error: 0, warn: 1, info: 2 };
  const name = (r) => displayName(r.m, r.e);
  const statusRank = (r) => (!r.m ? -1 : !r.e.enabled ? 4 : sevRank[perMod[keyOf(r.e.pack)]] ?? 3);
  // Each comparator sorts in the column's natural direction; ties fall back to load order.
  const by = {
    name: (a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: 'base', numeric: true }),
    enabled: (a, b) => Number(b.e.enabled) - Number(a.e.enabled),
    workshop: (a, b) => (a.e.workshopId ? 0 : 1) - (b.e.workshopId ? 0 : 1) || String(a.e.workshopId || '').localeCompare(String(b.e.workshopId || ''), undefined, { numeric: true }),
    category: (a, b) => ((a.m && a.m.categories[0]) || '~').localeCompare((b.m && b.m.categories[0]) || '~'),
    size: (a, b) => ((b.m && b.m.packSize) || 0) - ((a.m && a.m.packSize) || 0),
    updated: (a, b) => ((b.m && b.m.timeUpdated) || 0) - ((a.m && a.m.timeUpdated) || 0),
    status: (a, b) => statusRank(a) - statusRank(b),
  }[S.viewSort];
  if (by) out = [...out].sort((a, b) => S.sortDir * by(a, b) || a.i - b.i);
  return out;
}

function statusCell(e, m) {
  if (!m) return e.enabled ? '<span class="sev error">Missing</span>' : '<span class="sev info">Missing</span>';
  const perMod = (S.analysis && S.analysis.perMod) || {};
  const sev = perMod[keyOf(e.pack)];
  if (!S.analysis) return '<span class="muted">…</span>';
  if (!e.enabled) return '<span class="muted">Off</span>';
  if (sev === 'error') return '<span class="sev error">Error</span>';
  if (sev === 'warn') return '<span class="sev warn">Warning</span>';
  if (sev === 'info') return '<span class="sev info">Note</span>';
  return '<span class="sev ok">OK</span>';
}

const fileUrl = (p) => `file://${encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
/** Small image for the table: the cached thumbnail, or Steam's CDN scaled down; never the full preview. */
function thumbFor(m) {
  if (!m) return '<div class="thumb blank">—</div>';
  const cdn = m.previewUrl && `${m.previewUrl}${m.previewUrl.includes('?') ? '&' : '?'}imw=160&imh=90&ima=fit&impolicy=Letterbox&imcolor=%23000000&letterbox=false`;
  let src = null;
  if (m.thumb) src = fileUrl(m.thumb);
  else if (m.preview && m.thumb == null) return '<div class="thumb blank"></div>'; // thumbnail still being made
  else if (cdn) src = cdn; // no local preview, or one Warloader3 cannot shrink (GIF): Steam's scaled, still copy
  else if (m.preview) src = fileUrl(m.preview);
  return src ? `<img class="thumb" loading="lazy" decoding="async" src="${esc(src)}" alt="">` : '<div class="thumb blank">PACK</div>';
}

function renderMods() {
  const rows = filteredRows();
  const effIndex = new Map(((S.analysis && S.analysis.effectiveOrder) || []).map((p, i) => [keyOf(p), i + 1]));
  let enabledPos = 0;
  const enabledPosMap = new Map();
  S.entries.forEach((e) => { if (e.enabled) enabledPosMap.set(keyOf(e.pack), ++enabledPos); });
  const draggable = S.viewSort === 'order';
  $('#modsTable').classList.toggle('nosort', !draggable);
  renderSortHeaders();
  $('#modsBody').innerHTML = rows
    .map(({ e, i, m }) => {
      const k = keyOf(e.pack);
      const pos = enabledPosMap.get(k);
      const eff = effIndex.get(k);
      const moved = e.enabled && eff && pos && eff < pos; // the game pulls this pack forward for a mod that needs it
      const cats = (m && m.categories) || [];
      return `<tr data-i="${i}" data-key="${esc(k)}" tabindex="-1" draggable="${draggable}" class="${e.enabled ? '' : 'off'} ${m ? '' : 'missing'} ${S.selected === k ? 'selected' : ''}">
        <td class="handle" title="Drag to reorder">⋮⋮</td>
        <td class="num-cell" ${e.enabled ? `data-num="${esc(k)}" title="Click to type a position${e.pin ? ` (pinned at ${e.pin}; empty = unpin)` : ''}"` : ''}><span class="numv">${e.enabled ? pos : '·'}</span>${e.pin ? '<span class="pin" title="Pinned: auto-sort keeps this position">◆</span>' : ''}${moved ? `<span class="eff" title="The game loads this pack earlier, at position ${eff}, because a mod above it declares it as a dependency">↑ ${eff}</span>` : ''}</td>
        <td><button class="toggle ${e.enabled ? 'on' : ''}" data-toggle="${i}" aria-label="${e.enabled ? 'Disable' : 'Enable'} ${esc(e.pack)}" aria-pressed="${e.enabled}"></button></td>
        <td>${thumbFor(m)}</td>
        <td><span class="name-main">${esc(displayName(m, e))}${e.isNew ? '<span class="tag-new">NEW</span>' : ''}</span><span class="name-sub">${esc(e.pack)}${m && m.source === 'data' ? ' · data/' : ''}</span></td>
        <td>${e.workshopId ? `<a class="ws-link" href="#" data-ws="${esc(e.workshopId)}">${esc(e.workshopId)}</a>` : '<span class="muted">local</span>'}</td>
        <td><div class="cats">${cats.slice(0, 3).map((c) => `<span class="cat ${m.categorySource === 'inferred' ? 'inferred' : ''}" title="${m.categorySource === 'inferred' ? 'Guessed from the pack contents' : m.categorySource === 'custom' ? 'Set by you' : 'Steam Workshop tag'}">${esc(c)}</span>`).join('')}</div></td>
        <td class="size-cell">${m ? fmtSize(m.packSize) : '—'}</td>
        <td class="date-cell">${m ? fmtDate(m.timeUpdated) : '—'}</td>
        <td>${statusCell(e, m)}</td>
      </tr>`;
    })
    .join('');
  const empty = $('#modsEmpty');
  empty.hidden = rows.length > 0;
  empty.textContent = S.entries.length ? 'No mods match the filters.' : 'No mods found. Check the paths under Settings.';

  const enabled = S.entries.filter((e) => e.enabled).length;
  const missing = S.entries.filter((e) => e.enabled && !modFor(e)).length;
  const wanted = (S.state.active && S.state.active.wanted) || [];
  const sizeOf = (list) => list.reduce((t, e) => t + ((modFor(e) || {}).packSize || 0), 0);
  const enabledSize = sizeOf(S.entries.filter((e) => e.enabled));
  const shownSize = rows.reduce((t, r) => t + ((r.m && r.m.packSize) || 0), 0);
  $('#modsSummary').innerHTML = `
    <div class="stat"><span class="eyebrow">Shown</span><b>${rows.length}</b><span class="muted sub">${fmtSize(shownSize)}</span></div>
    <div class="stat"><span class="eyebrow">Enabled</span><b>${enabled}</b><span class="muted sub" title="Total size of the enabled packs">${fmtSize(enabledSize)}</span></div>
    <div class="stat"><span class="eyebrow">Missing</span><b style="color:${missing ? 'var(--err)' : 'inherit'}">${missing}</b></div>
    ${wanted.length ? `<div class="stat" title="Workshop items of this profile that Steam has not downloaded"><span class="eyebrow">Not subscribed</span><b style="color:var(--warn)"><a href="#" data-goto="issues">${wanted.length}</a></b></div>` : ''}`;
  $('#navModsCount').textContent = `${enabled}`;
}

function renderSortHeaders() {
  $('#viewSort').value = S.viewSort;
  const isAsc = (col) => (['name', 'category', 'workshop', 'order'].includes(col) ? S.sortDir === 1 : S.sortDir === -1);
  const dirBtn = $('#sortDirBtn');
  dirBtn.disabled = S.viewSort === 'order';
  dirBtn.textContent = S.viewSort === 'order' || isAsc(S.viewSort) ? '▲' : '▼';
  dirBtn.title = S.viewSort === 'order' ? 'The load order cannot be reversed' : `Reverse: sorted by ${SORT_LABEL[S.viewSort]}${S.sortDir === 1 ? '' : ', reversed'}`;
  for (const th of $$('#modsTable th[data-col]')) {
    const on = th.dataset.col === S.viewSort;
    th.classList.toggle('sorted', on);
    // natural directions: name/category/workshop ascend, the rest put the "most" first
    const asc = isAsc(th.dataset.col);
    if (on) th.setAttribute('aria-sort', asc ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
    $('.arrow', th).textContent = on && th.dataset.col !== 'order' ? (asc ? '▲' : '▼') : '';
  }
}

function renderNavCounts() {
  const c = (S.analysis && S.analysis.counts) || null;
  const b = $('#navIssuesCount');
  b.className = 'badge';
  if (c) {
    b.textContent = `${c.error + c.warn}`;
    if (c.error) b.classList.add('err');
    else if (c.warn) b.classList.add('warn');
  }
  $('#navConflictsCount').textContent = S.analysis ? `${S.analysis.conflicts.length}` : '';
  const cb = $('#navCrashBadge');
  const running = S.state && S.state.bisect && S.state.bisect.phase !== 'done';
  cb.className = running ? 'badge warn' : 'badge';
  cb.textContent = running ? '●' : '';
}

// ---------- drag & drop ----------
let dragFrom = null;
function setupDrag() {
  const body = $('#modsBody');
  body.addEventListener('dragstart', (ev) => {
    const tr = ev.target.closest('tr');
    if (!tr || S.viewSort !== 'order') return;
    dragFrom = Number(tr.dataset.i);
    tr.classList.add('dragging');
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', String(dragFrom));
  });
  body.addEventListener('dragend', () => {
    dragFrom = null;
    $$('#modsBody tr').forEach((r) => r.classList.remove('dragging', 'drop-before', 'drop-after'));
  });
  body.addEventListener('dragover', (ev) => {
    if (dragFrom == null) return;
    ev.preventDefault();
    const tr = ev.target.closest('tr');
    $$('#modsBody tr').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
    if (!tr) return;
    const after = ev.clientY > tr.getBoundingClientRect().top + tr.offsetHeight / 2;
    tr.classList.add(after ? 'drop-after' : 'drop-before');
    // autoscroll near edges
    const main = $('#main');
    const r = main.getBoundingClientRect();
    if (ev.clientY < r.top + 80) main.scrollTop -= 14;
    else if (ev.clientY > r.bottom - 60) main.scrollTop += 14;
  });
  body.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const tr = ev.target.closest('tr');
    if (dragFrom == null || !tr) return;
    const to = Number(tr.dataset.i);
    const after = tr.classList.contains('drop-after');
    moveEntry(dragFrom, to, after);
  });
}

function moveEntry(from, to, after) {
  if (from === to) return;
  const key = keyOf(S.entries[from].pack);
  change(() => {
    const [item] = S.entries.splice(from, 1);
    let idx = to > from ? to - 1 : to;
    if (after) idx += 1;
    S.entries.splice(idx, 0, item);
    // With auto-sort on, a dragged mod keeps the place it was dropped at.
    if (S.autoSort && item.enabled) item.pin = enabledPosition(key);
  });
}

// ---------- copy mod list ----------
function workshopUrl(id) {
  return `https://steamcommunity.com/sharedfiles/filedetails/?id=${id}`;
}
async function copyModList() {
  const enabled = S.entries.filter((e) => e.enabled);
  if (!enabled.length) { toast('No enabled mods to copy.'); return; }
  const fmt = await dialog({
    title: 'Copy mod list',
    body: `<p>${enabled.length} enabled mod${enabled.length === 1 ? '' : 's'} of <b>${esc((S.state.active && S.state.active.name) || 'this profile')}</b>, in load order.</p>
      <div class="radio-list">
        <label><input type="radio" name="copyFmt" value="text" checked> Plain text with Workshop links (chat, Discord)</label>
        <label><input type="radio" name="copyFmt" value="md"> Markdown list with links (Reddit, GitHub)</label>
        <label><input type="radio" name="copyFmt" value="ids"> Workshop ids only, one per line</label>
      </div>`,
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Copy', kind: 'primary', value: (d) => ($('input[name="copyFmt"]:checked', d) || {}).value || 'text' },
    ],
  });
  if (!fmt) return;
  const lines = enabled.map((e, n) => {
    const m = modFor(e);
    const title = displayName(m, e);
    if (fmt === 'ids') return e.workshopId || null;
    if (fmt === 'md') return e.workshopId ? `${n + 1}. [${title.replace(/([[\]])/g, '\\$1')}](${workshopUrl(e.workshopId)})` : `${n + 1}. ${title} (local: ${e.pack})`;
    return e.workshopId ? `${n + 1}. ${title} - ${workshopUrl(e.workshopId)}` : `${n + 1}. ${title} (local: ${e.pack})`;
  }).filter(Boolean);
  const local = enabled.filter((e) => !e.workshopId).length;
  const head = fmt === 'ids' ? [] : [`Total War: WARHAMMER III - ${(S.state.active && S.state.active.name) || 'mod list'} (${enabled.length} mods)`, ''];
  try {
    await api(wl.copyText, [...head, ...lines].join('\n'));
    toast(`Copied ${lines.length} mod${lines.length === 1 ? '' : 's'}.${local ? ` ${local} local mod${local === 1 ? ' has' : 's have'} no Workshop link${fmt === 'ids' ? ' and ' + (local === 1 ? 'was' : 'were') + ' left out' : ''}.` : ''}`);
  } catch (e) { fail(e); }
}

// ---------- context menu ----------
function closeContextMenu() {
  const menu = $('#ctxMenu');
  if (menu) menu.hidden = true;
}
function setupContextMenu() {
  const menu = $('#ctxMenu');
  $('#modsBody').addEventListener('contextmenu', (ev) => {
    const tr = ev.target.closest('tr');
    if (!tr) return;
    ev.preventDefault();
    const i = Number(tr.dataset.i);
    const e = S.entries[i];
    const m = modFor(e);
    const k = keyOf(e.pack);
    if (S.selected !== k) openDetail(k);
    const order = S.viewSort === 'order';
    const item = (act, label, extra = '') => `<button role="menuitem" data-ctx="${act}" ${extra}>${label}</button>`;
    menu.innerHTML = [
      item('toggle', e.enabled ? 'Disable' : 'Enable', m || e.enabled ? '' : 'disabled'),
      e.enabled ? item('top', 'Move to top') + item('bottom', 'Move to bottom') + item('pos', 'Set position…') : '',
      e.pin && S.autoSort ? item('unpin', `Unpin #${e.pin}`) : '',
      '<hr>',
      e.workshopId ? item('ws', 'Open Workshop page ↗') : '',
      m ? item('folder', 'Open folder') : '',
      item('copyName', 'Copy pack name'),
      e.workshopId ? item('copyLink', 'Copy Workshop link') : '',
      '<hr>',
      item('solo', 'Only this mod (and what it needs)', m ? 'title="Disable every other mod; keeps the packs this mod declares as dependencies"' : 'disabled'),
      (() => {
        const off = [...dependencyKeys(k)].filter((dk) => S.entries.some((x) => keyOf(x.pack) === dk && !x.enabled && modFor(x))).length;
        return off ? item('deps', `Enable ${off} missing dependenc${off === 1 ? 'y' : 'ies'}`) : '';
      })(),
    ].join('').replace(/(<hr>)+$/, '').replace(/(<hr>){2,}/g, '<hr>');
    if (!order) for (const b of $$('[data-ctx="top"],[data-ctx="bottom"],[data-ctx="pos"]', menu)) { b.disabled = true; b.title = 'Switch the view to Load order to move mods'; }
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(ev.clientX, window.innerWidth - r.width - 8)}px`;
    menu.style.top = `${Math.min(ev.clientY, window.innerHeight - r.height - 8)}px`;
    menu.dataset.key = k;
    ($('button:not(:disabled)', menu) || menu).focus();
  });
  menu.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-ctx]');
    if (!b || b.disabled) return;
    ev.stopPropagation();
    closeContextMenu();
    const k = menu.dataset.key;
    const i = S.entries.findIndex((x) => keyOf(x.pack) === k);
    if (i < 0) return;
    const e = S.entries[i];
    try {
      switch (b.dataset.ctx) {
        case 'toggle': change(() => { e.enabled = !e.enabled; if (!e.enabled) delete e.pin; }); break;
        case 'top': placeAt(k, 1); break;
        case 'bottom': placeAt(k, S.entries.filter((x) => x.enabled).length); break;
        case 'pos': {
          const v = await prompt('Load order position', `Position for ${e.pack} (1 = top, highest priority)`, String(enabledPosition(k)));
          if (v && Number(v) > 0) placeAt(k, Number(v));
          break;
        }
        case 'unpin': unpin(k); break;
        case 'ws': await api(wl.openWorkshop, e.workshopId); break;
        case 'folder': await api(wl.openPath, modFor(e).dir); break;
        case 'copyName': await api(wl.copyText, e.pack); toast(`Copied <b>${esc(e.pack)}</b>.`); break;
        case 'copyLink': await api(wl.copyText, workshopUrl(e.workshopId)); toast('Copied the Workshop link.'); break;
        case 'solo': soloMod(k); break;
        case 'deps': enableDependencies(k); break;
      }
    } catch (err) { fail(err); }
  });
  menu.addEventListener('keydown', (ev) => {
    const items = $$('button:not(:disabled)', menu);
    const at = items.indexOf(document.activeElement);
    // keep Space/Enter/arrows away from the table's shortcuts
    if (ev.key !== 'Tab') ev.stopPropagation();
    if (ev.key === 'Escape') closeContextMenu();
    else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const n = items.length;
      items[(at + (ev.key === 'ArrowDown' ? 1 : -1) + n) % n].focus();
    }
  });
  document.addEventListener('click', (ev) => { if (!ev.target.closest('#ctxMenu')) closeContextMenu(); });
  window.addEventListener('blur', closeContextMenu);
  $('#main').addEventListener('scroll', closeContextMenu, { passive: true });
}

/** Packs a mod needs, recursively, as keys of entries in this profile. */
function dependencyKeys(key, seen = new Set()) {
  const e = S.entries.find((x) => keyOf(x.pack) === key);
  const m = e && modFor(e);
  for (const d of (m && m.dependencies) || []) {
    const dk = keyOf(d);
    if (seen.has(dk) || !S.entries.some((x) => keyOf(x.pack) === dk)) continue;
    seen.add(dk);
    dependencyKeys(dk, seen);
  }
  return seen;
}
function enableDependencies(key) {
  const deps = dependencyKeys(key);
  const off = S.entries.filter((x) => deps.has(keyOf(x.pack)) && !x.enabled && modFor(x));
  if (!off.length) { toast('Its dependencies are already enabled.'); return; }
  change(() => { for (const x of off) x.enabled = true; });
  toast(`Enabled ${off.length} dependenc${off.length === 1 ? 'y' : 'ies'}: ${off.map((x) => `<b>${esc(displayName(modFor(x), x))}</b>`).join(', ')}.`);
}
function soloMod(key) {
  const keep = dependencyKeys(key);
  keep.add(key);
  const before = S.entries.filter((x) => x.enabled).length;
  change(() => {
    for (const x of S.entries) {
      const on = keep.has(keyOf(x.pack)) && !!modFor(x);
      if (x.enabled && !on) delete x.pin;
      x.enabled = on;
    }
  });
  const now = S.entries.filter((x) => x.enabled).length;
  toast(`Only this mod${now > 1 ? ` and ${now - 1} dependenc${now === 2 ? 'y' : 'ies'}` : ''} enabled (was ${before}). <b>Undo</b> with Ctrl+Z.`);
}

// ---------- detail panel ----------
function openDetail(key) {
  S.selected = key;
  renderDetail();
  renderMods();
}

function renderDetail() {
  const panel = $('#detail');
  const idx = S.entries.findIndex((e) => keyOf(e.pack) === S.selected);
  if (idx < 0) {
    panel.hidden = true;
    $('.layout').classList.remove('with-detail');
    return;
  }
  $('.layout').classList.add('with-detail');
  const e = S.entries[idx];
  const m = modFor(e);
  const issues = ((S.analysis && S.analysis.issues) || []).filter((i) => keyOf(i.mod) === S.selected);
  const conflicts = ((S.analysis && S.analysis.conflicts) || []).filter((c) => keyOf(c.winner) === S.selected || keyOf(c.loser) === S.selected);
  const img = m && (m.preview ? fileUrl(m.preview) : m.previewUrl);
  panel.hidden = false;
  panel.innerHTML = `
    <button class="close" id="detailClose" aria-label="Close details">✕</button>
    ${img ? `<img class="preview" src="${esc(img)}" alt="">` : ''}
    <div>
      <p class="eyebrow">${m ? esc((m.categories || []).join(' · ') || 'Mod') : 'Missing pack'}</p>
      <h2>${esc(displayName(m, e))}</h2>
    </div>
    <div class="actions">
      <button class="btn ${e.enabled ? 'outline' : 'primary'} sm" data-d="toggle">${e.enabled ? 'Disable' : 'Enable'}</button>
      ${e.enabled ? '<button class="btn ghost sm" data-d="top">Move to top</button><button class="btn ghost sm" data-d="bottom">Move to bottom</button><button class="btn ghost sm" data-d="pos">Set position…</button>' : ''}
      ${e.pin && S.autoSort ? `<button class="btn ghost sm" data-d="unpin" title="Let auto-sort decide the position again">Unpin #${e.pin}</button>` : ''}
      ${e.workshopId ? '<button class="btn ghost sm" data-d="ws">Workshop page ↗</button>' : ''}
      ${m ? '<button class="btn ghost sm" data-d="folder">Open folder</button>' : ''}
    </div>
    <dl class="kv">
      <dt>Pack</dt><dd class="mono">${esc(e.pack)}</dd>
      <dt>Workshop ID</dt><dd class="mono">${esc(e.workshopId || '—')}</dd>
      ${m ? `
      <dt>Location</dt><dd class="mono">${esc(m.source === 'data' ? 'data/' : `workshop/${m.workshopId}`)}</dd>
      <dt>Pack type</dt><dd>${esc(m.type || '?')}</dd>
      <dt>Size</dt><dd>${fmtSize(m.packSize)}${m.acfSize && m.dirSize !== m.acfSize ? ` <span style="color:var(--warn)">(Steam expects ${fmtSize(m.acfSize)} for the folder)</span>` : ''}</dd>
      <dt>Updated</dt><dd>${fmtDate(m.timeUpdated)}</dd>
      <dt>Files</dt><dd>${m.fileCount} · ${m.dbTables} DB table${m.dbTables === 1 ? '' : 's'}</dd>
      <dt>Requires</dt><dd>${m.dependencies.length ? m.dependencies.map(esc).join('<br>') : '—'}</dd>
      ${m.subscriptions ? `<dt>Subscribers</dt><dd>${m.subscriptions.toLocaleString()}</dd>` : ''}` : ''}
      <dt>Profiles</dt><dd>${(() => { const ps = profilesUsing(S.selected); return ps.length ? ps.map(esc).join('<br>') : '<span class="muted">Not enabled in any profile</span>'; })()}</dd>
    </dl>
    ${issues.length ? `<div><p class="eyebrow">Issues</p><ul class="plain">${issues.map((i) => `<li><span class="sev ${i.severity}">${esc(i.title)}</span><div class="muted" style="margin:3px 0 0 13px">${esc(i.detail || '')}</div></li>`).join('')}</ul></div>` : ''}
    ${conflicts.length ? `<div><p class="eyebrow">Overwrite conflicts</p><ul class="plain">${conflicts.slice(0, 12).map((c) => `<li>${keyOf(c.winner) === S.selected ? `Wins over <b>${esc(c.loser)}</b>` : `Loses to <b>${esc(c.winner)}</b>`} <span class="muted">· ${c.count} file${c.count === 1 ? '' : 's'}</span></li>`).join('')}</ul></div>` : ''}
    ${m && m.description ? `<div><p class="eyebrow">Workshop description</p><div class="desc">${esc(m.description.replace(/\[\/?[a-z0-9*]+(=[^\]]*)?\]/gi, ''))}</div></div>` : ''}
    ${m ? `<div><p class="eyebrow">Categories (comma separated, empty = Workshop tags)</p><input type="text" id="catInput" value="${esc(m.categorySource === 'custom' ? m.categories.join(', ') : '')}" placeholder="${esc((m.categories || []).join(', '))}"></div>
    <div><p class="eyebrow">Your notes</p><textarea class="note-box" id="noteInput" placeholder="Why it is in this list, known issues…">${esc(m.note || '')}</textarea></div>` : ''}
  `;
  $('#detailClose').onclick = () => { S.selected = null; panel.hidden = true; $('.layout').classList.remove('with-detail'); renderMods(); };
  panel.onclick = async (ev) => {
    const b = ev.target.closest('[data-d]');
    if (!b) return;
    const i = S.entries.findIndex((x) => keyOf(x.pack) === S.selected);
    const act = b.dataset.d;
    try {
      if (act === 'toggle') change(() => { S.entries[i].enabled = !S.entries[i].enabled; if (!S.entries[i].enabled) delete S.entries[i].pin; });
      else if (act === 'top') placeAt(S.selected, 1);
      else if (act === 'bottom') placeAt(S.selected, S.entries.filter((x) => x.enabled).length);
      else if (act === 'unpin') unpin(S.selected);
      else if (act === 'pos') {
        const v = await prompt('Load order position', `Position for ${S.entries[i].pack} (1 = top, highest priority)`, String(enabledPosition(S.selected)));
        if (v && Number(v) > 0) placeAt(S.selected, Number(v));
      }
      else if (act === 'ws') await api(wl.openWorkshop, S.entries[i].workshopId);
      else if (act === 'folder') await api(wl.openPath, modFor(S.entries[i]).dir);
      renderDetail();
    } catch (err) { fail(err); }
  };
  const saveMeta = async (patch) => {
    try {
      const updated = await api(wl.setModMeta, S.selected, patch);
      if (updated) {
        S.mods.set(updated.key, updated);
        const sm = S.state.mods.findIndex((x) => x.key === updated.key);
        if (sm >= 0) S.state.mods[sm] = updated;
        renderCategoryFilters();
        renderMods();
      }
    } catch (err) { fail(err); }
  };
  const cat = $('#catInput');
  if (cat) cat.onchange = () => saveMeta({ categories: cat.value.split(',').map((s) => s.trim()).filter(Boolean) });
  const note = $('#noteInput');
  if (note) note.onchange = () => saveMeta({ note: note.value });
}

// ---------- issues ----------
const CODE_LABEL = {
  MISSING_PACK: 'Missing pack', PACK_UNREADABLE: 'Unreadable pack', MISSING_DEPENDENCY: 'Missing dependency',
  OUTDATED_TABLES: 'Outdated for this game version', REPLACES_VANILLA_TABLE: 'Replaces vanilla tables', NATIVE_CODE: 'Native code',
  FOREIGN_DLL: 'Foreign DLLs', LOCAL_MODIFIED: 'Changed locally', UPDATE_PENDING: 'Update pending', WORKSHOP_UNAVAILABLE: 'Removed from Workshop',
  UPDATED_SINCE_GOOD: 'Recently updated', MOVIE_PACK: 'Always loaded', DUPLICATE_PACK: 'Duplicate pack', PATCH_WITHOUT_BASE: 'Patch without base mod',
  CONFLICT: 'Script / DB conflict', NOT_SUBSCRIBED: 'Not subscribed',
};

function renderIssues() {
  const a = S.analysis;
  const list = $('#issuesList');
  if (!a) {
    list.innerHTML = '<p class="muted">Analysing…</p>';
    return;
  }
  const issues = a.issues.filter((i) => S.issueSev === 'all' || i.severity === S.issueSev);
  $('#issuesSummary').innerHTML = `
    <div class="stat"><span class="eyebrow">Errors</span><b style="color:${a.counts.error ? 'var(--err)' : 'inherit'}">${a.counts.error}</b></div>
    <div class="stat"><span class="eyebrow">Warnings</span><b style="color:${a.counts.warn ? 'var(--warn)' : 'inherit'}">${a.counts.warn}</b></div>
    <div class="stat"><span class="eyebrow">Info</span><b>${a.counts.info}</b></div>`;
  if (!issues.length) {
    list.innerHTML = `<div class="ok-banner"><h2>All quiet on the <span class="serif">front.</span></h2><p>No ${S.issueSev === 'all' ? '' : S.issueSev + ' '}issues for the enabled mods.</p></div>`;
    return;
  }
  const groups = new Map();
  for (const i of issues) {
    const g = groups.get(i.code) || [];
    g.push(i);
    groups.set(i.code, g);
  }
  list.innerHTML = [...groups.entries()]
    .map(([code, items]) => `
      <div class="issue-group">
        <h3>${esc(CODE_LABEL[code] || code)} <span class="eyebrow">${items.length}</span></h3>
        ${items.map((i) => {
          const idx = a.issues.indexOf(i);
          return `<div class="issue ${i.severity}">
            <span class="sev ${i.severity}"></span>
            <div><div class="t">${esc(i.title)}</div>${i.detail ? `<div class="d">${esc(i.detail)}</div>` : ''}</div>
            <div class="fix">
              ${i.fix ? `<button class="btn outline sm" data-fix="${idx}">${i.fix.action === 'enable' ? `Enable ${esc(i.fix.pack)}` : 'Disable mod'}</button>` : ''}
              ${i.link ? linkButtons(i.link) : ''}
              ${i.wanted ? `<button class="btn ghost sm" data-forget="${esc(i.wanted)}" title="Stop waiting for this item; it is no longer part of the profile">Remove</button>` : ''}
              ${i.wantedList ? '<button class="btn ghost sm" data-wantedlist="1">Show list</button>' : ''}
              ${S.entries.some((e) => keyOf(e.pack) === keyOf(i.mod)) ? `<button class="btn ghost sm" data-show="${esc(i.mod)}">Show</button>` : ''}
            </div>
          </div>`;
        }).join('')}
      </div>`)
    .join('');
}

/** Buttons for a Workshop item (Steam client, where Subscribe is one click, and the browser) or a Workshop search. */
function linkButtons(link) {
  if (link.kind === 'workshop') {
    return `<button class="btn outline sm" data-steam="${esc(link.id)}" title="Open in the Steam client to subscribe">Steam ↗</button><button class="btn ghost sm" data-ws="${esc(link.id)}" title="Open in the browser">Workshop ↗</button>`;
  }
  if (link.kind === 'search') return `<button class="btn ghost sm" data-wssearch="${esc(link.text)}" title="Search the Workshop for this pack">Search Workshop ↗</button>`;
  return '';
}

/** Mods of an imported profile that are not on this PC: [{ pack?, workshopId?, title? }]. */
function missingListHtml(items) {
  return `<div class="missing-list">${items.map((m) => `<div><span>${esc(m.title || m.pack || `Workshop item ${m.workshopId}`)}${m.title && m.pack ? `<br><span class="muted mono">${esc(m.pack)}</span>` : ''}</span><span class="row-btns">${m.workshopId ? linkButtons({ kind: 'workshop', id: m.workshopId }) : '<span class="muted">no Workshop id</span>'}</span></div>`).join('')}</div>`;
}

async function forgetWanted(id) {
  const name = S.state.active && S.state.active.name;
  if (!name) return;
  const w = (S.state.active.wanted || []).find((x) => x.workshopId === id);
  S.state.active = { ...S.state.active, wanted: (await api(wl.forgetWanted, name, id)).wanted };
  toast(`<b>${esc((w && w.title) || `Workshop item ${id}`)}</b> is no longer part of this profile.`);
  renderMods();
  refreshAnalysis();
}

async function showWanted() {
  const p = S.state.active;
  const wanted = (p && p.wanted) || [];
  const c = p && p.collection;
  const r = await dialog({
    title: 'Not <span class="serif">subscribed</span>',
    body: `<p>${wanted.length} Workshop item${wanted.length === 1 ? '' : 's'} of <b>${esc(p.name)}</b> ${wanted.length === 1 ? 'is' : 'are'} not installed${c ? ` (from the collection <b>${esc(c.title || c.id)}</b>)` : ''}. When Steam has downloaded one, Warloader3 enables it when you come back to the window.</p>${missingListHtml(wanted)}`,
    buttons: c
      ? [{ label: 'Close', value: null }, { label: 'Open the collection in Steam ↗', kind: 'primary', value: 'steam' }]
      : [{ label: 'Close', kind: 'primary', value: null }],
  });
  if (r === 'steam') await api(wl.openSteamPage, c.id);
}

/** Subscribed in Steam meanwhile? A quick rescan when the window gets the focus back, if the profile waits for items. */
async function checkWanted() {
  const before = (S.state && S.state.active && S.state.active.wanted) || [];
  if (!before.length || isDirty() || S.checkingWanted || !$('#loading').hidden) return;
  S.checkingWanted = true;
  try {
    const st = await api(wl.scan, { workshop: false });
    const still = new Set(((st.active && st.active.wanted) || []).map((w) => w.workshopId));
    const arrived = before.filter((w) => !still.has(w.workshopId));
    if (!arrived.length || isDirty()) return;
    applyState(st);
    toast(`Steam downloaded ${arrived.length === 1 ? `<b>${esc(arrived[0].title || arrived[0].workshopId)}</b>` : `${arrived.length} mods of this profile`}: enabled. Save the profile to keep it.`);
  } catch (e) {
    console.error(e);
  } finally {
    S.checkingWanted = false;
  }
}

function applyFix(fix) {
  const i = S.entries.findIndex((e) => keyOf(e.pack) === keyOf(fix.pack));
  if (i < 0) return;
  change(() => { S.entries[i].enabled = fix.action === 'enable'; });
  toast(`${fix.action === 'enable' ? 'Enabled' : 'Disabled'} <b>${esc(fix.pack)}</b>. Save the profile to keep it.`);
}

// ---------- conflicts ----------
function renderConflicts() {
  const a = S.analysis;
  const list = $('#conflictsList');
  if (!a) {
    list.innerHTML = '<p class="muted">Analysing…</p>';
    return;
  }
  const q = S.conflictSearch.toLowerCase();
  const all = a.conflicts;
  const shown = all.filter((c) => (S.conflictKind === 'all' || c.kinds.db || c.kinds.script) && (!q || c.winner.toLowerCase().includes(q) || c.loser.toLowerCase().includes(q)));
  const files = all.reduce((n, c) => n + c.count, 0);
  $('#conflictsSummary').innerHTML = `
    <div class="stat"><span class="eyebrow">Pairs</span><b>${all.length}</b></div>
    <div class="stat"><span class="eyebrow">DB / script pairs</span><b style="color:var(--warn)">${all.filter((c) => c.kinds.db || c.kinds.script).length}</b></div>
    <div class="stat"><span class="eyebrow">Files overridden</span><b>${files.toLocaleString()}</b></div>`;
  if (!shown.length) {
    list.innerHTML = '<div class="ok-banner"><h2>No <span class="serif">collisions.</span></h2><p>No enabled packs overwrite each other here.</p></div>';
    return;
  }
  list.innerHTML = shown
    .slice(0, 400)
    .map((c) => `<details class="conflict">
      <summary>
        <span class="w" title="${esc(c.winner)}">${esc(c.winner)}</span>
        <span class="vs" title="wins over">›</span>
        <span class="l" title="${esc(c.loser)}">${esc(c.loser)}</span>
        <span class="kinds">${Object.entries(c.kinds).sort((x, y) => y[1] - x[1]).map(([k, v]) => `<span class="kind ${k}">${v} ${k}</span>`).join('')}</span>
      </summary>
      <div class="files">${c.files.map(esc).join('<br>')}${c.count > c.files.length ? `<br>… and ${c.count - c.files.length} more` : ''}</div>
    </details>`)
    .join('') + (shown.length > 400 ? `<p class="muted">${shown.length - 400} more pairs; use the filter.</p>` : '');
}

// ---------- settings ----------
async function renderSettings() {
  const st = S.state;
  const inst = st.install || {};
  let info = null;
  try { info = await api(wl.launchInfo); } catch (e) { info = { error: e.message }; }
  const linux = st.platform !== 'win32';
  const method = st.settings.launchMethod;
  const pathRow = (label, p) => `<dt>${label}</dt><dd class="${p ? '' : 'missing'}">${esc(p || 'not found')}</dd>`;
  $('#settingsBody').innerHTML = `
    ${st.ready ? '' : `<div class="setup-banner">
      <h3>Warhammer III was not <span class="serif">found.</span></h3>
      <p>Warloader3 looks for Steam in the usual places (<span class="mono">~/.local/share/Steam</span>, <span class="mono">~/.steam/steam</span>, Flatpak) and for the game in every Steam library. Choose the folders below if yours are elsewhere, then <b>Save and rescan</b>.</p>
    </div>`}
    <div class="card">
      <p class="eyebrow">Launch</p>
      <h3>How Warloader3 starts the game</h3>
      <p>Warloader3 writes <span class="mono">used_mods.txt</span> itself and starts <span class="mono">Warhammer3.exe used_mods.txt;</span> directly. CA's launcher is skipped, so it cannot overwrite your list.</p>
      ${linux ? `
      <label class="radio"><input type="radio" name="lm" value="proton" ${method === 'proton' ? 'checked' : ''}><div><b>Proton, direct (recommended)</b><span>Runs the game with the Proton build Steam uses for it (${esc(inst.compatTool || 'none found')}), in its own prefix, with the game's Steam launch options and inside the Steam Linux Runtime, like Steam. Steam must be running.</span></div></label>
      <label class="radio"><input type="radio" name="lm" value="steam" ${method === 'steam' ? 'checked' : ''}><div><b>Through Steam</b><span>Calls <span class="mono">steam -applaunch 1142710</span>. Needs the launch option below in the game's Steam properties, or CA's launcher starts instead.</span></div></label>
      <div class="codebox" id="steamOpt">${esc(st.steamLaunchOption)}<button class="btn outline sm" id="copyOpt">Copy</button></div>` : `
      <label class="radio"><input type="radio" name="lm" value="direct" ${method === 'direct' ? 'checked' : ''}><div><b>Direct</b><span>Starts Warhammer3.exe from the game folder. Steam must be running.</span></div></label>
      <label class="radio"><input type="radio" name="lm" value="steam" ${method === 'steam' ? 'checked' : ''}><div><b>Through Steam</b><span>Calls steam.exe -applaunch 1142710. Needs a launch option that skips CA's launcher.</span></div></label>`}
      ${linux && method === 'proton' ? `
      <label class="check"><input type="checkbox" id="sLaunchOpts" ${st.settings.steamLaunchOptions !== false ? 'checked' : ''}> Use the game's Steam launch options (<span class="mono">gamemoderun</span>, <span class="mono">mangohud</span>, <span class="mono">PROTON_*</span> variables…), as Steam does</label>
      <label class="check"><input type="checkbox" id="sRuntime" ${st.settings.steamRuntime !== false ? 'checked' : ''}> Run Proton inside the Steam Linux Runtime it was built for, as Steam does (recommended)</label>
      <label class="check"><input type="checkbox" id="sDgpu" ${st.settings.dedicatedGpu !== false ? 'checked' : ''}> Laptops with an NVIDIA GPU: always render on the NVIDIA GPU, never on the integrated one</label>` : ''}
      <label class="check"><input type="checkbox" id="sMinimize" ${st.settings.minimizeWhilePlaying !== false ? 'checked' : ''}> Minimize Warloader3 while the game runs, so it uses no CPU or GPU next to the game (restored when the game closes)</label>
      ${info && info.planned && info.planned.applied && info.planned.applied.length ? `<ul class="plain applied">${info.planned.applied.map((a) => `<li>✓ ${esc(a)}</li>`).join('')}</ul>` : ''}
      ${info && info.planned && info.planned.notes && info.planned.notes.length ? `<p style="color:var(--warn)">${info.planned.notes.map(esc).join('<br>')}</p>` : ''}
      ${info && info.planned ? `<p class="muted">Command: <span class="mono">${esc([info.planned.cmd, ...info.planned.args].join(' '))}</span></p>` : ''}
      ${info && info.error ? `<p style="color:var(--err)">${esc(info.error)}</p>` : ''}
      <p class="muted">Steam is ${info && info.steamRunning ? '<b style="color:var(--info)">running</b>' : '<b style="color:var(--warn)">not running</b>'}.${st.dryLaunch ? ' <b style="color:var(--warn)">Dry-run mode: the game is not actually started (WARLOADER_DRY_LAUNCH=1).</b>' : ''}</p>
    </div>

    <div class="card">
      <p class="eyebrow">Installation</p>
      <h3>Detected paths</h3>
      <dl class="paths">
        ${pathRow('Steam', inst.steamRoot)}
        ${pathRow('Game folder', inst.gameDir)}
        ${pathRow('Workshop content', inst.workshopDir)}
        ${pathRow('used_mods.txt', inst.usedModsPath)}
        ${linux ? pathRow('Proton prefix', inst.prefixDir) : ''}
        ${linux ? pathRow('Proton', inst.protonDir) : ''}
        ${pathRow('Game data (logs, saves)', inst.appDataDir)}
        <dt>Game version</dt><dd>${esc((st.game && st.game.version) || '?')} · build ${esc((st.game && st.game.buildId) || '?')}</dd>
        <dt>Warloader3 config</dt><dd>${esc(st.configDir)}</dd>
        <dt>used_mods.txt backups</dt><dd>${esc(st.backupDir)}</dd>
      </dl>
      <div class="actions" style="display:flex;gap:6px;flex-wrap:wrap">
        ${inst.gameDir ? '<button class="btn ghost sm" data-open="gameDir">Open game folder</button>' : ''}
        ${inst.appDataDir ? '<button class="btn ghost sm" data-open="appDataDir">Open logs &amp; saves</button>' : ''}
        <button class="btn ghost sm" data-open="backupDir">Open backups</button>
      </div>
      <p class="eyebrow" style="margin-top:8px">Overrides (leave empty for auto-detect)</p>
      <div class="pick-row"><label class="muted">Steam folder<input type="text" id="ovSteam" value="${esc(st.settings.steamRoot)}" placeholder="${esc(inst.steamRoot || '')}"></label><button class="btn ghost sm" data-pick="ovSteam">Browse…</button></div>
      <div class="pick-row"><label class="muted">Game folder (contains Warhammer3.exe)<input type="text" id="ovGame" value="${esc(st.settings.gameDir)}" placeholder="${esc(inst.gameDir || '')}"></label><button class="btn ghost sm" data-pick="ovGame">Browse…</button></div>
      <div><button class="btn outline sm" id="saveOverrides">Save and rescan</button></div>
    </div>

    <div class="card">
      <p class="eyebrow">Steam Workshop</p>
      <h3>Titles and categories</h3>
      <p>Mod titles, Workshop categories and update times come from Steam's public Web API. Only the Workshop ids of your installed mods are sent; no account or key is used.</p>
      <label class="check"><input type="checkbox" id="wsToggle" ${st.settings.checkWorkshop ? 'checked' : ''}> Fetch Workshop data (cached for 12 hours)</label>
      <div><button class="btn outline sm" id="wsRefresh">Refresh now</button></div>
    </div>

    <div class="card">
      <p class="eyebrow">Safety</p>
      <h3>Before the game starts</h3>
      ${linux ? `<label class="check"><input type="checkbox" id="sSteam" ${st.settings.startSteam ? 'checked' : ''}> Start Steam first when it is not running (the game needs it; waits until it has signed in)</label>` : ''}
      <label class="check"><input type="checkbox" id="sSaves" ${st.settings.backupSaves ? 'checked' : ''}> Back up the newest saves when the game starts with a different mod set than last time</label>
      <p class="muted">Keep the <input class="num-input" type="number" min="1" max="20" id="sSaveCount" value="${st.settings.saveBackupCount}"> newest saves per backup, and the <input class="num-input" type="number" min="1" max="50" id="sSaveSets" value="${st.settings.saveBackupSets}"> newest backups. A save is about 20–25 MB. Backups are in <span class="mono">${esc(st.saveBackupDir)}</span>; see <a href="#" data-goto="history">History &amp; saves</a>.</p>
    </div>

    <div class="card">
      <p class="eyebrow">About</p>
      <h3>Warloader3 <span class="serif">v${esc(st.version)}</span></h3>
      <p>Not affiliated with Creative Assembly, SEGA or Games Workshop. Total War and Warhammer are trademarks of their respective owners.</p>
      <p class="muted">Log file: <span class="mono">${esc(st.logFile)}</span></p>
      <div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn ghost sm" id="openLog">Open log folder</button><button class="btn ghost sm" data-open="configDir">Open config folder</button></div>
    </div>`;
  $$('[data-pick]').forEach((b) => (b.onclick = async () => {
    const input = $(`#${b.dataset.pick}`);
    try {
      const dir = await api(wl.pickFolder, b.dataset.pick === 'ovGame' ? 'Choose the Total War WARHAMMER III folder' : 'Choose the Steam folder', input.value || input.placeholder);
      if (dir) input.value = dir;
    } catch (e) { fail(e); }
  }));
  const setNum = (id, key, min, max) => {
    const el = $(`#${id}`);
    el.onchange = async () => {
      const v = Math.min(max, Math.max(min, Math.round(Number(el.value) || min)));
      el.value = v;
      S.state.settings = await api(wl.setSettings, { [key]: v });
    };
  };
  setNum('sSaveCount', 'saveBackupCount', 1, 20);
  setNum('sSaveSets', 'saveBackupSets', 1, 50);
  $('#sSaves').onchange = async (ev) => { S.state.settings = await api(wl.setSettings, { backupSaves: ev.target.checked }); };
  if ($('#sSteam')) $('#sSteam').onchange = async (ev) => { S.state.settings = await api(wl.setSettings, { startSteam: ev.target.checked }); };
  if ($('#sLaunchOpts')) $('#sLaunchOpts').onchange = async (ev) => { S.state.settings = await api(wl.setSettings, { steamLaunchOptions: ev.target.checked }); renderSettings(); };
  if ($('#sDgpu')) $('#sDgpu').onchange = async (ev) => { S.state.settings = await api(wl.setSettings, { dedicatedGpu: ev.target.checked }); renderSettings(); };
  $('#sMinimize').onchange = async (ev) => { S.state.settings = await api(wl.setSettings, { minimizeWhilePlaying: ev.target.checked }); };
  if ($('#sRuntime')) $('#sRuntime').onchange = async (ev) => { S.state.settings = await api(wl.setSettings, { steamRuntime: ev.target.checked }); renderSettings(); };
  $('#openLog').onclick = () => api(wl.openPath, st.logFile.replace(/[\\/][^\\/]+$/, '')).catch(fail);

  $$('input[name="lm"]').forEach((r) => (r.onchange = async () => {
    try {
      S.state.settings = await api(wl.setSettings, { launchMethod: r.value });
      renderSettings();
    } catch (e) { fail(e); }
  }));
  const copy = $('#copyOpt');
  if (copy) copy.onclick = async () => { await api(wl.copyText, st.steamLaunchOption); toast('Launch option copied. Paste it in Steam → Warhammer III → Properties → Launch options.'); };
  $$('[data-open]').forEach((b) => (b.onclick = () => {
    const p = b.dataset.open === 'backupDir' ? st.backupDir : b.dataset.open === 'configDir' ? st.configDir : inst[b.dataset.open];
    api(wl.openPath, p).catch(fail);
  }));
  $('#saveOverrides').onclick = async () => {
    try {
      S.state.settings = await api(wl.setSettings, { steamRoot: $('#ovSteam').value.trim(), gameDir: $('#ovGame').value.trim() });
      await rescan();
    } catch (e) { fail(e); }
  };
  $('#wsToggle').onchange = async (ev) => {
    S.state.settings = await api(wl.setSettings, { checkWorkshop: ev.target.checked });
  };
  $('#wsRefresh').onclick = async () => {
    try {
      const st2 = await api(wl.refreshWorkshop);
      applyState(st2, { keepEntries: true });
      toast('Workshop data refreshed.');
    } catch (e) { fail(e); }
  };
}

// ---------- history & saves ----------
const fmtBytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

async function renderHistory() {
  let versions = [];
  let sv = null;
  try {
    [versions, sv] = await Promise.all([api(wl.listHistory), api(wl.listSaves)]);
  } catch (e) { fail(e); return; }
  if (S.view !== 'history') return;
  // Compare each version with what the active profile would write (enabled mods in effective order).
  const profileList = S.entries.filter((e) => e.enabled && modFor(e)).map((e) => e.pack);
  const diff = (a, b) => {
    const sa = new Set(a.map((x) => x.toLowerCase()));
    const sb = new Set(b.map((x) => x.toLowerCase()));
    const common = a.filter((x) => sb.has(x.toLowerCase())).map((x) => x.toLowerCase());
    const commonB = b.filter((x) => sa.has(x.toLowerCase())).map((x) => x.toLowerCase());
    return { added: b.filter((x) => !sa.has(x.toLowerCase())), removed: a.filter((x) => !sb.has(x.toLowerCase())), reordered: common.join() !== commonB.join() };
  };
  const backups = versions.filter((v) => !v.current);
  $('#historySummary').innerHTML = `
    <div class="stat"><span class="eyebrow">Versions</span><b>${versions.length}</b></div>
    <div class="stat"><span class="eyebrow">Save backups</span><b>${sv ? sv.backups.length : 0}</b></div>`;
  $('#historyCount').textContent = versions.length ? `${versions.length}` : '';
  $('#historyList').innerHTML = versions.length ? versions.map((v) => {
    const d = diff(profileList, v.mods);
    const same = !d.added.length && !d.removed.length && !d.reordered;
    const when = v.current ? v.time : v.replacedAt || v.time;
    const lines = [...d.added.map((p) => `<div class="diffline add">+ ${esc(p)}</div>`), ...d.removed.map((p) => `<div class="diffline rem">− ${esc(p)}</div>`)];
    return `<div class="hist ${v.current ? 'current' : ''}">
      <div class="when">${v.current ? '<b>Current file</b>' : esc(fmtTime(when))}<small>${v.current ? `written ${esc(fmtAgo(v.time))}` : `replaced ${esc(fmtAgo(when))}`} · ${v.count} mods</small></div>
      <div class="chg">
        ${same ? '<span class="muted">Same as your current profile.</span>' : `<span>Compared with profile <b>${esc(S.state.active ? S.state.active.name : '')}</b>: ${d.added.length ? `<span class="diffline add">${d.added.length} more</span>` : ''}${d.added.length && d.removed.length ? ', ' : ''}${d.removed.length ? `<span class="diffline rem">${d.removed.length} fewer</span>` : ''}${(d.added.length || d.removed.length) && d.reordered ? ', ' : ''}${d.reordered ? 'different order' : ''}.</span>`}
        ${lines.length ? `<details><summary class="muted">Show the differences (${lines.length})</summary>${lines.join('')}</details>` : ''}
      </div>
      <div class="acts">
        <button class="btn outline sm" data-hprofile="${esc(v.id)}">Restore as profile</button>
        ${v.current ? '' : `<button class="btn ghost sm" data-hwrite="${esc(v.id)}">Write back to used_mods.txt</button>`}
      </div>
    </div>`;
  }).join('') : '<p class="muted">No versions yet: Warloader3 has not written used_mods.txt.</p>';
  $$('[data-hprofile]').forEach((b) => (b.onclick = async () => {
    if (!(await guardUnsaved())) return;
    try {
      applyState(await api(wl.historyAsProfile, b.dataset.hprofile));
      toast(`Restored as profile <b>${esc(S.state.active.name)}</b>.`);
      showView('mods');
    } catch (e) { fail(e); }
  }));
  $$('[data-hwrite]').forEach((b) => (b.onclick = async () => {
    const ok = await dialog({
      title: 'Write this version <span class="serif">back?</span>',
      body: '<p>used_mods.txt is replaced by this version, exactly as it was. The current file is backed up first. Your profiles do not change.</p>',
      buttons: [{ label: 'Cancel', value: false }, { label: 'Write it back', kind: 'primary', value: true }],
    });
    if (!ok) return;
    try {
      await api(wl.historyWrite, b.dataset.hwrite);
      toast('used_mods.txt written back.');
      renderHistory();
    } catch (e) { fail(e); }
  }));

  // save games
  if (!sv || !sv.dir) {
    $('#savesLede').textContent = 'The game\'s save folder was not found.';
    $('#savesBody').innerHTML = '<div class="row"><button class="btn ghost sm" id="svPick" title="Make a profile with the mods recorded in any save file, also one from another PC">Profile from a save file…</button></div>';
    $('#svPick').onclick = () => profileFromSave(null);
    return;
  }
  $('#savesLede').innerHTML = `A campaign saved with mods that are later switched off often cannot be loaded again. ${S.state.settings.backupSaves ? `Warloader3 copies the <b>${S.state.settings.saveBackupCount}</b> newest saves whenever the game starts with a different mod set, and keeps the last <b>${S.state.settings.saveBackupSets}</b> backups.` : 'Automatic backups are <b>off</b> (Settings → Safety).'} Restoring never overwrites a save: a copy is added next to it.`;
  const newest = sv.saves.slice(0, 5);
  $('#savesBody').innerHTML = `
    <div class="row" style="margin-bottom:12px"><button class="btn outline sm" id="svNow">Back up the newest saves now</button><button class="btn ghost sm" id="svPick" title="Make a profile with the mods recorded in any save file, also one from another PC">Profile from a save file…</button><button class="btn ghost sm" id="svOpen">Open save folder</button><button class="btn ghost sm" id="svOpenB">Open backups</button></div>
    <div class="saveset"><p class="eyebrow">Newest saves</p><div class="files">${newest.map((f) => `<div><span>${esc(f.file)}${saveModsLine(f.fileMods)}${f.session ? `<br><span class="muted">played with ${f.session.bisect ? 'a crash-bisect test set' : f.session.preflight ? 'a pre-flight check' : `profile <b>${esc(f.session.profile || '?')}</b>`} · ${f.session.count} mods · started ${esc(fmtTime(f.session.start))}</span>` : ''}</span><span class="muted" style="text-align:right">${esc(fmtAgo(f.mtime))} · ${fmtBytes(f.size)}<br><button class="btn ghost sm" data-continue="${esc(f.file)}" title="Start the game straight into this save">Continue this save</button>${f.fileMods && f.fileMods.count ? `<button class="btn ghost sm" data-saveprof="${esc(f.file)}" title="Make a profile with exactly the mods this save records, in its load order">Profile from these mods</button>` : f.session ? `<button class="btn ghost sm" data-sesprof="${f.session.id}" title="Make a profile with exactly the mods of that session">Profile from these mods</button>` : ''}</span></div>`).join('') || '<span class="muted">none</span>'}</div>
    <p class="muted" style="margin-top:8px;font-size:12px">Every save records the mods it was played with, also saves made without Warloader3. Saves made in a game started from Warloader3 also show the profile.</p></div>
    ${sv.backups.map((b) => `<div class="saveset">
      <p class="eyebrow">Backup · ${esc(fmtTime(b.time))} · ${esc(b.reason || '')}${b.profile ? ` · profile ${esc(b.profile)}` : ''} · ${fmtBytes(b.bytes)}</p>
      <div class="files">${b.files.map((f) => `<div><span>${esc(f.file)}${saveModsLine(f.fileMods)}</span><span>${f.fileMods && f.fileMods.count ? `<button class="btn ghost sm" data-bsaveprof="${esc(b.id)}" data-file="${esc(f.file)}" title="Make a profile with exactly the mods this save records">Profile from these mods</button>` : ''}<button class="btn ghost sm" data-restore="${esc(b.id)}" data-file="${esc(f.file)}">Restore</button></span></div>`).join('')}</div>
    </div>`).join('')}`;
  $('#svNow').onclick = async () => {
    try {
      const r = await api(wl.backupSavesNow);
      toast(r.skipped ? 'The newest saves are already backed up.' : `Backed up ${r.set.files.length} saves.`);
      renderHistory();
    } catch (e) { fail(e); }
  };
  $$('[data-sesprof]').forEach((b) => (b.onclick = async () => {
    if (!(await guardUnsaved())) return;
    try {
      applyState(await api(wl.sessionProfile, Number(b.dataset.sesprof)));
      toast(`Profile <b>${esc(S.state.active.name)}</b> has the mods this save was played with.`);
      showView('mods');
    } catch (e) { fail(e); }
  }));
  $$('[data-saveprof]').forEach((b) => (b.onclick = () => profileFromSave({ file: b.dataset.saveprof })));
  $$('[data-bsaveprof]').forEach((b) => (b.onclick = () => profileFromSave({ backup: b.dataset.bsaveprof, file: b.dataset.file })));
  $('#svPick').onclick = () => profileFromSave(null);
  $$('[data-continue]').forEach((b) => (b.onclick = () => continueCampaign(b.dataset.continue)));
  $('#svOpen').onclick = () => api(wl.openPath, sv.dir).catch(fail);
  $('#svOpenB').onclick = () => api(wl.openPath, sv.backupDir).catch(fail);
  $$('[data-restore]').forEach((b) => (b.onclick = async () => {
    try {
      const r = await api(wl.restoreSave, b.dataset.restore, b.dataset.file);
      toast(`Restored as <span class="mono">${esc(r.file)}</span> in the save folder.`);
      renderHistory();
    } catch (e) { fail(e); }
  }));
}

// ---------- launch / write ----------
async function confirmWrite(preview, launching, pf = null) {
  const parts = [];
  parts.push(`<p>${launching ? 'Warloader3 writes the mod list and starts the game.' : 'Warloader3 writes the mod list.'} <span class="mono">${esc(preview.path)}</span> gets <b>${preview.count}</b> mods. The previous file is backed up first.</p>`);
  if (preview.skipped.length) {
    parts.push(`<p style="color:var(--warn)">${preview.skipped.length} enabled pack${preview.skipped.length > 1 ? 's are' : ' is'} missing or unreadable and will be left out (a missing pack in the list crashes the game):</p><ul>${preview.skipped.map((p) => `<li class="diffline rem">${esc(p)}</li>`).join('')}</ul>`);
  }
  if (preview.externalChange) parts.push('<p style="color:var(--warn)">The current file was changed by another program since Warloader3 last wrote it (CA\'s launcher or another mod manager).</p>');
  if (preview.added.length || preview.removed.length) {
    parts.push(`<ul>${preview.added.map((p) => `<li class="diffline add">+ ${esc(p)}</li>`).join('')}${preview.removed.map((p) => `<li class="diffline rem">− ${esc(p)}</li>`).join('')}</ul>`);
  } else if (preview.unchanged) parts.push('<p class="muted">The file is already up to date.</p>');
  else if (preview.orderChanged) parts.push('<p class="muted">Same mods, new load order.</p>');
  const errors = (S.analysis && S.analysis.counts.error) || 0;
  if (errors) parts.push(`<p style="color:var(--err)">${errors} error${errors > 1 ? 's' : ''} in the Issues list. The game may crash.</p>`);
  if (launching) parts.push(preflightLine(pf));
  return dialog({
    title: launching ? 'Launch Warhammer <span class="serif">III</span>' : 'Write <span class="serif">used_mods.txt</span>',
    body: parts.join(''),
    buttons: [
      { label: 'Cancel', value: null },
      ...(launching ? [{ label: 'Only write the file', kind: 'ghost', value: 'write' }] : []),
      ...(launching && !(pf && pf.current && pf.state === 'passed') ? [{ label: 'Pre-flight check', kind: 'outline', value: 'preflight' }] : []),
      { label: launching ? 'Write &amp; launch <span class="arrow">↗</span>' : 'Write file', kind: 'primary', value: launching ? 'launch' : 'write' },
    ],
  });
}

function preflightLine(pf) {
  if (!pf || !pf.current) return '<p class="muted">This mod set has not had a <b>pre-flight check</b> yet: a short start until the main menu, closed again by Warloader3, to catch start-up crashes before you load a campaign.</p>';
  if (pf.state === 'unsure') return `<p><span class="pf">Pre-flight unclear</span><span class="muted">${esc(fmtAgo(pf.time))}: ${esc(pf.how)}.</span></p>`;
  return pf.state === 'passed'
    ? `<p><span class="pf passed">Pre-flight passed</span><span class="muted">${esc(fmtAgo(pf.time))}: ${esc(pf.how)}.</span></p>`
    : `<p><span class="pf failed">Pre-flight failed</span><span class="muted">${esc(fmtAgo(pf.time))}: ${esc(pf.how)}${pf.crash ? `, ${esc(pf.crash.kind || '')}` : ''}.</span></p>`;
}

function launchToast(r, what = '') {
  const l = r.launch;
  const extra = [
    l.savesBackup ? `${l.savesBackup.files} save${l.savesBackup.files > 1 ? 's' : ''} backed up first.` : '',
    l.steamStarted ? 'Steam was started for it.' : '',
  ].filter(Boolean).join(' ');
  toast(l.dryRun
    ? `Dry run: would start <span class="mono">${esc([l.cmd, ...l.args].join(' '))}</span> ${extra}`
    : `Starting Warhammer III${what} with <b>${r.written.count}</b> mods. ${extra} ${l.notes.map(esc).join(' ')}`);
}

/** Pre-flight check: start the game with this mod set until the main menu, then close it again. */
async function preflight() {
  try {
    if (!(await bisectGuard())) return;
    const name = S.state.active && S.state.active.name;
    await api(wl.saveProfile, name, S.entries, { autoSort: S.autoSort });
    S.state.active.autoSort = S.autoSort;
    const r = await api(wl.preflight, name, S.entries);
    markSaved();
    noteWritten(r.written);
    if (r.launch.dryRun && !r.launch.pid) return launchToast(r, ' for a pre-flight check');
    toast(`Pre-flight check: starting Warhammer III with <b>${r.written.count}</b> mods. Warloader3 closes it again once the main menu is up; you do not need to do anything.`);
  } catch (e) { fail(e); }
}

async function bisectGuard() {
  const b = S.state.bisect;
  if (!b || b.phase === 'done') return true;
  const go = await dialog({
    title: 'Crash bisect <span class="serif">running</span>',
    body: '<p>A crash bisect is in progress. A normal launch writes your full profile to used_mods.txt. Use <b>Launch test</b> on the Crash hunt page to continue the bisect.</p>',
    buttons: [{ label: 'Cancel', value: null }, { label: 'Go to Crash hunt', kind: 'outline', value: 'hunt' }, { label: 'Launch normally', kind: 'primary', value: 'go' }],
  });
  if (go === 'hunt') showView('crash');
  return go === 'go';
}

/** One muted line under a save: how many mods it records and with which game version. */
function saveModsLine(fm) {
  if (!fm) return '';
  if (fm.error) return `<br><span class="muted" title="${esc(fm.error)}">mod list unreadable</span>`;
  return `<br><span class="muted">${fm.count ? `${fm.count} mod${fm.count === 1 ? '' : 's'} recorded in the save` : 'played without mods'}${fm.gameVersion ? ` · ${esc(fm.gameVersion)}` : ''}</span>`;
}

/**
 * New active profile with the mods a save records itself, in its load order.
 * `where`: { file } for a save in the game's folder, { backup, file } for a backed-up save, null to pick a file.
 * Returns true when the profile is ready, 'missing' when it was made but mods are not installed, false otherwise.
 */
async function profileFromSave(where = null) {
  if (!(await guardUnsaved())) return false;
  try {
    const r = await api(wl.saveAsProfile, where);
    if (!r) return false;
    applyState(r.state);
    showView('mods');
    if (!r.missing.length) {
      toast(`Profile <b>${esc(r.name)}</b> has the mods this save was played with, in its load order.`);
      return true;
    }
    await dialog({
      title: 'Profile made, but <span class="serif">mods are missing</span>',
      body: `<p>Profile <b>${esc(r.name)}</b> has the mods this save was played with. ${r.missing.length} of them ${r.missing.length > 1 ? 'are' : 'is'} not installed. They stay in the profile but are left out of used_mods.txt until you subscribe to them; the campaign probably will not load without them.</p>
        ${missingListHtml(r.missing)}`,
      buttons: [{ label: 'Close', kind: 'primary', value: null }],
    });
    return 'missing';
  } catch (e) { fail(e); return false; }
}

/** Continue campaign: start straight into a save (the newest unless `file` is given). */
async function continueCampaign(file = null) {
  try {
    const info = await api(wl.continueInfo, S.entries, file);
    if (!info) { toast('No campaign saves found.', 'error'); return; }
    const d = info.diff;
    const fromTest = info.session && info.session.test;
    const risky = fromTest || (d && (d.added.length || d.removed.length));
    const parts = [`<p>Load <span class="mono">${esc(info.save.file)}</span><br><span class="muted">saved ${esc(fmtAgo(info.save.mtime))} · ${fmtBytes(info.save.size)}</span></p>`];
    const rec = info.fromSave;
    const playedWith = info.session && info.session.count ? `Profile <b>${esc(info.session.profile || '?')}</b> · ${info.session.count} mods` : rec ? `The save records ${rec.count} mods${rec.gameVersion ? ` (${esc(rec.gameVersion)})` : ''}` : '';
    if (!info.session && !rec) parts.push('<p class="muted">The mods this save was played with could not be read from it.</p>');
    else if (fromTest) parts.push(`<div class="banner warn"><b>This save was made during a ${fromTest === 'bisect' ? 'crash-bisect test' : 'pre-flight check'}</b>, with a reduced set of ${info.session.count} mods. Loading it with your full profile can fail or damage the campaign. Continue an older save from <a href="#" data-goto="history">History &amp; saves</a> instead.</div>`);
    else if (!risky) parts.push(`<p>${playedWith}: the same mods as now${d.reordered ? ', in another load order' : ''}.</p>`);
    else {
      const lines = [...d.removed.map((p) => `<div class="diffline rem">− ${esc(p)}</div>`), ...d.added.map((p) => `<div class="diffline add">+ ${esc(p)}</div>`)];
      parts.push(`<div class="banner warn"><b>This save was played with other mods.</b> ${playedWith}. ${d.removed.length ? `${d.removed.length} of them are not enabled now; a campaign often cannot load without them.` : ''}${d.added.length ? ` ${d.added.length} mods are new.` : ''}</div><details><summary class="muted">Show the differences (${lines.length})</summary>${lines.join('')}</details>`);
    }
    parts.push(preflightLine(await api(wl.preflightStatus, S.entries).catch(() => null)));
    const choice = await dialog({
      title: 'Continue <span class="serif">campaign</span>',
      body: parts.join(''),
      buttons: [
        { label: 'Cancel', value: null },
        ...(risky && !fromTest ? [{ label: "Use the save's mods", kind: 'outline', value: 'switch' }] : []),
        { label: risky ? 'Continue anyway' : 'Continue <span class="arrow">↗</span>', kind: risky ? 'danger' : 'primary', value: 'go' },
      ],
    });
    if (!choice) return;
    if (!(await bisectGuard())) return;
    if (choice === 'switch') {
      if (rec) {
        // The save's own record is exact, also for saves made outside Warloader3. With mods missing the
        // campaign would not load, so the launch stops after the dialog that lists them.
        if ((await profileFromSave({ file: info.save.file })) !== true) return;
      } else {
        if (!(await guardUnsaved())) return;
        applyState(await api(wl.sessionProfile, info.session.id));
        toast(`Switched to profile <b>${esc(S.state.active.name)}</b> with the save's mods.`);
      }
    }
    const name = S.state.active && S.state.active.name;
    await api(wl.saveProfile, name, S.entries, { autoSort: S.autoSort });
    S.state.active.autoSort = S.autoSort;
    const r = await api(wl.launch, name, S.entries, { save: info.save.file });
    markSaved();
    noteWritten(r.written);
    launchToast(r, ` into <span class="mono">${esc(info.save.file)}</span>`);
  } catch (e) { fail(e); }
}

async function launch() {
  try {
    if (!(await bisectGuard())) return;
    const preview = await api(wl.previewUsedMods, S.entries);
    const pf = await api(wl.preflightStatus, S.entries).catch(() => null);
    const choice = await confirmWrite(preview, true, pf);
    if (!choice) return;
    if (choice === 'preflight') return preflight();
    const name = S.state.active && S.state.active.name;
    await api(wl.saveProfile, name, S.entries, { autoSort: S.autoSort });
    S.state.active.autoSort = S.autoSort;
    if (choice === 'write') {
      const r = await api(wl.writeUsedMods, name, S.entries);
      markSaved();
      noteWritten(r);
      toast(`Wrote <b>${r.count}</b> mods to used_mods.txt${r.backup ? ' (backup kept)' : ''}.`);
      return;
    }
    const r = await api(wl.launch, name, S.entries);
    markSaved();
    noteWritten(r.written);
    launchToast(r);
  } catch (e) {
    fail(e);
  }
}

/** Keep the sidebar's used_mods.txt count in step after Warloader3 wrote the file. */
function noteWritten(written) {
  if (!written || !S.state.usedMods) return;
  S.state.usedMods.exists = true;
  S.state.usedMods.count = written.count;
  renderSidebarFoot();
}

function markSaved() {
  S.saved = snapshot(S.entries, S.autoSort);
  S.entries.forEach((e) => delete e.isNew);
  renderTopStatus();
  renderMods();
}

async function saveProfile() {
  try {
    const name = S.state.active.name;
    await api(wl.saveProfile, name, S.entries, { autoSort: S.autoSort });
    S.state.active.autoSort = S.autoSort;
    markSaved();
    toast(`Profile <b>${esc(name)}</b> saved.`);
  } catch (e) { fail(e); }
}

// ---------- profiles menu ----------
async function guardUnsaved() {
  if (!isDirty()) return true;
  const r = await dialog({
    title: 'Unsaved <span class="serif">changes</span>',
    body: `<p>The profile <b>${esc(S.state.active.name)}</b> has changes that are not saved.</p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Discard', kind: 'outline', value: 'discard' }, { label: 'Save', kind: 'primary', value: 'save' }],
  });
  if (!r) return false;
  if (r === 'save') await saveProfile();
  return true;
}

async function profileAction(act) {
  const active = S.state.active && S.state.active.name;
  try {
    if (act === 'new' || act === 'copy' || act === 'usedmods') {
      if (!(await guardUnsaved())) return;
      const def = act === 'copy' ? `${active} copy` : act === 'usedmods' ? 'From used_mods.txt' : 'New profile';
      const name = await prompt(act === 'copy' ? 'Duplicate profile' : 'New profile', 'Name', def);
      if (!name) return;
      applyState(await api(wl.createProfile, name, act === 'copy' ? 'copy' : act === 'usedmods' ? 'usedmods' : 'empty', act === 'copy' ? S.entries : null));
      toast(`Profile <b>${esc(name)}</b> created.`);
    } else if (act === 'rename') {
      const name = await prompt('Rename profile', 'New name', active);
      if (!name || name === active) return;
      if (isDirty()) await api(wl.saveProfile, active, S.entries, { autoSort: S.autoSort });
      applyState(await api(wl.renameProfile, active, name));
    } else if (act === 'delete') {
      const ok = await dialog({
        title: 'Delete <span class="serif">profile</span>',
        body: `<p>Delete the profile <b>${esc(active)}</b>? Your mods and used_mods.txt are not touched.</p>`,
        buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', kind: 'danger', value: true }],
      });
      if (!ok) return;
      applyState(await api(wl.deleteProfile, active));
    } else if (act === 'export' || act === 'exportAll') {
      const r = await api(wl.exportProfile, active, S.entries, { all: act === 'exportAll' });
      if (r) toast(`Exported ${act === 'exportAll' ? `${r.count} profile${r.count === 1 ? '' : 's'}` : 'the profile'} to <span class="mono">${esc(r.path)}</span>`);
    } else if (act === 'import') {
      if (!(await guardUnsaved())) return;
      const r = await api(wl.importProfile);
      if (!r) return;
      applyState(r.state);
      const missing = r.imported.flatMap((x) => x.missing.map((m) => ({ ...m, profile: x.name })));
      const names = r.imported.map((x) => `<b>${esc(x.name)}</b>`).join(', ');
      if (!missing.length) { toast(`Imported ${names}.`); return; }
      const seen = new Set();
      const uniq = missing.filter((m) => { const k = m.pack ? m.pack.toLowerCase() : `#${m.workshopId}`; return !seen.has(k) && seen.add(k); });
      await dialog({
        title: 'Imported, but <span class="serif">mods are missing</span>',
        body: `<p>Imported ${names}. ${uniq.length} enabled mod${uniq.length > 1 ? 's are' : ' is'} not installed on this PC. They stay in the profile but are left out of used_mods.txt until you subscribe to them.</p>
          ${missingListHtml(uniq)}`,
        buttons: [{ label: 'Close', kind: 'primary', value: null }],
      });
    } else if (act === 'collection') {
      if (!(await guardUnsaved())) return;
      await importCollection();
    }
  } catch (e) { fail(e); }
}

async function importCollection() {
  const input = await dialog({
    title: 'Import a Workshop <span class="serif">collection</span>',
    body: `<p>Paste the link of a Steam Workshop collection (or its id). Warloader3 makes a new profile with its mods: the ones you have are enabled, the others are enabled as soon as Steam has downloaded them.</p>
      <label class="eyebrow" for="dlgInput">Collection link or id</label><input type="text" id="dlgInput" placeholder="https://steamcommunity.com/sharedfiles/filedetails/?id=…" spellcheck="false">
      <p class="muted">Only the collection's id is sent to Steam's public Web API.</p>`,
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Import', kind: 'primary', value: (d) => $('#dlgInput', d).value.trim() || null },
    ],
  });
  if (!input) return;
  const loading = $('#loading');
  $('#loadingLabel').textContent = 'Reading the collection from the Workshop…';
  loading.classList.remove('done');
  loading.hidden = false;
  let r;
  try {
    r = await api(wl.importCollection, input);
  } finally {
    loading.classList.add('done');
    setTimeout(() => (loading.hidden = true), 320);
  }
  applyState(r.state);
  const c = r.collection;
  const parts = [`<p>Profile <b>${esc(r.name)}</b> made from <b>${esc(c.title || `collection ${c.id}`)}</b>: ${c.items} item${c.items === 1 ? '' : 's'}${c.nested ? ` (with ${c.nested} nested collection${c.nested === 1 ? '' : 's'})` : ''}, ${r.installed} pack${r.installed === 1 ? '' : 's'} installed and enabled. Auto-sort puts them in the recommended order.</p>`];
  if (r.missing.length) {
    parts.push(`<p>${r.missing.length} item${r.missing.length === 1 ? ' is' : 's are'} not subscribed. Subscribe to all of them at once on the collection's page in Steam (<i>Subscribe to all</i>), or one by one below. When you come back to Warloader3, it enables every mod Steam has downloaded.</p>${missingListHtml(r.missing)}`);
  }
  if (r.unavailable.length) {
    parts.push(`<p class="muted">Left out: ${r.unavailable.map((u) => `${esc(u.title || u.workshopId)} (${esc(u.reason)})`).join(', ')}.</p>`);
  }
  const open = await dialog({
    title: r.missing.length ? 'Imported, <span class="serif">subscribe to the rest</span>' : 'Collection <span class="serif">imported</span>',
    body: parts.join(''),
    buttons: r.missing.length
      ? [{ label: 'Close', value: null }, { label: 'Open the collection in Steam ↗', kind: 'primary', value: 'steam' }]
      : [{ label: 'Close', kind: 'primary', value: null }],
  });
  if (open === 'steam') await api(wl.openSteamPage, c.id).catch(fail);
}

// ---------- crash hunt ----------
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const fmtDur = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`);
const MODE_HINT = {
  startup: 'Start the game and wait until the main menu is up and stays responsive.',
  campaign: 'Start the game, load your campaign (or start a new one) and play until the point where it used to crash.',
};

const MATCH_TITLE = {
  same: 'Same crash as the one being hunted',
  similar: 'Same exception in the same module, at another spot: probably related',
  different: 'A different crash than the one being hunted',
};

/** The "hunting" line with a selector to change the crash being hunted. */
function targetLine(b) {
  const opts = new Map();
  for (const p of S.patterns || []) if (p.signature) opts.set(p.signature, `${p.label} · ${p.count}×`);
  for (const h of b.history) if (h.crash && h.crash.signature && !opts.has(h.crash.signature)) opts.set(h.crash.signature, h.crash.label);
  if (b.target && !opts.has(b.target.signature)) opts.set(b.target.signature, b.target.label);
  const sel = `<select id="bTargetSel" title="Crash rounds are compared with this crash">
    <option value="">the first crash with a dump in this hunt</option>
    ${[...opts].map(([sig, label]) => `<option value="${esc(sig)}" ${b.target && b.target.signature === sig ? 'selected' : ''}>${esc(label)}</option>`).join('')}
  </select>`;
  return `<div class="target-line"><span>Hunting:</span>${b.target ? `<b>${esc(b.target.label)}</b>${b.target.auto ? `<span class="muted">(from round ${b.target.round})</span>` : ''}` : '<span>any crash; the first crash dump sets the target</span>'}<span class="muted">· change:</span>${sel}</div>`;
}
function wireTarget() {
  const sel = $('#bTargetSel');
  if (!sel) return;
  sel.onchange = async () => {
    try {
      S.state.bisect = await api(wl.bisectSetTarget, sel.value || null);
      renderBisect();
      toast(sel.value ? 'Earlier crash rounds were compared with the new target again.' : 'Crash rounds are no longer compared.');
    } catch (e) { fail(e); }
  };
}

/** Text that compares a round's crash with the hunted one. */
function matchText(p) {
  if (!p || !p.crash) return '';
  if (!p.target) return '<p>This is the first crash dump of the hunt: it becomes the crash being hunted.</p>';
  if (p.match === 'same') return `<p><span class="match same">same crash</span> as the one you are hunting.</p>`;
  if (p.match === 'similar') return `<p><span class="match similar">similar</span>: the same exception in the same module (<b>${esc(p.target.label)}</b>), at another spot. Probably the same problem.</p>`;
  return `<p><span class="match different">different crash</span>. You are hunting <b>${esc(p.target.label)}</b>; this round crashed with <b>${esc(p.crash.label)}</b>. That is probably <b>another problem</b> caused by a mod in this test. Counting it as a crash can lead the hunt to the wrong mod.</p>`;
}

async function loadCrashes(force = false) {
  if (S.crashes && !force) return;
  try {
    [S.crashes, S.patterns] = await Promise.all([api(wl.listCrashes), api(wl.crashPatterns)]);
  } catch (e) { S.crashes = []; S.patterns = []; fail(e); }
}

function recentlyUpdatedBefore(ms) {
  const from = ms / 1000 - 48 * 3600;
  return S.state.mods
    .filter((m) => m.pack && m.timeUpdated && m.timeUpdated >= from && m.timeUpdated <= ms / 1000)
    .map((m) => m.pack);
}

async function renderCrash() {
  await loadCrashes();
  renderBisect();
  const list = S.crashes || [];
  const week = list.filter((c) => Date.now() - c.mtime < 7 * 86400000).length;
  $('#crashSummary').innerHTML = `
    <div class="stat"><span class="eyebrow">Dumps</span><b>${list.length}</b></div>
    <div class="stat"><span class="eyebrow">Last 7 days</span><b style="color:${week ? 'var(--err)' : 'inherit'}">${week}</b></div>`;
  $('#crashCount').textContent = list.length ? `${list.length}` : '';
  const pats = S.patterns || [];
  const b = S.state.bisect;
  const hunted = b && b.target ? b.target.signature : null;
  const patIndex = new Map(pats.map((p, i) => [p.signature, i]));
  const letter = (i) => String.fromCharCode(65 + (i % 26));
  const roundOf = new Map((b ? b.history : []).map((h, i) => [h.crash && h.crash.file, i + 1]).filter(([f]) => f));
  $('#patternCount').textContent = pats.length ? `${pats.length}` : '';
  $('#crashPatterns').innerHTML = pats.length
    ? pats.map((p, i) => `<div class="pattern ${p.signature && p.signature === hunted ? 'hunted' : ''}">
        <div class="count">${p.count}×<small>pattern ${letter(i)} · ${p.count > 1 ? `${esc(fmtAgo(p.first))} – ${esc(fmtAgo(p.last))}` : esc(fmtAgo(p.last))}</small></div>
        <div class="lbl">${esc(p.label)}</div>
        ${p.detail ? `<div class="d">${esc(p.detail)}</div>` : ''}
        ${p.modules.length ? `<div class="mods">Mod libraries loaded: ${p.modules.map((m) => `<b title="${esc(m.name)}">${esc(m.name.length > 34 ? `${m.name.slice(0, 22)}…${m.name.slice(-6)}` : m.name)}</b>${p.count > 1 ? ` <span class="muted">${m.count === p.count ? `in all ${p.count}` : `${m.count} of ${p.count}`}</span>` : ''}`).join(', ')}</div>` : ''}
        ${p.signature ? `<div class="row" style="margin-top:6px">${p.signature === hunted ? '<span class="tag gold">being hunted</span>' : `<button class="btn ghost sm" data-hunt="${esc(p.signature)}">${b && b.phase !== 'done' ? 'Hunt this crash' : 'Start a bisect for this crash'}</button>`}</div>` : ''}
      </div>`).join('')
    : '';
  $('#crashPatterns').querySelectorAll('[data-hunt]').forEach((btn) => {
    btn.onclick = async () => {
      const sig = btn.dataset.hunt;
      if (b && b.phase !== 'done') {
        try { S.state.bisect = await api(wl.bisectSetTarget, sig); } catch (e) { return fail(e); }
        toast('Crash rounds are now compared with this crash.');
      } else {
        S.huntSignature = sig;
        if (b) toast('Finish the current bisect result first, then start a new bisect: this crash is preselected.');
      }
      renderCrash();
      $('#bisectPanel').scrollIntoView({ behavior: 'smooth' });
    };
  });
  $('#crashList').innerHTML = list.length
    ? list.map((c) => {
      const upd = recentlyUpdatedBefore(c.mtime);
      const pi = patIndex.get(c.signature);
      const tags = [
        pi != null && pats[pi].count > 1 ? `<span class="tag ${c.signature === hunted ? 'gold' : ''}">pattern ${letter(pi)} · ${pats[pi].count}×</span>` : '',
        roundOf.has(c.file) ? `<span class="tag gold">bisect round ${roundOf.get(c.file)}</span>` : '',
      ].join('');
      return `<div class="crash-item">
        <div class="when">${esc(fmtTime(c.mtime))}<br><span class="muted">${esc(fmtAgo(c.mtime))}</span></div>
        <div>
          <div class="what">${esc(c.kind)}${c.where ? ` <span class="mono muted">at ${esc(c.where)}</span>` : ''}</div>
          ${c.detail ? `<div class="d">${esc(c.detail)}</div>` : ''}
          ${c.foreignModules && c.foreignModules.length ? `<div class="mods">Mod libraries loaded: <b>${c.foreignModules.map(esc).join(', ')}</b></div>` : ''}
          ${upd.length ? `<div class="mods">Updated in the 48 h before: <b>${upd.slice(0, 8).map(esc).join(', ')}${upd.length > 8 ? ` +${upd.length - 8}` : ''}</b></div>` : ''}
          ${tags ? `<div class="tags">${tags}</div>` : ''}
        </div>
      </div>`;
    }).join('')
    : '<div class="ok-banner"><h2>No crash <span class="serif">reports.</span></h2><p>The game has not written any crash dumps.</p></div>';
}

function bisectMeter(b) {
  const total = b.totalCount || 1;
  const cleared = (b.clearedCount / total) * 100;
  const suspect = (b.suspectCount / total) * 100;
  return `<div class="meter" title="${b.clearedCount} cleared · ${b.suspectCount} suspects"><div class="cleared" style="width:${cleared}%"></div><div class="suspect" style="left:${cleared}%;width:${suspect}%"></div></div>`;
}

function renderBisect() {
  const b = S.state.bisect;
  const panel = $('#bisectPanel');
  const badge = $('#navCrashBadge');
  badge.className = 'badge';
  badge.textContent = '';
  if (b && b.phase !== 'done') { badge.textContent = '●'; badge.classList.add('warn'); }

  if (!b) {
    const enabled = S.entries.filter((e) => e.enabled && modFor(e)).length;
    panel.innerHTML = `<div class="bisect">
      <p class="eyebrow">Crash bisect</p>
      <h2>Which mod <span class="serif">crashes</span> the game?</h2>
      <p>Warloader3 switches half of the suspects off, you start the game and say whether it crashed. After about ${Math.ceil(Math.log2(Math.max(2, enabled))) + 2} launches the culprit is left. Mods that depend on each other (declared dependencies, patches and their base mod) are always tested together, because switching off half a pair crashes the game by itself.</p>
      <p>Each round writes a reduced <span class="mono">used_mods.txt</span>. Your profile <b>${esc(S.state.active ? S.state.active.name : '')}</b> (${enabled} enabled mods) is not changed; at the end you choose whether to write it back.</p>
      <div class="opts">
        <label class="check"><input type="radio" name="bmode" value="startup" checked> Crash at start-up / main menu</label>
        <label class="check"><input type="radio" name="bmode" value="campaign"> Crash while loading or playing the campaign</label>
      </div>
      <label class="check"><input type="checkbox" id="bVanilla" checked> First check that the game works without any mods (one extra launch)</label>
      ${S.updates && S.updates.enabledUpdated.length ? `<label class="check"><input type="checkbox" id="bFocus" ${S.huntFocus ? 'checked' : ''}> Only suspect the <b>${S.updates.enabledUpdated.length}</b> mod${S.updates.enabledUpdated.length > 1 ? 's' : ''} updated since you last played (${esc(fmtTime(S.updates.since))}). The others stay enabled in every test. Fewer launches, but if none of them is the cause the hunt ends without a culprit.</label>` : ''}
      ${startTargetPicker()}
      <div class="row"><button class="btn primary" id="bStart" ${S.state.ready && enabled > 1 ? '' : 'disabled title="Needs the game and at least two enabled mods"'}>Start crash bisect <span class="arrow">↗</span></button></div>
    </div>`;
    $('#bStart').onclick = startBisect;
    return;
  }

  const history = b.history.length
    ? `<ul class="steps">${b.history.map((h, i) => `<li><span>Round ${i + 1}</span><span>${h.kind === 'vanilla' ? 'No mods' : h.kind === 'verify' ? `Everything except the suspect (${h.tested} mods)` : h.kind === 'narrow' ? `Inside the group: ${h.tested} mods enabled` : h.kind === 'alone' ? `Only the suspect (${h.tested} mod${h.tested === 1 ? '' : 's'})` : h.kind === 'partner' ? `Suspect + possible partners (${h.tested} mods)` : h.kind === 'pairConfirm' ? `Only the pair (${h.tested} mods)` : h.kind === 'partnerNarrow' ? `Suspect + part of the partner's group (${h.tested} mods)` : `${h.tested} mods enabled`}${h.crash ? ` <span class="muted">· ${esc(h.crash.label || h.crash.kind)}</span>${h.match ? ` <span class="match ${h.match}" title="${MATCH_TITLE[h.match]}">${h.adopted ? 'target' : h.match === 'different' ? 'other crash' : h.match}</span>` : ''}` : ''}</span><span class="${h.outcome}">${h.outcome === 'crash' ? 'Crashed' : 'Worked'}</span></li>`).join('')}</ul>`
    : '';

  if (b.phase === 'done') {
    const r = b.result || {};
    const culprit = b.culpritPacks || [];
    const off = b.disablePacks || [];
    const titled = (p) => `${esc(p)}${S.mods.get(keyOf(p)) && S.mods.get(keyOf(p)).title ? ` <span class="muted">· ${esc(S.mods.get(keyOf(p)).title)}</span>` : ''}`;
    const heading = {
      found: culprit.length > 1 ? 'Found the <span class="serif">regiment.</span>' : 'Found the <span class="serif">traitor.</span>',
      member: 'Found the <span class="serif">traitor.</span>',
      pair: 'Found the <span class="serif">pair.</span>',
      vanilla: 'Not a <span class="serif">mod.</span>',
      unsure: 'A <span class="serif">suspect,</span> not the only one.',
    }[r.kind] || 'No single <span class="serif">culprit.</span>';
    let body = '';
    const list = (packs) => `<div class="packlist">${packs.map(titled).join('<br>')}</div>`;
    const partnerHint = b.canPartner
      ? `<p>Does it crash on its own, or only together with another mod? <b>Test it alone</b> starts only ${culprit.length > 1 ? 'these mods' : 'this mod'} and what ${culprit.length > 1 ? 'they need' : 'it needs'}. If that works, the next rounds look for the mod it crashes with, in about ${Math.ceil(Math.log2(Math.max(2, b.clusters.length))) + 1} more launches.</p>`
      : '';
    if (r.kind === 'pair') {
      const c = r.culprit;
      const pt = r.partner;
      body = `<div><p class="eyebrow">This mod${c.main.length > 1 ? ' group' : ''}</p>${list(c.main)}</div>
        <div><p class="eyebrow">crashes together with</p>${list(pt.main)}</div>
        ${pt.group ? `<p class="muted">The partner is part of a group: ${pt.group.map(esc).join(', ')}.</p>` : ''}
        <p>Keep one of the two: disable the other below. A compatibility patch from either author may also exist.</p>`;
    } else if (r.kind === 'inconclusive' && r.culprit) {
      body = `<div><p class="eyebrow">Tested together</p>${list([...r.culprit.main, ...r.partner.main])}</div>`;
    } else if (r.kind === 'member') {
      body = `<div><p class="eyebrow">The mod</p><div class="packlist">${titled(r.member)}</div></div>
        ${r.needs && r.needs.length ? `<div><p class="eyebrow">It needs (these work fine on their own)</p><div class="packlist">${r.needs.map(titled).join('<br>')}</div></div>` : ''}
        ${r.dependents && r.dependents.length ? `<div><p class="eyebrow">Mods that need it (they are switched off with it, or they would crash the game too)</p><div class="packlist">${r.dependents.map(titled).join('<br>')}</div></div>` : ''}
        ${partnerHint}`;
    } else if (culprit.length) {
      body = `<div><p class="eyebrow">${culprit.length > 1 ? `These ${culprit.length} mods belong together (dependencies / patches)` : 'The mod'}</p><div class="packlist">${culprit.map(titled).join('<br>')}</div></div>
        ${b.canNarrow ? '' : partnerHint}
        ${b.canNarrow ? `<p>The bisect stops at groups, because switching off part of a group can crash the game by itself. <b>Narrow down</b> tests the group mod by mod in dependency order (every mod together with what it needs) and finds the one that causes the crash in about ${b.narrowSteps} more launch${b.narrowSteps === 1 ? '' : 'es'}.</p>` : ''}`;
    }
    panel.innerHTML = `<div class="bisect">
      <p class="eyebrow">Crash bisect · finished after ${b.history.length} launch${b.history.length === 1 ? '' : 'es'}</p>
      <div class="result ${['found', 'member', 'pair'].includes(r.kind) ? 'found' : ''}">
        <h2>${heading}</h2>
        <p>${esc(r.reason || '')}</p>
      </div>
      ${body}
      ${b.differentRounds && b.differentRounds.length ? `<div class="banner warn"><b>Round${b.differentRounds.length > 1 ? 's' : ''} ${b.differentRounds.join(', ')} crashed differently</b> from the crash being hunted (${esc(b.target ? b.target.label : '')}) and ${b.differentRounds.length > 1 ? 'were' : 'was'} counted as ${b.differentRounds.map((i) => b.history[i - 1].outcome === 'crash' ? 'crash' : 'worked').join(', ')}. If the result looks wrong, undo to that round, or change the target below and check the comparison again.</div>` : ''}
      ${b.target ? targetLine(b) : ''}
      <div class="row">
        ${b.canNarrow ? `<button class="btn primary" id="bNarrow">Narrow down within this group <span class="arrow">↗</span></button>` : ''}
        ${b.canPartner && !b.canNarrow ? '<button class="btn primary" id="bPartner">Test it alone <span class="arrow">↗</span></button>' : ''}
        ${off.length ? `<button class="btn ${b.canNarrow || b.canPartner ? 'outline' : 'primary'}" id="bDisable">Disable ${off.length > 1 ? `${off.length} mods` : 'it'} in profile</button>` : ''}
        ${b.disableChoices ? `<button class="btn outline" data-disable="culprit">Disable ${esc(shortList(b.disableChoices.culprit))}</button><button class="btn outline" data-disable="partner">Disable ${esc(shortList(b.disableChoices.partner))}</button>` : ''}
        ${b.partner ? '<button class="btn ghost" id="bBackPartner" title="Show the result before the partner search">Back to the earlier result</button>'
          : r.kind === 'member' ? '<button class="btn ghost" id="bBackGroup" title="Show the whole group again">Back to the group result</button>' : ''}
      </div>
      <div class="row">
        <button class="btn outline" id="bFinishRestore">Finish and write my profile to used_mods.txt</button>
        <button class="btn ghost" id="bFinish">Finish without writing</button>
        <button class="btn ghost" id="bUndo">Undo last answer</button>
      </div>
      ${history}
    </div>`;
    const d = $('#bDisable');
    if (d) d.onclick = async () => {
      try {
        const st = await api(wl.bisectDisableCulprit);
        applyState(st);
        toast(`Disabled ${off.length} mod${off.length > 1 ? 's' : ''} in <b>${esc(b.profile)}</b>.`);
      } catch (e) { fail(e); }
    };
    wireTarget();
    panel.querySelectorAll('[data-disable]').forEach((btn) => {
      btn.onclick = async () => {
        const packs = b.disableChoices[btn.dataset.disable];
        try {
          applyState(await api(wl.bisectDisableCulprit, btn.dataset.disable));
          toast(`Disabled ${packs.length} mod${packs.length > 1 ? 's' : ''} in <b>${esc(b.profile)}</b>.`);
        } catch (e) { fail(e); }
      };
    });
    const pb = $('#bPartner');
    if (pb) pb.onclick = async () => {
      try { S.state.bisect = await api(wl.bisectPartner); renderBisect(); } catch (e) { fail(e); }
    };
    const bp = $('#bBackPartner');
    if (bp) bp.onclick = async () => {
      try { S.state.bisect = await api(wl.bisectCancelPartner); renderBisect(); } catch (e) { fail(e); }
    };
    const n = $('#bNarrow');
    if (n) n.onclick = async () => {
      try {
        S.state.bisect = await api(wl.bisectNarrow);
        renderBisect();
      } catch (e) { fail(e); }
    };
    const bg = $('#bBackGroup');
    if (bg) bg.onclick = async () => {
      try {
        S.state.bisect = await api(wl.bisectCancelNarrow);
        renderBisect();
      } catch (e) { fail(e); }
    };
    $('#bFinishRestore').onclick = () => stopBisect(true);
    $('#bFinish').onclick = () => stopBisect(false);
    $('#bUndo').onclick = bisectUndo;
    return;
  }

  if (b.phase === 'narrow') return renderNarrow(b, panel, history);
  if (b.phase === 'partner') return renderPartner(b, panel, history);

  const step = b.step || {};
  const round = b.history.length + 1;
  const what = step.kind === 'vanilla'
    ? 'This round starts the game <b>without any mods</b>, to rule out Proton, drivers and the game files.'
    : step.kind === 'verify'
      ? `One suspect group is left. This round enables <b>everything except that group</b> (${b.testPacks.length} mods) to confirm it.`
      : `This round enables <b>${b.testPacks.length}</b> of your ${b.totalCount} mods: the ${b.clearedCount} already cleared plus half of the ${b.suspectCount} suspects.`;
  panel.innerHTML = `<div class="bisect">
    <p class="eyebrow">Crash bisect · round ${round} · about ${b.stepsLeft} launch${b.stepsLeft === 1 ? '' : 'es'} to go</p>
    <h2>${b.suspectCount} <span class="serif">suspects</span> left.</h2>
    ${bisectMeter(b)}
    ${targetLine(b)}
    <p>${what} ${esc(MODE_HINT[b.mode] || '')}</p>
    <details><summary class="muted" style="cursor:pointer">Mods in this test (${b.testPacks.length})</summary><div class="packlist">${b.testPacks.map(esc).join('<br>') || '<span class="muted">none</span>'}</div></details>
    <div class="row">
      <button class="btn primary" id="bLaunch">Launch test ${round} <span class="arrow">↗</span></button>
      <button class="btn ghost" id="bWrite" title="Write the reduced used_mods.txt and start the game yourself">Only write used_mods.txt</button>
    </div>
    <div class="row">
      <span class="muted">Then tell Warloader3 what happened:</span>
      <button class="btn danger" id="bCrash">It crashed</button>
      <button class="btn outline" id="bOk">It worked</button>
      <button class="btn ghost" id="bUndo" ${b.history.length ? '' : 'disabled'}>Undo last answer</button>
      <button class="btn ghost" id="bStop">Stop bisect</button>
    </div>
    ${history}
  </div>`;
  wireRunning(b, round);
}

function wireRunning(b, round) {
  wireTarget();
  $('#bLaunch').onclick = bisectLaunch;
  $('#bWrite').onclick = async () => {
    try {
      const r = await api(wl.bisectWrite);
      toast(`Wrote ${r.written.count} mods to used_mods.txt for round ${round}. Start the game, then answer below.`);
    } catch (e) { fail(e); }
  };
  $('#bCrash').onclick = () => bisectRecord('crash');
  $('#bOk').onclick = () => bisectRecord('ok');
  $('#bUndo').onclick = bisectUndo;
  $('#bStop').onclick = async () => {
    const r = await dialog({
      title: 'Stop the <span class="serif">bisect?</span>',
      body: '<p>The progress is discarded. Write your full profile back to used_mods.txt?</p>',
      buttons: [{ label: 'Cancel', value: null }, { label: 'Stop, leave the file', kind: 'outline', value: 'leave' }, { label: 'Stop and write profile', kind: 'primary', value: 'restore' }],
    });
    if (r) stopBisect(r === 'restore');
  };
}

function shortList(packs) {
  if (!packs || !packs.length) return '';
  const name = (p) => { const m = S.mods.get(keyOf(p)); return (m && m.title) || p; };
  return packs.length === 1 ? name(packs[0]) : `${name(packs[0])} + ${packs.length - 1} more`;
}

function renderPartner(b, panel, history) {
  const p = b.partner;
  const step = b.step || {};
  const round = b.history.length + 1;
  const units = p.units.length;
  const left = p.stage === 'alone' ? units : p.stage === 'pnarrow' ? 1 : p.candidates.length;
  let h2;
  let what;
  if (p.stage === 'alone') {
    h2 = 'Only the <span class="serif">suspect.</span>';
    what = `This round starts the game with <b>only the suspect</b> and what it needs (${b.testPacks.length} mod${b.testPacks.length === 1 ? '' : 's'}), nothing else. Crashes: it is the cause on its own. Works: it only crashes together with another mod, and the next rounds look for that one.`;
  } else if (p.stage === 'confirm') {
    h2 = 'One <span class="serif">partner</span> left.';
    what = `This round starts <b>only the two</b> (${b.testPacks.length} mods with what they need) to confirm the pair.`;
  } else if (p.stage === 'pnarrow') {
    const g = p.pn;
    h2 = `The partner is in a group of <span class="serif">${g.order.length}.</span>`;
    what = `This round starts the suspect with the <b>first ${step.mid} of the ${g.order.length}</b> mods of that group, in dependency order (${b.testPacks.length} mods in total).`;
  } else {
    h2 = `${b.partnerCandidates} possible <span class="serif">partners</span> left.`;
    what = `This round starts the suspect together with <b>half of the possible partners</b> (${b.testPacks.length} mods in total). Mods that already worked together with the suspect are skipped.`;
  }
  panel.innerHTML = `<div class="bisect">
    <p class="eyebrow">Partner search · round ${round} · about ${b.stepsLeft} launch${b.stepsLeft === 1 ? '' : 'es'} to go</p>
    <h2>${h2}</h2>
    ${targetLine(b)}
    <div class="meter"><div class="cleared" style="width:${((units - left) / Math.max(1, units)) * 100}%"></div><div class="suspect" style="left:${((units - left) / Math.max(1, units)) * 100}%;width:${(left / Math.max(1, units)) * 100}%"></div></div>
    <p>${what} ${esc(MODE_HINT[b.mode] || '')}</p>
    <div><p class="eyebrow">The suspect</p><div class="packlist">${p.culprit.main.map(esc).join('<br>')}</div></div>
    <details><summary class="muted" style="cursor:pointer">Mods in this test (${b.testPacks.length})</summary><div class="packlist">${b.testPacks.map(esc).join('<br>')}</div></details>
    <div class="row">
      <button class="btn primary" id="bLaunch">Launch test ${round} <span class="arrow">↗</span></button>
      <button class="btn ghost" id="bWrite" title="Write the reduced used_mods.txt and start the game yourself">Only write used_mods.txt</button>
    </div>
    <div class="row">
      <span class="muted">Then tell Warloader3 what happened:</span>
      <button class="btn danger" id="bCrash">It crashed</button>
      <button class="btn outline" id="bOk">It worked</button>
      <button class="btn ghost" id="bUndo">${p.stage === 'alone' ? 'Back to the earlier result' : 'Undo last answer'}</button>
      <button class="btn ghost" id="bStop">Stop bisect</button>
    </div>
    ${history}
  </div>`;
  wireRunning(b, round);
}

function renderNarrow(b, panel, history) {
  const n = b.narrow;
  const step = b.step || {};
  const round = b.history.length + 1;
  const total = n.order.length;
  const status = (i) => {
    if (i < n.lo) return '<span class="ok">works</span>';
    if (i >= n.hi) return '<span class="muted">not the cause</span>';
    return '<span style="color:var(--warn)">suspect</span>';
  };
  const needs = (p) => (n.needs[p] || []).length ? ` <span class="muted">needs ${n.needs[p].map(esc).join(', ')}</span>` : '';
  panel.innerHTML = `<div class="bisect">
    <p class="eyebrow">Narrowing down · round ${round} · about ${b.stepsLeft} launch${b.stepsLeft === 1 ? '' : 'es'} to go</p>
    <h2>${n.hi - n.lo} of ${total} <span class="serif">group mods</span> left.</h2>
    ${targetLine(b)}
    <div class="meter" title="${n.lo} work · ${n.hi - n.lo} suspects"><div class="cleared" style="width:${(n.lo / total) * 100}%"></div><div class="suspect" style="left:${(n.lo / total) * 100}%;width:${((n.hi - n.lo) / total) * 100}%"></div></div>
    <p>This round enables the ${b.clearedCount} cleared mods plus the <b>first ${step.mid} of the ${total}</b> mods in the group, in dependency order: a mod is only enabled together with everything it needs. ${esc(MODE_HINT[b.mode] || '')}</p>
    <div><p class="eyebrow">The group, in dependency order</p>
      <ul class="steps">${n.order.map((p, i) => `<li><span>${i < step.mid ? '<b style="color:var(--gold-bright)">ON</b>' : '<span class="muted">off</span>'}</span><span>${esc(p)}${needs(p)}</span><span>${status(i)}</span></li>`).join('')}</ul>
    </div>
    <div class="row">
      <button class="btn primary" id="bLaunch">Launch test ${round} <span class="arrow">↗</span></button>
      <button class="btn ghost" id="bWrite" title="Write the reduced used_mods.txt and start the game yourself">Only write used_mods.txt</button>
    </div>
    <div class="row">
      <span class="muted">Then tell Warloader3 what happened:</span>
      <button class="btn danger" id="bCrash">It crashed</button>
      <button class="btn outline" id="bOk">It worked</button>
      <button class="btn ghost" id="bUndo">${b.history.length && b.history[b.history.length - 1].kind === 'narrow' ? 'Undo last answer' : 'Back to the group result'}</button>
      <button class="btn ghost" id="bStop">Stop bisect</button>
    </div>
    ${history}
  </div>`;
  wireRunning(b, round);
}

function startTargetPicker() {
  const pats = (S.patterns || []).filter((p) => p.signature);
  if (!pats.length) return '';
  const recent = Date.now() - pats[0].last < 7 * 86400000;
  const pre = S.huntSignature || (recent ? pats[0].signature : '');
  return `<div class="target-line"><span>Crash to hunt:</span><select id="bTargetStart">
    <option value="">the first crash with a dump in this hunt</option>
    ${pats.map((p) => `<option value="${esc(p.signature)}" ${p.signature === pre ? 'selected' : ''}>${esc(p.label)} · ${p.count}× · last ${esc(fmtAgo(p.last))}</option>`).join('')}
  </select><span class="muted">Each crash round is compared with it; a different crash is pointed out before it counts.</span></div>`;
}

async function startBisect() {
  try {
    const name = S.state.active.name;
    const mode = ($('input[name="bmode"]:checked') || {}).value || 'startup';
    const target = ($('#bTargetStart') || {}).value || null;
    const focus = $('#bFocus') && $('#bFocus').checked ? S.updates.enabledUpdated.map((u) => u.pack) : null;
    S.state.bisect = await api(wl.bisectStart, name, S.entries, { vanillaCheck: $('#bVanilla').checked, mode, target, focus });
    S.huntFocus = false;
    markSaved();
    renderBisect();
    toast(`Crash bisect started with ${S.state.bisect.totalCount} mods in ${S.state.bisect.clusters.length} groups.`);
  } catch (e) { fail(e); }
}

async function bisectLaunch() {
  try {
    const r = await api(wl.bisectLaunch);
    S.state.bisect = r.bisect;
    noteWritten(r.written);
    const l = r.launch;
    toast(l.dryRun
      ? `Dry run: wrote ${r.written.count} mods; would start <span class="mono">${esc([l.cmd, ...l.args].join(' '))}</span>`
      : `Round ${r.bisect.history.length + 1}: starting the game with ${r.written.count} mods. Warloader3 notices when it exits.`);
  } catch (e) { fail(e); }
}

let verdictBusy = false;
async function bisectRecord(outcome, info, { checked = false } = {}) {
  if (verdictBusy) return;
  verdictBusy = true;
  try {
    if (!checked && !(info && info.crash)) {
      const p = await api(wl.bisectPendingCrash);
      if (p && outcome === 'crash' && p.match === 'different') {
        const r = await dialog({
          title: 'A different <span class="serif">crash.</span>',
          body: matchText(p),
          buttons: [{ label: 'Cancel', value: null }, { label: 'Count as worked', kind: 'outline', value: 'ok' }, { label: 'Count as crash anyway', kind: 'danger', value: 'crash' }],
        });
        if (!r) return;
        outcome = r;
        info = { ...(info || {}), crash: p.crash };
      } else if (p && outcome === 'ok' && p.match !== 'different') {
        const r = await dialog({
          title: 'There is a crash <span class="serif">dump.</span>',
          body: `<p>The game wrote a crash dump during this round: <b>${esc(p.crash.label)}</b>.</p>${matchText(p)}`,
          buttons: [{ label: 'Cancel', value: null }, { label: 'It worked anyway', kind: 'outline', value: 'ok' }, { label: 'It crashed', kind: 'danger', value: 'crash' }],
        });
        if (!r) return;
        outcome = r;
        info = { ...(info || {}), crash: p.crash };
      } else if (p) info = { ...(info || {}), crash: p.crash };
    }
    S.state.bisect = await api(wl.bisectRecord, outcome, info || null);
    renderBisect();
    const b = S.state.bisect;
    if (b.phase === 'done') toast('Crash bisect finished. See the result.');
  } catch (e) { fail(e); } finally { verdictBusy = false; }
}

async function bisectUndo() {
  try {
    S.state.bisect = await api(wl.bisectUndo);
    renderBisect();
  } catch (e) { fail(e); }
}

async function stopBisect(restore) {
  try {
    const r = await api(wl.bisectStop, { restore });
    S.state.bisect = null;
    renderBisect();
    toast(restore && r.written ? `Bisect closed. Wrote your profile (${r.written.count} mods) to used_mods.txt.` : 'Bisect closed. used_mods.txt was left as it is.');
  } catch (e) { fail(e); }
}

/** Called when the game process ends after a launch from Warloader3. */
async function onGameExited(ev) {
  S.crashes = null;
  const crash = ev.crash;
  const dur = ev.started ? fmtDur(ev.durationMs) : null;
  const desc = !ev.started
    ? 'The game did not start (no Warhammer3.exe process seen within two minutes).'
    : crash
      ? `The game ran for ${dur} and wrote a crash dump: <b>${esc(crash.kind)}</b>${crash.where ? ` at <span class="mono">${esc(crash.where)}</span>` : ''}${crash.detail ? `, ${esc(crash.detail)}` : ''}.`
      : `The game exited after ${dur} without a crash dump${ev.noCleanExit ? ', but it did not shut down cleanly' : ''}.`;
  if (S.view === 'crash') renderCrash();
  if (ev.preflight) {
    refreshUpdates();
    if (ev.preflight.state === 'unsure') {
      const up = await dialog({
        title: 'Pre-flight: <span class="serif">did it get there?</span>',
        body: `<p>${esc(ev.preflight.how)}, so Warloader3 could not tell by itself. ${desc}</p><p>Did the main menu come up and respond?</p>`,
        buttons: [{ label: 'Not sure', value: null }, { label: 'No, it hung', kind: 'danger', value: 'no' }, { label: 'Yes, the menu was up', kind: 'primary', value: 'yes' }],
      });
      if (!up) { toast('Pre-flight left unclear. Run it again when you can watch the game start.'); return; }
      try {
        const p = await api(wl.preflightAnswer, ev.preflight.launchedAt, up === 'yes');
        ev.preflight = { ...ev.preflight, state: p.state, how: p.how };
      } catch (e) { fail(e); return; }
    }
    if (ev.preflight.state === 'passed') {
      const go = await dialog({
        title: 'Pre-flight <span class="serif">passed</span>',
        body: `<p><span class="pf passed">Passed</span>${esc(ev.preflight.how)}. ${ev.preflight.reason === 'menu' ? `Warloader3 closed the game again${dur ? ` after ${dur}` : ''}.` : ''}</p><p class="muted">This mod set starts without crashing. A crash while loading or playing a campaign is still possible; the crash hunt can find that too.</p>`,
        buttons: [{ label: 'Later', value: null }, { label: 'Continue campaign', kind: 'outline', value: 'continue' }, { label: 'Launch <span class="arrow">↗</span>', kind: 'primary', value: 'launch' }],
      });
      if (go === 'continue') continueCampaign();
      else if (go === 'launch') {
        try {
          const r = await api(wl.launch, S.state.active.name, S.entries);
          noteWritten(r.written);
          launchToast(r);
        } catch (e) { fail(e); }
      }
    } else {
      const go = await dialog({
        title: 'Pre-flight <span class="serif">failed</span>',
        body: `<p><span class="pf failed">Failed</span>${esc(ev.preflight.how)}.</p><p>${desc}</p><p class="muted">Better not load a campaign with this mod set. The crash hunt finds the mod that causes it${S.updates && S.updates.enabledUpdated.length ? `; it can start with the ${S.updates.enabledUpdated.length} recently updated mods` : ''}.</p>`,
        buttons: [{ label: 'Close', value: null }, { label: 'Crash hunt <span class="arrow">→</span>', kind: 'primary', value: 'hunt' }],
      });
      if (go === 'hunt') { S.huntFocus = !!(S.updates && S.updates.enabledUpdated.length); showView('crash'); }
    }
    return;
  }
  const b = S.state.bisect;
  if (ev.bisect && b && b.phase !== 'done' && !verdictBusy) {
    let p = null;
    try { p = await api(wl.bisectPendingCrash); } catch { /* ignore */ }
    const different = p && p.match === 'different';
    verdictBusy = true;
    const r = await dialog({
      title: `Round ${b.history.length + 1}: <span class="serif">verdict?</span>`,
      body: `<p>${desc}</p>${matchText(p)}${different ? '' : `<p class="muted">${crash || ev.noCleanExit ? 'That looks like a crash.' : 'If you closed the game yourself after checking, it worked.'}</p>`}`,
      buttons: different
        ? [{ label: 'Decide later', value: null }, { label: 'Count as worked', kind: 'outline', value: 'ok' }, { label: 'Count as crash anyway', kind: 'danger', value: 'crash' }]
        : [{ label: 'Decide later', value: null }, { label: 'It worked', kind: 'outline', value: 'ok' }, { label: 'It crashed', kind: 'danger', value: 'crash' }],
    });
    verdictBusy = false;
    if (r) await bisectRecord(r, { crash: p ? p.crash : null, durationMs: ev.durationMs }, { checked: true });
    else toast('No verdict yet: answer with <b>It crashed</b> or <b>It worked</b> in Crash hunt.');
    showView('crash');
    return;
  }
  toast(`Warhammer III exited. ${desc}${crash ? ' <a href="#" data-goto="crash">Crash hunt →</a>' : ''}`, crash ? 'error' : '');
}

// ---------- views ----------
function showView(v) {
  S.view = v;
  $$('.nav').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  $$('.view').forEach((s) => (s.hidden = s.id !== `view-${v}`));
  $('#filters').style.display = v === 'mods' ? '' : 'none';
  if (v !== 'mods') { $('#detail').hidden = true; $('.layout').classList.remove('with-detail'); }
  else if (S.selected) renderDetail();
  renderAll();
  if (v === 'settings') renderSettings();
  if (v === 'crash') renderCrash();
  if (v === 'history') renderHistory();
  $('#main').scrollTop = 0;
}

function renderAll() {
  renderNavCounts();
  renderTopStatus();
  if (S.view === 'mods') {
    renderMods();
    if (S.selected && !$('#detail').hidden) renderDetail();
  } else if (S.view === 'issues') renderIssues();
  else if (S.view === 'conflicts') renderConflicts();
  else if (S.view === 'crash') renderBisect();
}

async function rescan(opts = {}) {
  const loading = $('#loading');
  loading.classList.remove('done');
  loading.hidden = false;
  try {
    const st = await api(wl.scan, opts);
    applyState(st);
    if (st.workshopError) toast(`Workshop data not refreshed: ${esc(st.workshopError)}`, 'error');
    if (st.install && st.install.errors && st.install.errors.length) {
      toast(esc(st.install.errors.join(' ')), 'error');
      showView('settings');
    }
  } catch (e) {
    fail(e);
  } finally {
    loading.classList.add('done');
    setTimeout(() => (loading.hidden = true), 320);
  }
}

// ---------- wiring ----------
function wire() {
  wl.onProgress((p) => {
    $('#loadingBar').style.width = `${Math.round((p.done / Math.max(1, p.total)) * 100)}%`;
    $('#loadingLabel').textContent = p.label === 'done' ? 'Checking compatibility…' : p.label;
  });
  $$('.nav').forEach((b) => (b.onclick = () => showView(b.dataset.view)));
  wl.onGameExited(onGameExited);
  wl.onThumbs((map) => {
    for (const [key, thumb] of Object.entries(map || {})) { // '' = could not be made
      const m = S.mods.get(key);
      if (m) m.thumb = thumb;
    }
    if (S.view === 'mods') renderMods();
  });
  wl.onGameStarted((p) => toast(p && p.preflight ? 'Warhammer III is running (pre-flight check: wait for the main menu).' : 'Warhammer III is running.'));
  wl.onLaunchStatus((p) => toast(esc(p.text)));
  wl.onPreflightPassed((p) => toast(`Pre-flight: ${esc(p.how)}. Closing the game…`));
  wl.onPreflightUnsure((p) => toast(`Pre-flight: ${esc(p.how)}. If the main menu is up, quit the game from the menu; Warloader3 asks you afterwards.`));
  wl.onPreflightCloseFailed(() => toast('Warloader3 could not close the game. Quit it from the main menu; the pre-flight result follows when it has closed.', 'error'));
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-goto]');
    if (a) { ev.preventDefault(); showView(a.dataset.goto); return; }
    // Workshop links outside the mod table (dialogs); the table handles its own.
    const ws = ev.target.closest('[data-ws]');
    if (ws && !ws.closest('#modsBody')) { ev.preventDefault(); api(wl.openWorkshop, ws.dataset.ws).catch(fail); return; }
    const st = ev.target.closest('[data-steam]');
    if (st) { ev.preventDefault(); api(wl.openSteamPage, st.dataset.steam).catch(fail); return; }
    const sr = ev.target.closest('[data-wssearch]');
    if (sr) { ev.preventDefault(); api(wl.workshopSearch, sr.dataset.wssearch).catch(fail); }
  });
  window.addEventListener('focus', () => { checkWanted(); });
  $('#search').oninput = (ev) => { S.search = ev.target.value; renderMods(); };
  $('#statusFilters').onclick = (ev) => {
    const b = ev.target.closest('[data-status]');
    if (!b) return;
    S.status = b.dataset.status;
    $$('#statusFilters .chip').forEach((c) => c.classList.toggle('active', c === b));
    renderMods();
  };
  $('#categoryFilters').onclick = (ev) => {
    const b = ev.target.closest('[data-cat]');
    if (!b) return;
    const c = b.dataset.cat;
    if (S.cats.has(c)) S.cats.delete(c);
    else S.cats.add(c);
    b.classList.toggle('active');
    renderMods();
  };
  $('#viewSort').onchange = (ev) => setSort(ev.target.value, 1);
  $('#sortDirBtn').onclick = () => setSort(S.viewSort, -S.sortDir);
  $('#modsTable thead').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-sort]');
    if (!b) return;
    const col = b.dataset.sort;
    // same column again: reverse; the # column always goes back to the load order
    setSort(col, col === S.viewSort ? -S.sortDir : 1);
  });
  $('#copyListBtn').onclick = copyModList;
  setupContextMenu();
  $('#modsBody').addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-toggle]');
    if (t) {
      const i = Number(t.dataset.toggle);
      change(() => { S.entries[i].enabled = !S.entries[i].enabled; if (!S.entries[i].enabled) delete S.entries[i].pin; });
      return;
    }
    const num = ev.target.closest('[data-num]');
    if (num && S.viewSort === 'order') {
      S.selected = num.dataset.num;
      startNumberEdit(num, num.dataset.num);
      return;
    }
    const ws = ev.target.closest('[data-ws]');
    if (ws) {
      ev.preventDefault();
      api(wl.openWorkshop, ws.dataset.ws).catch(fail);
      return;
    }
    const tr = ev.target.closest('tr');
    if (tr) openDetail(keyOf(S.entries[Number(tr.dataset.i)].pack));
  });
  setupDrag();

  $('#autoSortBtn').onclick = () => {
    change(() => { S.autoSort = !S.autoSort; }, { sort: true });
    renderAutoSort();
    toast(S.autoSort
      ? 'Auto-sort on: alphabetical, patches above their base mod, dependencies above the mods that need them. Mods you give a number (◆) keep their place.'
      : 'Auto-sort off: the order is fully manual.');
  };
  $('#sortSmartBtn').onclick = async () => {
    try {
      const sorted = await api(wl.sortEntries, S.entries, 'smart');
      change(() => { S.entries = sorted.map((e) => ({ ...e, isNew: S.entries.find((x) => x.pack === e.pack)?.isNew })); }, { sort: false });
      toast('Sorted once: alphabetical, patches above their base mod, dependencies above the mods that need them.');
    } catch (e) { fail(e); }
  };
  $('#sortAlphaBtn').onclick = async () => {
    try {
      const sorted = await api(wl.sortEntries, S.entries, 'alpha');
      change(() => {
        S.autoSort = false;
        S.entries = sorted.map((e) => ({ ...e, pin: undefined, isNew: S.entries.find((x) => x.pack === e.pack)?.isNew }));
      }, { sort: false });
      renderAutoSort();
    } catch (e) { fail(e); }
  };
  $('#undoBtn').onclick = undo;
  $('#enableShownBtn').onclick = () => setShown(true);
  $('#disableShownBtn').onclick = () => setShown(false);
  $('#markGoodBtn').onclick = async () => {
    try {
      const name = S.state.active.name;
      const p = await api(wl.markKnownGood, name, S.entries);
      S.state.active.knownGood = p.knownGood;
      markSaved();
      refreshAnalysis();
      toast(`Marked <b>${esc(name)}</b> as working. Mods updated after now will be flagged.`);
    } catch (e) { fail(e); }
  };
  $('#saveBtn').onclick = saveProfile;
  $('#launchBtn').onclick = launch;
  $('#continueBtn').onclick = () => continueCampaign();

  $('#profileSelect').onchange = async (ev) => {
    const name = ev.target.value;
    if (!(await guardUnsaved())) { renderProfiles(); return; }
    try { applyState(await api(wl.activateProfile, name)); } catch (e) { fail(e); }
  };
  const menuBtn = $('#profileMenuBtn');
  const menu = $('#profileMenu');
  menuBtn.onclick = (ev) => {
    ev.stopPropagation();
    menu.hidden = !menu.hidden;
    menuBtn.setAttribute('aria-expanded', String(!menu.hidden));
  };
  menu.onclick = (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    menu.hidden = true;
    profileAction(b.dataset.act);
  };
  document.addEventListener('click', () => { menu.hidden = true; });

  $('#issueFilters').onclick = (ev) => {
    const b = ev.target.closest('[data-sev]');
    if (!b) return;
    S.issueSev = b.dataset.sev;
    $$('#issueFilters .chip').forEach((c) => c.classList.toggle('active', c === b));
    renderIssues();
  };
  $('#issuesList').onclick = (ev) => {
    const f = ev.target.closest('[data-fix]');
    if (f) { applyFix(S.analysis.issues[Number(f.dataset.fix)].fix); return; }
    const fg = ev.target.closest('[data-forget]');
    if (fg) { forgetWanted(fg.dataset.forget).catch(fail); return; }
    if (ev.target.closest('[data-wantedlist]')) { showWanted().catch(fail); return; }
    const s = ev.target.closest('[data-show]');
    if (s) {
      showView('mods');
      openDetail(keyOf(s.dataset.show));
      const i = S.entries.findIndex((e) => keyOf(e.pack) === keyOf(s.dataset.show));
      const tr = $(`#modsBody tr[data-i="${i}"]`);
      if (tr) tr.scrollIntoView({ block: 'center' });
    }
  };
  $('#conflictFilters').onclick = (ev) => {
    const b = ev.target.closest('[data-kind]');
    if (!b) return;
    S.conflictKind = b.dataset.kind;
    $$('#conflictFilters .chip').forEach((c) => c.classList.toggle('active', c === b));
    renderConflicts();
  };
  $('#conflictSearch').oninput = (ev) => { S.conflictSearch = ev.target.value; renderConflicts(); };

  document.addEventListener('keydown', (ev) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 's') { ev.preventDefault(); if (isDirty()) saveProfile(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'z' && !typing) { ev.preventDefault(); undo(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'f') { ev.preventDefault(); showView('mods'); $('#search').focus(); }
    else if (ev.key === 'F5') { ev.preventDefault(); rescan(); }
    else if (!typing && S.view === 'mods' && S.selected && (ev.ctrlKey || ev.metaKey || ev.altKey) && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
      ev.preventDefault();
      if (S.viewSort !== 'order') { toast('Switch the view to <b>Load order</b> to move mods.'); return; }
      nudge(S.selected, ev.key === 'ArrowUp' ? -1 : 1);
    } else if (!typing && S.view === 'mods' && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
      // plain arrows: move the selection through the visible rows
      ev.preventDefault();
      const rows = $$('#modsBody tr');
      if (!rows.length) return;
      let idx = rows.findIndex((r) => r.dataset.key === S.selected);
      idx = idx < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, idx + (ev.key === 'ArrowUp' ? -1 : 1)));
      openDetail(rows[idx].dataset.key);
    } else if (!typing && S.view === 'mods' && S.selected && ev.key === ' ') {
      ev.preventDefault();
      const i = S.entries.findIndex((e) => keyOf(e.pack) === S.selected);
      change(() => { S.entries[i].enabled = !S.entries[i].enabled; if (!S.entries[i].enabled) delete S.entries[i].pin; });
    } else if (!typing && S.view === 'mods' && S.selected && (ev.key === 'Enter' || ev.key === 'F2')) {
      ev.preventDefault();
      const td = $(`#modsBody tr[data-key="${CSS.escape(S.selected)}"] .num-cell`);
      if (td) startNumberEdit(td, S.selected);
    }
  });
}

function undo() {
  const prev = S.undo.pop();
  if (!prev) return;
  const st = JSON.parse(prev);
  S.entries = st.entries;
  S.autoSort = st.auto;
  renderAutoSort();
  renderAll();
  refreshAnalysis();
}

function setShown(on) {
  const rows = filteredRows();
  change(() => { for (const r of rows) if (modFor(r.e)) S.entries[r.i].enabled = on; });
  toast(`${on ? 'Enabled' : 'Disabled'} ${rows.length} shown mod${rows.length === 1 ? '' : 's'}.`);
}

loadSortPref();
wire();
rescan().then(() => {
  const v = location.hash.replace('#', '');
  if (['mods', 'issues', 'conflicts', 'crash', 'history', 'settings'].includes(v)) showView(v);
});
