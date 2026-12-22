'use strict';

/* ---------- constanten ---------- */

const APP_VERSION = '1.0.4';
const DB_NAME = 'thuis';
const DB_VERSION = 1;
const PBKDF2_ITERATIONS = 250000;
const MIN_PASS_LENGTH = 10;
const MAX_LOG = 30;

const OWNER_LABEL = { ik: 'ik', partner: 'partner', samen: 'samen' };
const UNIT_LABEL = { dagen: 'dagen', weken: 'weken', maanden: 'maanden', jaren: 'jaren' };

/* ---------- hulpjes ---------- */

const enc = new TextEncoder();
const dec = new TextDecoder();

const dfShort = new Intl.DateTimeFormat('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' });
const dfLong = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });
const dfWithYear = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' });
const dfHeader = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });

function pad(n) { return String(n).padStart(2, '0'); }

function isoDate(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function todayISO() { return isoDate(new Date()); }

function parseISO(s) {
  const p = String(s).split('-').map(Number);
  return new Date(p[0], (p[1] || 1) - 1, p[2] || 1);
}

function addDays(iso, n) {
  const d = parseISO(iso);
  d.setDate(d.getDate() + n);
  return isoDate(d);
}

function addMonths(iso, n) {
  const d = parseISO(iso);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return isoDate(d);
}

function dayDiff(fromIso, toIso) {
  return Math.round((parseISO(toIso) - parseISO(fromIso)) / 86400000);
}

function nextOccurrence(iso, value, unit) {
  const v = Math.max(1, parseInt(value, 10) || 1);
  if (unit === 'dagen') return addDays(iso, v);
  if (unit === 'weken') return addDays(iso, v * 7);
  if (unit === 'jaren') return addMonths(iso, v * 12);
  return addMonths(iso, v);
}

function fmtDate(iso) {
  if (!iso) return '';
  const t = todayISO();
  const diff = dayDiff(t, iso);
  if (diff === 0) return 'vandaag';
  if (diff === 1) return 'morgen';
  if (diff === -1) return 'gisteren';
  const d = parseISO(iso);
  if (diff > 1 && diff < 7) return dfShort.format(d);
  if (d.getFullYear() !== new Date().getFullYear()) return dfWithYear.format(d);
  return dfShort.format(d);
}

function fmtStamp(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (isNaN(d)) return '';
  return dfShort.format(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function uid() {
  const a = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

function b64(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function unb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ---------- opslag ---------- */

let db = null;
let storageMode = 'onbekend';
const state = { items: {}, meta: {} };

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('opslag geblokkeerd'));
  });
}

function idbAll(store) {
  return new Promise((resolve, reject) => {
    const q = db.transaction(store, 'readonly').objectStore(store).getAll();
    q.onsuccess = () => resolve(q.result || []);
    q.onerror = () => reject(q.error);
  });
}

function idbPut(store, value) {
  return new Promise((resolve, reject) => {
    const q = db.transaction(store, 'readwrite').objectStore(store).put(value);
    q.onsuccess = () => resolve();
    q.onerror = () => reject(q.error);
  });
}

async function saveItem(item) {
  state.items[item.id] = item;
  if (db) {
    try { await idbPut('items', item); } catch (e) { console.warn('opslaan mislukt', e); }
  }
}

async function saveMeta(key, value) {
  state.meta[key] = value;
  if (db) {
    try { await idbPut('meta', { key, value }); } catch (e) { console.warn('meta mislukt', e); }
  }
}

/* ---------- logboek ---------- */

async function addLog(message) {
  const log = Array.isArray(state.meta.log) ? state.meta.log.slice() : [];
  log.unshift({ t: new Date().toISOString(), m: message });
  await saveMeta('log', log.slice(0, MAX_LOG));
  renderLog();
}

/* ---------- weergave: agenda ---------- */

function isRecurring(it) { return it.type === 'terugkerend'; }

function isOpen(it) { return !it.done || isRecurring(it); }

function activeItems() {
  return Object.values(state.items).filter((it) => it && !it.deleted);
}

function sortItems(list) {
  return list.sort((a, b) => {
    const da = a.date || '9999-99-99';
    const dbb = b.date || '9999-99-99';
    if (da !== dbb) return da < dbb ? -1 : 1;
    const ta = a.time || '99:99';
    const tb = b.time || '99:99';
    if (ta !== tb) return ta < tb ? -1 : 1;
    return (a.title || '').localeCompare(b.title || '', 'nl');
  });
}

function metaLine(it) {
  const meta = document.createElement('div');
  meta.className = 'item-meta';

  if (it.date) {
    const badge = document.createElement('span');
    const diff = dayDiff(todayISO(), it.date);
    badge.className = 'badge' + (diff < 0 && isOpen(it) ? ' late' : diff === 0 ? ' today' : '');
    badge.textContent = fmtDate(it.date) + (it.time ? ' ' + it.time : '');
    meta.appendChild(badge);
  }

  if (isRecurring(it)) {
    const r = document.createElement('span');
    r.textContent = 'elke ' + (it.interval || 1) + ' ' + (UNIT_LABEL[it.unit] || 'maanden');
    meta.appendChild(r);
  }

  const owner = it.owner || 'ik';
  if (owner !== 'ik') {
    const o = document.createElement('span');
    o.textContent = 'voor ' + OWNER_LABEL[owner];
    meta.appendChild(o);
  }

  const thinker = it.thinker || 'ik';
  if (thinker !== owner && thinker !== 'ik') {
    const th = document.createElement('span');
    th.textContent = 'bedacht door ' + OWNER_LABEL[thinker];
    meta.appendChild(th);
  }

  return meta;
}

function checkIconSVG() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function itemNode(it) {
  const wrap = document.createElement('div');
  wrap.className = 'item';
  if (it.done && !isRecurring(it)) wrap.classList.add('is-done');

  const chk = document.createElement('button');
  chk.type = 'button';
  chk.className = 'check';
  if (it.done && !isRecurring(it)) chk.classList.add('is-done');
  chk.innerHTML = checkIconSVG();
  chk.setAttribute('aria-label', isRecurring(it) ? 'Afvinken en volgende datum zetten' : 'Afvinken');
  wrap.appendChild(chk);

  const body = document.createElement('div');
  body.className = 'item-body';

  const title = document.createElement('div');
  title.className = 'item-title';
  title.textContent = it.title || '(zonder titel)';
  body.appendChild(title);

  body.appendChild(metaLine(it));

  if (it.note) {
    const note = document.createElement('div');
    note.className = 'item-note';
    note.textContent = it.note;
    body.appendChild(note);
  }

  wrap.appendChild(body);

  chk.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleItem(it);
  });
  body.addEventListener('click', () => openEditor(it));

  return wrap;
}

async function toggleItem(it) {
  const now = new Date().toISOString();
  if (isRecurring(it)) {
    const base = it.date || todayISO();
    const next = nextOccurrence(base, it.interval || 1, it.unit || 'maanden');
    await saveItem(Object.assign({}, it, { date: next, lastDone: todayISO(), updatedAt: now }));
    toast('Volgende keer: ' + fmtDate(next));
  } else {
    await saveItem(Object.assign({}, it, {
      done: !it.done,
      doneAt: it.done ? null : now,
      updatedAt: now
    }));
  }
  renderAll();
}

function groupNode(title, list, renderer) {
  const frag = document.createDocumentFragment();
  if (!list.length) return frag;
  const h = document.createElement('div');
  h.className = 'group-title';
  h.textContent = title;
  frag.appendChild(h);
  const stack = document.createElement('div');
  stack.className = 'stack';
  list.forEach((it) => stack.appendChild(renderer(it)));
  frag.appendChild(stack);
  return frag;
}

function renderAgenda() {
  const host = document.getElementById('agenda');
  host.textContent = '';
  const today = todayISO();
  const items = activeItems();
  const open = items.filter((it) => isOpen(it));

  const late = sortItems(open.filter((it) => it.date && it.date < today));
  const todayItems = sortItems(open.filter((it) => it.date === today));
  const week = sortItems(open.filter((it) => it.date && it.date > today && dayDiff(today, it.date) <= 7));
  const later = sortItems(open.filter((it) => it.date && dayDiff(today, it.date) > 7 && dayDiff(today, it.date) <= 56));
  const noDate = sortItems(open.filter((it) => !it.date));
  const doneToday = sortItems(items.filter((it) => !isRecurring(it) && it.done && it.doneAt && it.doneAt.slice(0, 10) === today));

  host.appendChild(groupNode('Te laat', late, itemNode));
  host.appendChild(groupNode('Vandaag', todayItems, itemNode));
  host.appendChild(groupNode('Deze week', week, itemNode));
  host.appendChild(groupNode('Komende weken', later, itemNode));
  host.appendChild(groupNode('Zonder datum', noDate, itemNode));
  host.appendChild(groupNode('Vandaag afgerond', doneToday, itemNode));

  if (!host.childNodes.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Nog niets gepland. Begin met iets in je hoofd te zetten bij Invullen.';
    host.appendChild(p);
  }

  const lede = document.getElementById('todayLine');
  lede.textContent = dfHeader.format(new Date());
}

/* ---------- weergave: brain dump ---------- */

function ideaNode(it) {
  const wrap = document.createElement('div');
  wrap.className = 'item';
  const body = document.createElement('div');
  body.className = 'item-body';

  const title = document.createElement('div');
  title.className = 'item-title';
  title.textContent = it.title;
  body.appendChild(title);

  const actions = document.createElement('div');
  actions.className = 'item-meta';

  const mkTask = document.createElement('button');
  mkTask.type = 'button';
  mkTask.className = 'badge';
  mkTask.textContent = 'Maak taak';
  mkTask.addEventListener('click', (e) => {
    e.stopPropagation();
    openEditor(it, { type: 'taak' });
  });

  const mkEvent = document.createElement('button');
  mkEvent.type = 'button';
  mkEvent.className = 'badge';
  mkEvent.textContent = 'Maak afspraak';
  mkEvent.addEventListener('click', (e) => {
    e.stopPropagation();
    openEditor(it, { type: 'afspraak' });
  });

  actions.appendChild(mkTask);
  actions.appendChild(mkEvent);
  body.appendChild(actions);
  wrap.appendChild(body);
  body.addEventListener('click', () => openEditor(it));
  return wrap;
}

function renderDump() {
  const host = document.getElementById('dumpList');
  host.textContent = '';
  const ideas = sortItems(activeItems().filter((it) => it.type === 'idee'));
  if (!ideas.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Niets in de wachtrij.';
    host.appendChild(p);
    return;
  }
  ideas.forEach((it) => host.appendChild(ideaNode(it)));
}

/* ---------- weergave: terugkerend ---------- */

function renderRecurring() {
  const host = document.getElementById('recList');
  host.textContent = '';
  const list = sortItems(activeItems().filter(isRecurring));
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Nog geen vaste ritmes.';
    host.appendChild(p);
    return;
  }
  list.forEach((it) => host.appendChild(itemNode(it)));
}

/* ---------- weergave: log ---------- */

function renderLog() {
  const host = document.getElementById('syncLog');
  if (!host) return;
  host.textContent = '';
  const log = Array.isArray(state.meta.log) ? state.meta.log : [];
  if (!log.length) {
    const li = document.createElement('li');
    li.textContent = 'Nog geen synchronisatie gedaan.';
    host.appendChild(li);
    return;
  }
  log.forEach((entry) => {
    const li = document.createElement('li');
    const t = document.createElement('time');
    t.textContent = fmtStamp(entry.t);
    const m = document.createElement('span');
    m.textContent = entry.m;
    li.appendChild(t);
    li.appendChild(m);
    host.appendChild(li);
  });
}

/* ---------- weergave: overig ---------- */

function renderStorageInfo() {
  const line = document.getElementById('storageLine');
  if (!line) return;
  line.textContent = storageMode === 'vast'
    ? 'opslag: vast op dit apparaat'
    : storageMode === 'tijdelijk'
      ? 'opslag: tijdelijk, maak regelmatig een bestand'
      : 'opslag: niet beschikbaar';
  const pill = document.getElementById('storagePill');
  if (storageMode === 'geen') {
    pill.textContent = 'opslag geblokkeerd';
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }
}

function renderAll() {
  renderAgenda();
  renderDump();
  renderRecurring();
  renderLog();
  renderStorageInfo();
}

/* ---------- editor ---------- */

const modal = document.getElementById('modal');
const editForm = document.getElementById('editForm');
let editingId = null;

function fieldValue(id) { return document.getElementById(id).value; }

function syncEditorVisibility() {
  const type = fieldValue('fType');
  document.getElementById('intervalFields').classList.toggle('hidden', type !== 'terugkerend');
  document.getElementById('timeField').classList.toggle('hidden', type === 'terugkerend');
  document.getElementById('dateLabel').textContent = type === 'terugkerend' ? 'Eerstvolgende' : 'Datum';
}

function openEditor(item, preset) {
  const isNew = !item;
  const base = item || {
    type: (preset && preset.type) || 'taak',
    title: '',
    note: '',
    date: '',
    time: '',
    interval: 1,
    unit: 'maanden',
    owner: 'ik',
    thinker: 'ik'
  };
  const data = Object.assign({}, base);
  if (preset && preset.type) {
    data.type = preset.type;
    if (preset.type === 'afspraak' && !data.date) data.date = todayISO();
    if (preset.type === 'terugkerend' && !data.date) data.date = todayISO();
  }

  editingId = isNew ? null : item.id;

  document.getElementById('modalTitle').textContent = isNew ? 'Nieuw' : 'Bewerken';
  document.getElementById('fTitle').value = data.title || '';
  document.getElementById('fNote').value = data.note || '';
  document.getElementById('fType').value = data.type || 'taak';
  document.getElementById('fDate').value = data.date || '';
  document.getElementById('fTime').value = data.time || '';
  document.getElementById('fInterval').value = data.interval || 1;
  document.getElementById('fUnit').value = data.unit || 'maanden';
  document.getElementById('fOwner').value = data.owner || 'ik';
  document.getElementById('fThinker').value = data.thinker || 'ik';
  document.getElementById('deleteBtn').classList.toggle('hidden', isNew);

  syncEditorVisibility();
  modal.classList.remove('hidden');
  setTimeout(() => document.getElementById('fTitle').focus(), 60);
}

function closeEditor() {
  modal.classList.add('hidden');
  editingId = null;
}

async function submitEditor(e) {
  e.preventDefault();
  const title = fieldValue('fTitle').trim();
  if (!title) return;

  const type = fieldValue('fType');
  const existing = editingId ? state.items[editingId] : null;
  const now = new Date().toISOString();

  const item = Object.assign({}, existing || {}, {
    id: existing ? existing.id : uid(),
    type,
    title,
    note: fieldValue('fNote').trim(),
    date: fieldValue('fDate') || '',
    time: type === 'terugkerend' ? '' : (fieldValue('fTime') || ''),
    interval: Math.max(1, parseInt(fieldValue('fInterval'), 10) || 1),
    unit: fieldValue('fUnit') || 'maanden',
    owner: fieldValue('fOwner') || 'ik',
    thinker: fieldValue('fThinker') || 'ik',
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
    deleted: false
  });

  if (type === 'terugkerend' && !item.date) item.date = todayISO();
  if (type !== 'terugkerend') {
    item.interval = 1;
    item.unit = 'maanden';
  }
  if (existing && existing.done && type !== 'idee') {
    item.done = type === 'terugkerend' ? false : existing.done;
  }
  if (!('done' in item)) item.done = false;

  await saveItem(item);
  closeEditor();
  renderAll();
  toast(existing ? 'Bijgewerkt' : 'Toegevoegd');
}

async function deleteCurrent() {
  if (!editingId) return;
  const existing = state.items[editingId];
  if (!existing) return;
  const ok = confirm('Dit item verwijderen?');
  if (!ok) return;
  await saveItem(Object.assign({}, existing, { deleted: true, updatedAt: new Date().toISOString() }));
  closeEditor();
  renderAll();
  toast('Verwijderd');
}

/* ---------- toast ---------- */

let toastTimer = null;
function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

/* ---------- versleuteling ---------- */

async function deriveKey(pass, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function readPassword() {
  const el = document.getElementById('syncPass');
  const pass = el.value;
  if (pass.length < MIN_PASS_LENGTH) {
    toast('Gebruik een wachtwoord van minstens ' + MIN_PASS_LENGTH + ' tekens.');
    return null;
  }
  return pass;
}

let pendingExport = null;

async function buildExport() {
  const pass = readPassword();
  if (!pass) return;

  const btn = document.getElementById('btnExport');
  btn.disabled = true;
  btn.textContent = 'Bezig…';

  try {
    const payload = {
      app: 'thuis',
      schema: 1,
      exportedAt: new Date().toISOString(),
      items: state.items
    };
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(pass, salt, PBKDF2_ITERATIONS);
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(payload)));

    const file = {
      app: 'thuis',
      format: 'sync-1',
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: b64(salt) },
      cipher: 'AES-GCM',
      iv: b64(iv),
      data: b64(new Uint8Array(cipher))
    };

    const stamp = todayISO();
    const name = 'thuis-' + stamp + '.json';
    pendingExport = new File([JSON.stringify(file)], name, { type: 'application/json' });

    const host = document.getElementById('exportResult');
    host.textContent = '';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn primary';
    saveBtn.textContent = 'Opslaan of delen';
    saveBtn.addEventListener('click', saveExport);
    host.appendChild(saveBtn);
    host.classList.remove('hidden');

    await addLog('Bestand gemaakt (' + Object.keys(state.items).length + ' items), nog niet opgeslagen.');
    toast('Bestand klaar. Tik op Opslaan of delen.');
  } catch (err) {
    console.error(err);
    toast('Bestand maken mislukt.');
    await addLog('Fout bij maken bestand: ' + (err && err.message ? err.message : 'onbekend'));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Bestand maken';
  }
}

async function saveExport() {
  if (!pendingExport) return;
  try {
    if (navigator.canShare && navigator.canShare({ files: [pendingExport] })) {
      await navigator.share({ files: [pendingExport], title: 'Thuis sync' });
      await addLog('Bestand gedeeld via het deel-menu.');
    } else {
      const url = URL.createObjectURL(pendingExport);
      const a = document.createElement('a');
      a.href = url;
      a.download = pendingExport.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      await addLog('Bestand gedownload.');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    console.error(err);
    toast('Opslaan mislukt.');
  }
}

function mergePayload(payload) {
  let added = 0, updated = 0, same = 0;
  const items = payload.items || {};
  Object.keys(items).forEach((id) => {
    const inc = items[id];
    if (!inc || !inc.id) return;
    const cur = state.items[id];
    if (!cur) {
      state.items[id] = inc;
      if (db) idbPut('items', inc).catch(() => {});
      added++;
    } else if (String(inc.updatedAt || '') > String(cur.updatedAt || '')) {
      state.items[id] = inc;
      if (db) idbPut('items', inc).catch(() => {});
      updated++;
    } else {
      same++;
    }
  });
  return { added, updated, same };
}

async function importFile(file) {
  const pass = readPassword();
  if (!pass) return;

  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || parsed.format !== 'sync-1' || !parsed.kdf || !parsed.data) {
      toast('Dit is geen geldig Thuis-bestand.');
      return;
    }
    const iterations = parsed.kdf.iterations || PBKDF2_ITERATIONS;
    const salt = unb64(parsed.kdf.salt);
    const iv = unb64(parsed.iv);
    const key = await deriveKey(pass, salt, iterations);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, unb64(parsed.data));
    const payload = JSON.parse(dec.decode(plain));

    const result = mergePayload(payload);
    await addLog('Samengevoegd: ' + result.added + ' nieuw, ' + result.updated + ' bijgewerkt, ' + result.same + ' ongewijzigd.');
    renderAll();
    toast(result.added + result.updated === 0 ? 'Alles was al gelijk.' : 'Samengevoegd.');
  } catch (err) {
    console.error(err);
    const wrongPass = err && (err.name === 'OperationError' || err.name === 'DataError');
    toast(wrongPass ? 'Wachtwoord klopt niet of bestand is beschadigd.' : 'Bestand lezen mislukt.');
    await addLog(wrongPass ? 'Samenvoegen mislukt: wachtwoord onjuist.' : 'Samenvoegen mislukt.');
  }
}

/* ---------- tabletweergave ---------- */

function applyTablet(on) {
  document.body.classList.toggle('tablet', !!on);
  const sw = document.getElementById('tabletToggle');
  sw.setAttribute('aria-checked', on ? 'true' : 'false');
  const tabBtn = document.querySelector('.tab[data-tab="invullen"]');
  if (tabBtn) tabBtn.classList.toggle('hidden', !!on);
  if (on && !document.getElementById('view-invullen').classList.contains('hidden')) {
    switchTab('vandaag');
  }
}

/* ---------- navigatie ---------- */

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.tab === name);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('hidden', v.id !== 'view-' + name);
  });
  document.getElementById('fab').classList.toggle('hidden', name === 'sync');
  window.scrollTo(0, 0);
}

/* ---------- service worker en updates ---------- */

let swReg = null;

function showUpdateBanner(version) {
  const banner = document.getElementById('updateBanner');
  document.getElementById('updateText').textContent = 'Nieuwe versie ' + version + ' beschikbaar.';
  banner.classList.remove('hidden');
}

async function checkVersion() {
  try {
    const res = await fetch('version.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.version && data.version !== APP_VERSION) {
      showUpdateBanner(data.version);
    }
  } catch (e) {
    /* offline: geen melding */
  }
}

function waitForInstalledWorker(reg, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let poll = null;
    let timer = null;
    const seen = new WeakSet();
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      resolve(value);
    };
    const attach = (worker) => {
      if (!worker || seen.has(worker)) return;
      seen.add(worker);
      if (worker.state === 'installed') return finish(worker);
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') finish(worker);
        else if (worker.state === 'redundant') finish(null);
      });
    };
    if (reg.waiting) return finish(reg.waiting);
    attach(reg.installing);
    const pollInterval = setInterval(() => {
      if (reg.waiting) finish(reg.waiting);
      else if (reg.installing) attach(reg.installing);
    }, 250);
    poll = pollInterval;
    timer = setTimeout(() => finish(reg.waiting || null), timeoutMs);
  });
}

async function applyUpdate() {
  const btn = document.getElementById('updateBtn');
  btn.disabled = true;
  btn.textContent = 'Bezig…';
  try {
    if (swReg) {
      await swReg.update().catch(() => {});
      const worker = await waitForInstalledWorker(swReg, 10000);
      if (worker) {
        const switched = new Promise((resolve) => {
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
          setTimeout(resolve, 3000);
        });
        worker.postMessage({ type: 'SKIP_WAITING' });
        await switched;
      }
    }
  } catch (e) {
    /* val terug op gewoon herladen */
  }
  location.reload();
}

async function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    swReg = await navigator.serviceWorker.register('sw.js');
    checkVersion();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkVersion();
    });
  } catch (e) {
    console.warn('service worker niet actief', e);
  }
}

/* ---------- start ---------- */

async function boot() {
  document.getElementById('versionLabel').textContent = APP_VERSION;

  try {
    db = await openDB();
    const items = await idbAll('items');
    items.forEach((it) => { if (it && it.id) state.items[it.id] = it; });
    const metas = await idbAll('meta');
    metas.forEach((m) => { if (m && m.key) state.meta[m.key] = m.value; });
    storageMode = 'tijdelijk';
    if (navigator.storage && navigator.storage.persist) {
      try {
        const granted = await navigator.storage.persisted();
        const ok = granted || await navigator.storage.persist();
        storageMode = ok ? 'vast' : 'tijdelijk';
      } catch (e) { /* laat tijdelijk staan */ }
    }
  } catch (e) {
    console.error('opslag niet beschikbaar', e);
    db = null;
    storageMode = 'geen';
  }

  applyTablet(!!state.meta.tablet);
  renderAll();

  document.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  });

  document.getElementById('fab').addEventListener('click', () => openEditor(null));
  document.getElementById('recAdd').addEventListener('click', () => openEditor(null, { type: 'terugkerend' }));
  document.getElementById('modalClose').addEventListener('click', closeEditor);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeEditor(); });
  editForm.addEventListener('submit', submitEditor);
  document.getElementById('deleteBtn').addEventListener('click', deleteCurrent);
  document.getElementById('fType').addEventListener('change', syncEditorVisibility);

  document.getElementById('dumpForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const field = document.getElementById('dumpText');
    const text = field.value.trim();
    if (!text) return;
    const now = new Date().toISOString();
    await saveItem({
      id: uid(),
      type: 'idee',
      title: text,
      note: '',
      date: '',
      time: '',
      interval: 1,
      unit: 'maanden',
      owner: 'ik',
      thinker: 'ik',
      done: false,
      createdAt: now,
      updatedAt: now,
      deleted: false
    });
    field.value = '';
    renderAll();
    toast('In je hoofd opgeruimd');
  });

  document.getElementById('btnExport').addEventListener('click', buildExport);
  document.getElementById('importFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) await importFile(file);
    e.target.value = '';
  });

  document.getElementById('tabletToggle').addEventListener('click', async () => {
    const on = !document.body.classList.contains('tablet');
    applyTablet(on);
    await saveMeta('tablet', on);
  });

  document.getElementById('updateBtn').addEventListener('click', applyUpdate);

  switchTab('vandaag');
  setupServiceWorker();

  window.addEventListener('error', (ev) => {
    const el = document.getElementById('toast');
    if (el) {
      el.textContent = 'Fout: ' + (ev.message || 'onbekend');
      el.classList.remove('hidden');
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
