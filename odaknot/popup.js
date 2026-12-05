/*
 * OdakNot — popup logic.
 *  - quick buttons (focus curtain / add note) talk to the content script via the service worker
 *  - "Tüm Notlarım" lists every note stored in chrome.storage.sync
 *  - JSON export / import (merge) for moving notes between browsers
 */
'use strict';

const NOTE_PREFIX = 'note_';
const THEME_IDS = ['anthracite', 'yellow', 'rose'];
const MAX_ITEM_BYTES = 8000;
const MAX_TEXT_CHARS = 7000;
const encoder = new TextEncoder();

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
const IN_TAB = params.get('tab') === '1';
if (IN_TAB) document.body.classList.add('in-tab');

let activeTab = null;     // the web page the quick buttons act on
let allNotes = [];        // [{ key, note }]
let msgTimer = 0;

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */
function showMsg(text, kind = '') {
  const el = $('msg');
  el.textContent = text;
  el.className = 'msg' + (kind ? ' ' + kind : '');
  el.hidden = false;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { el.hidden = true; }, 6000);
}

const isWebTab = (tab) => Boolean(tab && tab.id != null && (!tab.url || /^(https?|file):/i.test(tab.url)));

function bg(action) {
  return chrome.runtime
    .sendMessage({ type: 'odaknot:bg-action', action, tabId: activeTab.id })
    .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
}

function byteSize(key, note) {
  return encoder.encode(key).length + encoder.encode(JSON.stringify(note)).length;
}

function friendlyStorageError(err) {
  const msg = String((err && err.message) || err);
  if (/QUOTA_BYTES_PER_ITEM/i.test(msg)) return 'Bir not 8 KB sınırını aşıyor.';
  if (/MAX_ITEMS/i.test(msg)) return 'En fazla 512 not saklanabilir (Chrome sync sınırı).';
  if (/MAX_WRITE_OPERATIONS/i.test(msg)) return 'Çok sık yazma işlemi: biraz bekleyip tekrar dene.';
  if (/QUOTA_BYTES/i.test(msg)) return 'Senkronizasyon alanı (100 KB) doldu.';
  return msg;
}

/** Validates a stored/imported note. Returns a clean copy or null. */
function sanitizeNote(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') return null;
  let href = '';
  try {
    const u = new URL(String(raw.href || ''));
    if (!/^(https?|file):$/.test(u.protocol)) return null;
    href = u.href;
  } catch (_) {
    return null;
  }
  return {
    v: 1,
    scope: raw.scope === 'domain' ? 'domain' : 'page',
    text: raw.text.slice(0, MAX_TEXT_CHARS),
    theme: THEME_IDS.includes(raw.theme) ? raw.theme : 'anthracite',
    href,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 120) : '',
    updated: Number.isFinite(raw.updated) ? raw.updated : 0,
  };
}

function hostOf(href) {
  try { return new URL(href).host.replace(/^www\./i, ''); } catch (_) { return href; }
}

function displayUrl(note) {
  if (note.scope === 'domain') return hostOf(note.href) + ' — tüm sayfalar';
  try {
    const u = new URL(note.href);
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    return u.host.replace(/^www\./i, '') + path + u.search;
  } catch (_) {
    return note.href;
  }
}

function formatDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}

/* ------------------------------------------------------------------ *
 * Quick actions
 * ------------------------------------------------------------------ */
function setPill(el, text) {
  el.textContent = text || '';
  el.hidden = !text;
}

function disableQuick(reason) {
  $('btnFocus').disabled = true;
  $('btnNote').disabled = true;
  $('site').textContent = reason;
}

async function initActiveTab() {
  let tab = null;
  try {
    if (IN_TAB && params.get('src')) {
      tab = await chrome.tabs.get(Number(params.get('src')));
    } else {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    }
  } catch (_) { /* tab vanished */ }

  activeTab = tab || null;
  if (!isWebTab(activeTab)) {
    disableQuick('Bu sayfada not / perde kullanılamaz');
    return;
  }

  if (activeTab.url) {
    try {
      const u = new URL(activeTab.url);
      $('site').textContent = u.host || 'Yerel dosya';
    } catch (_) { /* keep default */ }
  }

  const state = await bg('get-state');
  if (state && state.ok) {
    setPill($('focusPill'), state.focus ? 'Açık' : '');
    setPill($('notePill'), state.hasNote ? 'Not var' : '');
  } else {
    disableQuick('Bu sayfada not / perde kullanılamaz');
  }
}

async function onFocusClick() {
  if (!activeTab) return;
  const res = await bg('toggle-focus');
  if (!res || !res.ok) {
    showMsg('Bu sayfada odak perdesi açılamadı (Chrome iç sayfaları desteklenmez).', 'err');
    return;
  }
  setPill($('focusPill'), res.focus ? 'Açık' : '');
  if (!IN_TAB) window.close();
}

async function onNoteClick() {
  if (!activeTab) return;
  const res = await bg('open-note');
  if (!res || !res.ok) {
    showMsg('Bu sayfaya not eklenemedi (Chrome iç sayfaları desteklenmez).', 'err');
    return;
  }
  if (!IN_TAB) window.close();
}

/* ------------------------------------------------------------------ *
 * Note list
 * ------------------------------------------------------------------ */
async function loadNotes() {
  const all = await chrome.storage.sync.get(null);
  allNotes = Object.entries(all)
    .filter(([key]) => key.startsWith(NOTE_PREFIX))
    .map(([key, raw]) => ({ key, note: sanitizeNote(raw) }))
    .filter((entry) => entry.note && entry.note.text.trim())
    .sort((a, b) => b.note.updated - a.note.updated);
  renderList();
}

function matchesFilter(entry, q) {
  if (!q) return true;
  const hay = (entry.note.title + ' ' + entry.note.href + ' ' + entry.note.text).toLocaleLowerCase('tr');
  return hay.includes(q);
}

function renderList() {
  const q = $('search').value.trim().toLocaleLowerCase('tr');
  const shown = allNotes.filter((e) => matchesFilter(e, q));
  const list = $('list');
  list.textContent = '';

  $('count').textContent = allNotes.length ? '(' + allNotes.length + ')' : '';

  const empty = $('empty');
  if (!shown.length) {
    empty.hidden = false;
    empty.textContent = allNotes.length
      ? 'Aramanla eşleşen not yok.'
      : 'Henüz hiç not yok. Bir sayfada Alt+N’ye bas ya da yukarıdaki “Bu Sayfaya Not Ekle” butonunu kullan.';
    return;
  }
  empty.hidden = true;

  for (const entry of shown) list.appendChild(buildItem(entry));
}

function buildItem({ key, note }) {
  const title = document.createElement('span');
  title.className = 'item-title';
  title.textContent = note.title || hostOf(note.href);

  const tag = document.createElement('span');
  tag.className = 'tag' + (note.scope === 'domain' ? ' domain' : '');
  tag.textContent = note.scope === 'domain' ? 'Domain' : 'Sayfa';

  const date = document.createElement('span');
  date.className = 'item-url';
  date.textContent = formatDate(note.updated);

  const row = document.createElement('div');
  row.className = 'row';
  row.append(title, date, tag);

  const url = document.createElement('div');
  url.className = 'item-url';
  url.textContent = displayUrl(note);

  const preview = document.createElement('div');
  preview.className = 'item-preview';
  preview.textContent = note.text.replace(/\s+/g, ' ').trim().slice(0, 160);

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'open';
  open.title = note.href;
  open.append(row, url, preview);
  open.addEventListener('click', () => chrome.tabs.create({ url: note.href }));

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'del';
  del.title = 'Notu sil';
  del.setAttribute('aria-label', 'Notu sil: ' + (note.title || hostOf(note.href)));
  del.append(trashIcon());
  let timer = 0;
  del.addEventListener('click', async () => {
    if (!del.classList.contains('confirm')) {
      del.classList.add('confirm');
      del.title = 'Silmek için tekrar tıkla';
      const label = document.createElement('span');
      label.textContent = 'Sil?';
      del.append(label);
      timer = setTimeout(() => {
        del.classList.remove('confirm');
        del.title = 'Notu sil';
        label.remove();
      }, 2800);
      return;
    }
    clearTimeout(timer);
    try {
      await chrome.storage.sync.remove(key);
      showMsg('Not silindi.', 'ok');
    } catch (err) {
      showMsg('Silinemedi: ' + friendlyStorageError(err), 'err');
    }
  });

  const li = document.createElement('li');
  li.className = 'item';
  li.append(open, del);
  return li;
}

function trashIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: '15', height: '15', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(k, v);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3');
  svg.append(path);
  return svg;
}

/* ------------------------------------------------------------------ *
 * Export / import
 * ------------------------------------------------------------------ */
async function exportNotes() {
  const all = await chrome.storage.sync.get(null);
  const notes = {};
  for (const [key, raw] of Object.entries(all)) {
    if (!key.startsWith(NOTE_PREFIX)) continue;
    const clean = sanitizeNote(raw);
    if (clean) notes[key] = clean;
  }
  const count = Object.keys(notes).length;
  if (!count) {
    showMsg('Dışa aktarılacak not yok.', 'err');
    return;
  }

  const payload = { app: 'OdakNot', version: 1, exportedAt: new Date().toISOString(), notes };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'odaknot-yedek-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  showMsg(count + ' not dışa aktarıldı.', 'ok');
}

async function importNotes(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    showMsg('Geçersiz JSON dosyası.', 'err');
    return;
  }

  // Accept { notes: {...} } (our export) or a bare { note_xxx: {...} } map.
  const source = data && typeof data === 'object' && data.notes && typeof data.notes === 'object' ? data.notes : data;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    showMsg('Dosyada not bulunamadı.', 'err');
    return;
  }

  const existing = await chrome.storage.sync.get(null);
  const toWrite = {};
  let added = 0, updated = 0, skipped = 0, invalid = 0;

  for (const [key, raw] of Object.entries(source)) {
    if (!key.startsWith(NOTE_PREFIX) || key.length > 400) { invalid++; continue; }
    const note = sanitizeNote(raw);
    if (!note || byteSize(key, note) > MAX_ITEM_BYTES) { invalid++; continue; }

    const current = sanitizeNote(existing[key]);
    if (!current) {
      toWrite[key] = note;
      added++;
    } else if (note.updated > current.updated) {
      toWrite[key] = note;
      updated++;
    } else {
      skipped++;
    }
  }

  if (!Object.keys(toWrite).length) {
    showMsg(
      'Yeni veya daha güncel not yok (' + skipped + ' atlandı' + (invalid ? ', ' + invalid + ' geçersiz' : '') + ').',
      invalid && !skipped ? 'err' : ''
    );
    return;
  }

  try {
    await chrome.storage.sync.set(toWrite);
  } catch (err) {
    showMsg('İçe aktarılamadı: ' + friendlyStorageError(err), 'err');
    return;
  }
  showMsg(
    added + ' yeni, ' + updated + ' güncellendi, ' + skipped + ' atlandı' + (invalid ? ', ' + invalid + ' geçersiz' : '') + '.',
    'ok'
  );
}

/* ------------------------------------------------------------------ *
 * Wire-up
 * ------------------------------------------------------------------ */
$('btnFocus').addEventListener('click', onFocusClick);
$('btnNote').addEventListener('click', onNoteClick);
$('search').addEventListener('input', renderList);
$('btnExport').addEventListener('click', () => exportNotes().catch((e) => showMsg(String(e.message || e), 'err')));
$('btnImport').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = ''; // allow re-importing the same file
  if (file) await importNotes(file).catch((err) => showMsg(String(err.message || err), 'err'));
});

// Opens this panel in a normal tab: handy when the browser closes the popup while a file dialog is open.
$('btnTab').addEventListener('click', () => {
  const q = new URLSearchParams({ tab: '1' });
  if (activeTab && activeTab.id != null) q.set('src', String(activeTab.id));
  chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?' + q.toString()) });
  if (!IN_TAB) window.close();
});
if (IN_TAB) $('btnTab').hidden = true;

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'sync') loadNotes();
});

initActiveTab();
loadNotes();
