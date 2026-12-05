/*
 * OdakNot — content script.
 *
 *  1) Sticky note rendered inside a Shadow DOM (site CSS cannot leak in or out).
 *     Notes live in chrome.storage.sync, one key per note: note_<normalized_url>.
 *  2) Focus curtain (spotlight): dims the whole page and lights up only the
 *     content block under the pointer; a click locks the focus on that block.
 *
 * Plain JavaScript, no external libraries.
 */
(() => {
  'use strict';

  /* ==================================================================== *
   * Guard: avoid double injection, replace orphaned instances
   * ==================================================================== */
  const INSTANCE_KEY = '__odaknot_instance__';
  const extAlive = () => {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  };

  const previous = window[INSTANCE_KEY];
  if (previous) {
    if (previous.alive()) return; // a healthy instance is already running
    try { previous.destroy(); } catch (_) { /* ignore */ }
  }
  if (!/^(https?|file):$/.test(location.protocol)) return;

  /* ==================================================================== *
   * Constants
   * ==================================================================== */
  const NOTE_PREFIX = 'note_';
  const UI_PREF_KEY = 'odaknot_ui';          // per-device UI prefs (chrome.storage.local)
  const MAX_ITEM_BYTES = 8000;               // sync limit is 8192 bytes per item (key + JSON value)
  const SAVE_DEBOUNCE_MS = 500;
  const SAVE_MAX_WAIT_MS = 2500;
  const URL_POLL_MS = 700;                   // detects SPA navigation (pushState etc.)
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const THEMES = [
    { id: 'anthracite', label: 'Koyu Antrasit' },
    { id: 'yellow', label: 'Sıcak Sarı' },
    { id: 'rose', label: 'Gül Kurusu' },
  ];
  const THEME_IDS = THEMES.map((t) => t.id);
  const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|msclkid$)/i;
  const encoder = new TextEncoder();

  /* ==================================================================== *
   * Small helpers
   * ==================================================================== */
  const cleanups = [];
  function listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  }

  const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

  /** Creates an HTML element (no innerHTML: safe under Trusted Types / strict CSP). */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const kid of kids) if (kid) el.append(kid);
    return el;
  }

  function svgEl(name, attrs, ...kids) {
    const el = document.createElementNS(SVG_NS, name);
    if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    for (const kid of kids) if (kid) el.append(kid);
    return el;
  }

  /** 24x24 stroke icon built from a single path. */
  function icon(d, size = 15) {
    return svgEl(
      'svg',
      {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
      },
      svgEl('path', { d })
    );
  }

  const ICON_MINIMIZE = 'M5 12h14';
  const ICON_TRASH = 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3';
  const ICON_NOTE = 'M5 4h14a1 1 0 0 1 1 1v10l-5 5H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM15 20v-4a1 1 0 0 1 1-1h5';

  /** Adopts a constructable stylesheet (immune to page CSP); falls back to <style>. */
  function adoptStyles(root, css) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [sheet];
    } catch (_) {
      const style = document.createElement('style');
      style.textContent = css;
      root.appendChild(style);
    }
  }

  /** Visible viewport size (excludes scrollbars). */
  function viewport() {
    const de = document.documentElement;
    return {
      w: Math.max(1, Math.min(window.innerWidth, de.clientWidth || window.innerWidth)),
      h: Math.max(1, Math.min(window.innerHeight, de.clientHeight || window.innerHeight)),
    };
  }

  /* ==================================================================== *
   * URL normalisation
   * ==================================================================== */
  function fnv1a(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
  }

  /** Removes the hash and tracking params, sorts the remaining params. */
  function cleanUrl(href) {
    const u = new URL(href);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM.test(k)) u.searchParams.delete(k);
    }
    u.searchParams.sort();
    return u;
  }

  function makeKey(normalized) {
    let n = normalized;
    if (n.length > 250) n = n.slice(0, 200) + '~' + fnv1a(normalized);
    return NOTE_PREFIX + n;
  }

  /**
   * Returns everything needed to address the notes of a URL:
   *  - page key:   note_<host><path><sorted-query>   ("Bu Sayfa")
   *  - domain key: note_<host>/*                     ("Tüm Domain")
   */
  function describeLocation(href) {
    const u = cleanUrl(href);
    const host = (u.host || 'file').replace(/^www\./i, '').toLowerCase();
    let path = u.pathname || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '') || '/';
    const pageNorm = host + path + u.search;
    const domainNorm = host + '/*';
    const origin = u.origin && u.origin !== 'null' ? u.origin : u.protocol + '//';
    return {
      host,
      pageNorm,
      keys: { page: makeKey(pageNorm), domain: makeKey(domainNorm) },
      hrefs: { page: u.href, domain: origin + '/' },
    };
  }

  /* ==================================================================== *
   * State
   * ==================================================================== */
  const state = {
    ready: false,
    loc: null,                                // result of describeLocation()
    scope: 'page',                            // 'page' | 'domain'
    notes: { page: null, domain: null },      // cached notes of the current URL
    open: false,
    revealed: false,                          // user opened the note in this page session
    dirty: false,
    theme: 'anthracite',                      // default theme for new notes
    geom: { x: null, y: null, w: 300, h: 260 },
  };

  let ui = null;           // note UI references (created lazily)
  let saveTimer = 0;
  let firstDirtyAt = 0;
  let writeChain = Promise.resolve();
  let urlTimer = 0;
  let locBusy = false;
  let uiSaveTimer = 0;
  let statusTimer = 0;

  function validNote(v) {
    if (!v || typeof v !== 'object' || typeof v.text !== 'string') return null;
    return {
      v: 1,
      scope: v.scope === 'domain' ? 'domain' : 'page',
      text: v.text,
      theme: THEME_IDS.includes(v.theme) ? v.theme : 'anthracite',
      href: typeof v.href === 'string' ? v.href : '',
      title: typeof v.title === 'string' ? v.title : '',
      updated: Number.isFinite(v.updated) ? v.updated : 0,
    };
  }

  const hasText = (note) => Boolean(note && note.text.trim());

  /* ==================================================================== *
   * Persistence
   * ==================================================================== */
  async function loadUiPrefs() {
    try {
      const stored = (await chrome.storage.local.get(UI_PREF_KEY))[UI_PREF_KEY] || {};
      if (THEME_IDS.includes(stored.theme)) state.theme = stored.theme;
      const g = state.geom;
      if (Number.isFinite(stored.w)) g.w = stored.w;
      if (Number.isFinite(stored.h)) g.h = stored.h;
      if (Number.isFinite(stored.x) && Number.isFinite(stored.y)) { g.x = stored.x; g.y = stored.y; }
    } catch (_) { /* defaults */ }
  }

  function saveUiPrefsSoon() {
    clearTimeout(uiSaveTimer);
    uiSaveTimer = setTimeout(() => {
      const { x, y, w, h: height } = state.geom;
      chrome.storage.local
        .set({ [UI_PREF_KEY]: { x, y, w, h: height, theme: state.theme } })
        .catch(() => {});
    }, 400);
  }

  async function loadLocation() {
    const info = describeLocation(location.href);
    state.loc = info;
    const stored = await chrome.storage.sync.get([info.keys.page, info.keys.domain]);
    state.notes.page = validNote(stored[info.keys.page]);
    state.notes.domain = validNote(stored[info.keys.domain]);
    state.scope = hasText(state.notes.page) ? 'page' : hasText(state.notes.domain) ? 'domain' : 'page';
  }

  function byteSize(key, note) {
    return encoder.encode(key).length + encoder.encode(JSON.stringify(note)).length;
  }

  function friendlyStorageError(err) {
    const msg = String((err && err.message) || err);
    if (/QUOTA_BYTES_PER_ITEM/i.test(msg)) return '⚠ Not 8 KB sınırını aşıyor';
    if (/MAX_ITEMS/i.test(msg)) return '⚠ En fazla 512 not saklanabilir';
    if (/MAX_WRITE_OPERATIONS/i.test(msg)) return '⚠ Çok sık kayıt: biraz sonra tekrar denenecek';
    if (/QUOTA_BYTES/i.test(msg)) return '⚠ Senkronizasyon alanı (100 KB) doldu';
    return '⚠ Kaydedilemedi: ' + msg;
  }

  function buildNote(scope, text) {
    const loc = state.loc;
    return {
      v: 1,
      scope,
      text,
      theme: ui ? ui.panel.dataset.theme : state.theme,
      href: loc.hrefs[scope],
      title: scope === 'page' ? (document.title || '').trim().slice(0, 120) || loc.host : loc.host,
      updated: Date.now(),
    };
  }

  /** Marks the textarea as edited and (re)schedules the debounced save. */
  function markDirty() {
    state.dirty = true;
    const now = Date.now();
    if (!firstDirtyAt) firstDirtyAt = now;
    clearTimeout(saveTimer);
    const wait = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, firstDirtyAt + SAVE_MAX_WAIT_MS - now));
    saveTimer = setTimeout(flush, wait);

    const probe = buildNote(state.scope, ui.text.value);
    if (byteSize(state.loc.keys[state.scope], probe) > MAX_ITEM_BYTES) {
      setStatus('⚠ 8 KB sınırı aşıldı — kaydedilmiyor', 'err');
    } else {
      setStatus('● Yazılıyor…', '');
    }
  }

  /** Writes the pending edit of the current scope to chrome.storage.sync. */
  function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    firstDirtyAt = 0;
    if (!state.dirty || !ui || !state.loc) return writeChain;

    const scope = state.scope;
    const key = state.loc.keys[scope];
    const text = ui.text.value;
    const hadNote = Boolean(state.notes[scope]);
    state.dirty = false;

    let job;
    if (!text.trim()) {
      // An empty note is not worth a storage slot: remove it.
      state.notes[scope] = null;
      job = async () => {
        if (hadNote) await chrome.storage.sync.remove(key);
        if (ui) setStatus(hadNote ? 'Not boş — kayıt silindi' : '', '');
        refreshBadge();
      };
    } else {
      const note = buildNote(scope, text);
      if (byteSize(key, note) > MAX_ITEM_BYTES) {
        state.dirty = true; // keep it dirty so the next edit retries
        setStatus('⚠ 8 KB sınırı aşıldı — kaydedilmiyor', 'err');
        return writeChain;
      }
      state.notes[scope] = note;
      job = async () => {
        await chrome.storage.sync.set({ [key]: note });
        setStatus('✓ Kaydedildi', 'ok');
        refreshBadge();
      };
    }

    writeChain = writeChain.then(job).catch((err) => {
      if (!extAlive()) return;
      state.dirty = true;
      setStatus(friendlyStorageError(err), 'err');
      if (/MAX_WRITE_OPERATIONS/i.test(String((err && err.message) || err))) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flush, 20000);
      }
    });
    return writeChain;
  }

  async function deleteCurrent() {
    if (!ui || !state.loc) return;
    const scope = state.scope;
    const key = state.loc.keys[scope];
    clearTimeout(saveTimer);
    saveTimer = 0;
    firstDirtyAt = 0;
    state.dirty = false;
    state.notes[scope] = null;
    ui.text.value = '';
    try {
      await writeChain;
      await chrome.storage.sync.remove(key);
      setStatus('Not silindi', 'ok');
    } catch (err) {
      setStatus(friendlyStorageError(err), 'err');
    }
    refreshBadge();
    focusText();
  }

  /** Reacts to edits made on another computer (or another tab of this browser). */
  function onStorageChanged(changes, area) {
    if (area !== 'sync' || !state.loc) return;
    let touched = false;
    for (const scope of ['page', 'domain']) {
      const key = state.loc.keys[scope];
      if (!Object.prototype.hasOwnProperty.call(changes, key)) continue;
      touched = true;
      const next = validNote(changes[key].newValue);
      state.notes[scope] = next;
      if (ui && scope === state.scope && !state.dirty) {
        const incoming = next ? next.text : '';
        if (ui.text.value !== incoming) {
          ui.text.value = incoming;
          setStatus('↻ Senkronize edildi', 'ok');
        }
        applyTheme(next ? next.theme : state.theme);
      }
    }
    if (touched) refreshBadge();
  }

  /* ==================================================================== *
   * Note UI (Shadow DOM)
   * ==================================================================== */
  const HOST_STYLE = [
    'all:initial', 'position:fixed', 'right:0', 'bottom:0', 'width:0', 'height:0',
    'overflow:visible', 'z-index:2147483647', 'pointer-events:none', 'display:block',
  ].map((d) => d + ' !important').join(';');

  const NOTE_CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    button { font: inherit; color: inherit; }

    .panel {
      --bg: #2b2e35; --bg2: #202228; --fg: #eceef2; --muted: #9ba1ad;
      --line: rgba(255,255,255,.10); --accent: #8ab4f8; --ph: rgba(236,238,242,.38); --err: #ff7b72;
      position: fixed; left: 0; top: 0; width: 300px; height: 260px; min-width: 230px; min-height: 170px;
      display: flex; flex-direction: column; overflow: hidden; resize: both;
      background: var(--bg); color: var(--fg); border-radius: 12px;
      box-shadow: 0 14px 34px rgba(0,0,0,.38), 0 0 0 1px var(--line);
      font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      pointer-events: auto; visibility: hidden; opacity: 0; transform: translateY(10px) scale(.98);
      transition: opacity .16s ease, transform .16s ease, visibility 0s linear .16s;
    }
    .panel.open {
      visibility: visible; opacity: 1; transform: none;
      transition: opacity .16s ease, transform .16s ease, visibility 0s;
    }
    .panel[data-theme="yellow"] {
      --bg: #fff1a8; --bg2: #f4dc62; --fg: #3b3200; --muted: #7a6a18;
      --line: rgba(80,60,0,.16); --accent: #8a5a00; --ph: rgba(59,50,0,.42); --err: #b3261e;
    }
    .panel[data-theme="rose"] {
      --bg: #ecd3d3; --bg2: #dcb4b7; --fg: #46262c; --muted: #85595f;
      --line: rgba(70,38,44,.16); --accent: #9b3a4a; --ph: rgba(70,38,44,.42); --err: #b3261e;
    }

    .head {
      display: flex; align-items: center; gap: 6px; padding: 7px 8px 7px 12px;
      background: var(--bg2); cursor: grab; user-select: none; -webkit-user-select: none; touch-action: none;
    }
    .head.dragging { cursor: grabbing; }
    .title { flex: 1; min-width: 0; font-weight: 700; font-size: 12px; letter-spacing: .3px; opacity: .92;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .themes { display: flex; gap: 6px; margin-right: 4px; }
    .dot {
      width: 14px; height: 14px; padding: 0; border: 0; border-radius: 50%; cursor: pointer;
      box-shadow: inset 0 0 0 1px rgba(0,0,0,.28);
    }
    .dot[data-theme="anthracite"] { background: #2b2e35; }
    .dot[data-theme="yellow"] { background: #ffe066; }
    .dot[data-theme="rose"] { background: #d9a5aa; }
    .dot[aria-pressed="true"] { box-shadow: 0 0 0 2px var(--bg2), 0 0 0 3.5px var(--fg); }

    .ib {
      display: inline-flex; align-items: center; gap: 4px; height: 24px; min-width: 24px; padding: 0 5px;
      justify-content: center; background: transparent; border: 0; border-radius: 7px; cursor: pointer;
      color: var(--fg); opacity: .8;
    }
    .ib:hover { background: var(--line); opacity: 1; }
    .ib .lbl { display: none; font-size: 11px; font-weight: 600; white-space: nowrap; }
    .ib.confirm { background: #d64545; color: #fff; opacity: 1; }
    .ib.confirm .lbl { display: inline; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

    .scope { display: flex; align-items: center; padding: 7px 12px; border-bottom: 1px solid var(--line); }
    .switch {
      position: relative; display: grid; grid-template-columns: 1fr 1fr; width: 100%; padding: 2px;
      border: 0; border-radius: 999px; background: var(--line); cursor: pointer; font-size: 11.5px; font-weight: 600;
    }
    .switch .opt { position: relative; z-index: 1; padding: 3px 8px; text-align: center; color: var(--muted); transition: color .15s; }
    .switch .thumb {
      position: absolute; top: 2px; bottom: 2px; left: 2px; width: calc(50% - 2px); border-radius: 999px;
      background: var(--bg); box-shadow: 0 1px 3px rgba(0,0,0,.28); transition: transform .18s cubic-bezier(.3,.8,.3,1);
    }
    .switch[aria-checked="true"] .thumb { transform: translateX(100%); }
    .switch[aria-checked="false"] .opt.a, .switch[aria-checked="true"] .opt.b { color: var(--fg); }

    textarea {
      flex: 1; min-height: 0; width: 100%; padding: 10px 12px; margin: 0; resize: none; border: 0; outline: 0;
      background: transparent; color: var(--fg); caret-color: var(--accent); overscroll-behavior: contain;
      font: 13.5px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    textarea::placeholder { color: var(--ph); }
    textarea::selection { background: var(--accent); color: var(--bg); }

    .foot {
      display: flex; justify-content: space-between; align-items: center; gap: 10px;
      padding: 5px 20px 6px 12px; border-top: 1px solid var(--line); font-size: 11px; color: var(--muted); white-space: nowrap;
    }
    .status { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .status.ok { color: var(--accent); }
    .status.err { color: var(--err); }
    .where { min-width: 0; max-width: 55%; overflow: hidden; text-overflow: ellipsis; opacity: .85; }

    .badge {
      position: fixed; right: 16px; bottom: 16px; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%;
      display: grid; place-items: center; cursor: pointer; pointer-events: auto;
      background: #2b2e35; color: #eceef2; box-shadow: 0 2px 8px rgba(0,0,0,.32), 0 0 0 1px rgba(255,255,255,.12);
      visibility: hidden; opacity: 0; transform: scale(.8);
      transition: opacity .2s ease, transform .2s ease, visibility 0s linear .2s;
    }
    .badge[data-theme="yellow"] { background: #ffe066; color: #3b3200; box-shadow: 0 2px 8px rgba(0,0,0,.28), 0 0 0 1px rgba(80,60,0,.2); }
    .badge[data-theme="rose"] { background: #d9a5aa; color: #46262c; box-shadow: 0 2px 8px rgba(0,0,0,.28), 0 0 0 1px rgba(70,38,44,.2); }
    .badge.show { visibility: visible; opacity: .55; transform: none; transition: opacity .2s ease, transform .2s ease, visibility 0s; }
    .badge.show:hover, .badge.show:focus-visible { opacity: 1; transform: scale(1.08); }

    @media (prefers-reduced-motion: reduce) {
      .panel, .panel.open, .badge, .badge.show, .switch .thumb { transition: none; }
    }
  `;

  function ensureUi() {
    if (ui) return ui;

    const host = document.createElement('odaknot-root');
    host.style.cssText = HOST_STYLE;
    const root = host.attachShadow({ mode: 'open' });
    adoptStyles(root, NOTE_CSS);

    // --- header: title, theme dots, minimize, delete
    const themeBtns = THEMES.map((t) =>
      h('button', {
        class: 'dot', type: 'button', 'data-theme': t.id, title: t.label,
        'aria-label': t.label + ' teması', 'aria-pressed': 'false',
      })
    );
    const minBtn = h('button', { class: 'ib', type: 'button', title: 'Küçült (Alt+N)', 'aria-label': 'Notu küçült' }, icon(ICON_MINIMIZE));
    const delBtn = h(
      'button',
      { class: 'ib del', type: 'button', title: 'Notu sil', 'aria-label': 'Notu sil' },
      icon(ICON_TRASH),
      h('span', { class: 'lbl', text: 'Emin misin?' })
    );
    const head = h(
      'div',
      { class: 'head' },
      h('span', { class: 'title', text: 'OdakNot' }),
      h('div', { class: 'themes', role: 'group', 'aria-label': 'Renk teması' }, ...themeBtns),
      minBtn,
      delBtn
    );

    // --- scope switch: one control toggles "Bu Sayfa" <-> "Tüm Domain"
    const switchBtn = h(
      'button',
      { class: 'switch', type: 'button', role: 'switch', 'aria-checked': 'false', 'aria-label': 'Not kapsamı: bu sayfa veya tüm domain' },
      h('span', { class: 'thumb' }),
      h('span', { class: 'opt a', text: 'Bu Sayfa' }),
      h('span', { class: 'opt b', text: 'Tüm Domain' })
    );
    const scopeRow = h('div', { class: 'scope' }, switchBtn);

    const text = h('textarea', { spellcheck: 'false', 'aria-label': 'Not metni', maxlength: '20000' });
    const status = h('span', { class: 'status', role: 'status', 'aria-live': 'polite' });
    const where = h('span', { class: 'where' });
    const foot = h('div', { class: 'foot' }, status, where);

    const panel = h(
      'div',
      { class: 'panel', role: 'dialog', 'aria-label': 'OdakNot yapışkan not', 'data-theme': state.theme },
      head, scopeRow, text, foot
    );
    const badge = h('button', { class: 'badge', type: 'button', 'aria-label': 'OdakNot notunu aç', 'data-theme': state.theme }, icon(ICON_NOTE, 15));

    root.append(panel, badge);
    document.documentElement.appendChild(host);

    ui = { host, root, panel, head, text, status, where, switchBtn, delBtn, badge, themeBtns };

    // Keep page hotkeys (GitHub, YouTube, Gmail...) from reacting to typing in the note.
    for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, (e) => e.stopPropagation());

    text.addEventListener('input', markDirty);
    text.addEventListener('blur', () => { flush(); });
    text.addEventListener('keydown', (e) => { if (e.key === 'Escape') text.blur(); });
    minBtn.addEventListener('click', closeNote);
    delBtn.addEventListener('click', onDeleteClick);
    switchBtn.addEventListener('click', () => switchScope(state.scope === 'page' ? 'domain' : 'page'));
    badge.addEventListener('click', () => openNote(true));
    themeBtns.forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.theme)));
    setupDrag();
    setupResizeTracking();

    return ui;
  }

  /* ---------- note UI behaviours ---------- */
  function setStatus(msg, kind) {
    if (!ui) return;
    ui.status.textContent = msg;
    ui.status.className = 'status' + (kind ? ' ' + kind : '');
    clearTimeout(statusTimer);
    if (kind === 'ok') {
      statusTimer = setTimeout(() => { if (ui && !state.dirty) ui.status.textContent = ''; }, 3500);
    }
  }

  function applyTheme(id) {
    if (!ui || !THEME_IDS.includes(id)) return;
    ui.panel.dataset.theme = id;
    ui.badge.dataset.theme = id;
    ui.themeBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.theme === id)));
  }

  function setTheme(id) {
    state.theme = id;
    applyTheme(id);
    saveUiPrefsSoon();
    if (ui.text.value.trim()) markDirty(); // persist the colour together with the note
  }

  function renderNote() {
    if (!ui || !state.loc) return;
    const scope = state.scope;
    const note = state.notes[scope];
    ui.text.value = note ? note.text : '';
    applyTheme(note ? note.theme : state.theme);
    const isDomain = scope === 'domain';
    ui.switchBtn.setAttribute('aria-checked', String(isDomain));
    ui.text.placeholder = isDomain
      ? state.loc.host + ' içindeki tüm sayfalar için ortak not…'
      : 'Bu sayfa için not yaz…';
    ui.where.textContent = isDomain ? state.loc.host + ' · tüm sayfalar' : state.loc.pageNorm;
    ui.where.title = isDomain ? state.loc.hrefs.domain : state.loc.hrefs.page;
    setStatus('', '');
  }

  async function switchScope(next) {
    if (next === state.scope) return;
    await flush();
    state.scope = next;
    renderNote();
    refreshBadge();
    focusText();
  }

  function focusText() {
    if (!ui) return;
    const apply = () => {
      try {
        ui.text.focus({ preventScroll: true });
        const n = ui.text.value.length;
        ui.text.setSelectionRange(n, n);
      } catch (_) { /* ignore */ }
    };
    apply();
    // Opened from the popup: the page regains focus only after the popup closes.
    if (!document.hasFocus()) window.addEventListener('focus', apply, { once: true });
  }

  let delTimer = 0;
  function resetDeleteBtn() {
    clearTimeout(delTimer);
    if (!ui) return;
    ui.delBtn.classList.remove('confirm');
    ui.delBtn.title = 'Notu sil';
  }
  function onDeleteClick() {
    if (!ui.delBtn.classList.contains('confirm')) {
      if (!state.notes[state.scope] && !ui.text.value.trim()) {
        setStatus('Silinecek not yok', '');
        return;
      }
      ui.delBtn.classList.add('confirm');
      ui.delBtn.title = 'Silmek için tekrar tıkla';
      delTimer = setTimeout(resetDeleteBtn, 2800);
      return;
    }
    resetDeleteBtn();
    deleteCurrent();
  }

  async function openNote(focusTextarea) {
    await readyPromise.catch(() => {});
    if (!state.loc) return;
    ensureUi();
    state.open = true;
    state.revealed = true;
    renderNote();
    applyGeometry();
    ui.panel.classList.add('open');
    refreshBadge();
    if (focusTextarea) focusText();
  }

  function closeNote() {
    if (!ui) return;
    flush();
    resetDeleteBtn();
    state.open = false;
    ui.panel.classList.remove('open');
    if (ui.root.activeElement) ui.root.activeElement.blur();
    refreshBadge();
  }

  /** The small badge: shown when a note exists (or after the user minimised the note). */
  function refreshBadge() {
    if (!state.loc) return;
    const saved = hasText(state.notes.page) || hasText(state.notes.domain);
    const show = !state.open && (saved || state.revealed);
    if (!show && !ui) return;
    ensureUi();
    const shown = state.notes[state.scope] || state.notes.page || state.notes.domain;
    ui.badge.dataset.theme = shown ? shown.theme : state.theme;
    const label = saved
      ? 'OdakNot — bu sayfada not var (Alt+N)'
      : 'OdakNot — notu aç (Alt+N)';
    ui.badge.title = label;
    ui.badge.setAttribute('aria-label', label);
    ui.badge.classList.toggle('show', show);
  }

  /* ---------- geometry: drag + resize ---------- */
  function applyGeometry() {
    if (!ui) return;
    const g = state.geom;
    const vp = viewport();
    const w = clamp(g.w, 230, Math.max(230, vp.w - 16));
    const hh = clamp(g.h, 170, Math.max(170, vp.h - 16));
    let x = g.x == null ? vp.w - w - 20 : g.x;
    let y = g.y == null ? vp.h - hh - 20 : g.y;
    x = clamp(x, 8, Math.max(8, vp.w - w - 8));
    y = clamp(y, 8, Math.max(8, vp.h - hh - 8));
    const p = ui.panel.style;
    p.width = w + 'px';
    p.height = hh + 'px';
    p.left = x + 'px';
    p.top = y + 'px';
  }

  function setupDrag() {
    let drag = null;
    const { head, panel } = ui;

    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      const left = parseFloat(panel.style.left) || 0, top = parseFloat(panel.style.top) || 0;
      drag = { id: e.pointerId, dx: e.clientX - left, dy: e.clientY - top };
      head.setPointerCapture(e.pointerId);
      head.classList.add('dragging');
      e.preventDefault();
    });

    head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const vp = viewport();
      state.geom.x = clamp(e.clientX - drag.dx, 8, Math.max(8, vp.w - panel.offsetWidth - 8));
      state.geom.y = clamp(e.clientY - drag.dy, 8, Math.max(8, vp.h - panel.offsetHeight - 8));
      panel.style.left = state.geom.x + 'px';
      panel.style.top = state.geom.y + 'px';
    });

    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      head.classList.remove('dragging');
      try { head.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      saveUiPrefsSoon();
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  }

  /** Remembers the size the user resized the note to (CSS `resize: both`). */
  function setupResizeTracking() {
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => {
      if (!state.open) return;
      // Layout size (offset*) ignores the open/close scale animation, unlike getBoundingClientRect().
      const w = ui.panel.offsetWidth, hh = ui.panel.offsetHeight;
      if (!w || !hh) return;
      if (w === Math.round(state.geom.w) && hh === Math.round(state.geom.h)) return;
      state.geom.w = w;
      state.geom.h = hh;
      // Freeze the position so a later window resize does not move a user-sized note.
      state.geom.x = Math.round(parseFloat(ui.panel.style.left) || 0);
      state.geom.y = Math.round(parseFloat(ui.panel.style.top) || 0);
      saveUiPrefsSoon();
    });
    ro.observe(ui.panel);
    cleanups.push(() => ro.disconnect());
  }

  /* ==================================================================== *
   * Focus curtain (spotlight)
   * ==================================================================== */
  const PAD = 8;       // breathing room around the lit block
  const RADIUS = 10;
  const BLOCK_SELECTOR = [
    'p', 'article', 'section', 'pre', 'h1', 'h2', 'h3', 'table', 'blockquote', 'figure', 'li',
    '[role="article"]', '[class~="card"]', '[class*="-card"]', '[class*="card-"]', '[class*="Card"]',
  ].join(',');
  const MEDIA_SELECTOR = 'img, video, canvas, iframe, picture';

  const FOCUS_HOST_STYLE = [
    'all:initial', 'position:fixed', 'top:0', 'left:0', 'right:0', 'bottom:0',
    'z-index:2147483646', 'pointer-events:none', 'display:block',
  ].map((d) => d + ' !important').join(';');

  const FOCUS_CSS = `
    :host { all: initial; }
    .curtain { position: absolute; inset: 0; width: 100%; height: 100%; display: block; opacity: 0; transition: opacity .28s ease; }
    .curtain.on { opacity: 1; }
    .cut, .ring {
      transition: x .26s cubic-bezier(.22,.8,.24,1), y .26s cubic-bezier(.22,.8,.24,1),
                  width .26s cubic-bezier(.22,.8,.24,1), height .26s cubic-bezier(.22,.8,.24,1);
    }
    .tracking .cut, .tracking .ring { transition: none; }
    .ring { fill: none; stroke: rgba(255,255,255,.26); stroke-width: 1.5; transition-property: x, y, width, height, stroke, opacity; }
    .curtain.empty .ring { opacity: 0; }
    .curtain.locked .ring { stroke: rgba(255,208,64,.95); stroke-width: 2; }
    .hint {
      position: absolute; left: 50%; bottom: 22px; transform: translate(-50%, 8px); opacity: 0;
      max-width: calc(100% - 32px); padding: 8px 14px; border-radius: 999px;
      background: rgba(20,20,26,.92); color: #f1f2f5; box-shadow: 0 6px 20px rgba(0,0,0,.4), 0 0 0 1px rgba(255,255,255,.1);
      font: 12.5px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; white-space: nowrap;
      overflow: hidden; text-overflow: ellipsis; transition: opacity .25s ease, transform .25s ease;
    }
    .hint.show { opacity: 1; transform: translate(-50%, 0); }
    @media (prefers-reduced-motion: reduce) {
      .curtain, .cut, .ring, .hint { transition: none; }
    }
  `;

  const focus = {
    active: false,
    host: null, curtain: null, cut: null, ring: null, hint: null,
    hoverEl: null, locked: null,
    mouse: { x: 0, y: 0, has: false },
    pending: false, raf: 0, lastGeom: '',
    trackTimer: 0, hintTimer: 0, removeTimer: 0,
    off: [],
  };

  function buildFocusUi() {
    const host = document.createElement('odaknot-focus');
    host.style.cssText = FOCUS_HOST_STYLE;
    const root = host.attachShadow({ mode: 'open' });
    adoptStyles(root, FOCUS_CSS);

    const cut = svgEl('rect', { class: 'cut', x: 0, y: 0, width: 0, height: 0, rx: RADIUS, fill: '#000' });
    const mask = svgEl(
      'mask',
      { id: 'odaknot-hole', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: '100%', height: '100%' },
      svgEl('rect', { x: 0, y: 0, width: '100%', height: '100%', fill: '#fff' }),
      cut
    );
    const shade = svgEl('rect', {
      x: 0, y: 0, width: '100%', height: '100%', fill: 'rgba(10, 10, 14, 0.82)', mask: 'url(#odaknot-hole)',
    });
    const ring = svgEl('rect', { class: 'ring', x: 0, y: 0, width: 0, height: 0, rx: RADIUS });
    const curtain = svgEl(
      'svg',
      { class: 'curtain empty', width: '100%', height: '100%' },
      svgEl('defs', null, mask), shade, ring
    );
    const hint = h('div', { class: 'hint', role: 'status' });
    root.append(curtain, hint);

    focus.host = host;
    focus.curtain = curtain;
    focus.cut = cut;
    focus.ring = ring;
    focus.hint = hint;
  }

  function showHint(msg, ms) {
    if (!focus.hint) return;
    focus.hint.textContent = msg;
    focus.hint.classList.add('show');
    clearTimeout(focus.hintTimer);
    focus.hintTimer = setTimeout(() => focus.hint && focus.hint.classList.remove('show'), ms);
  }

  function hasOwnText(el, min) {
    let n = 0;
    for (const c of el.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) {
        n += c.nodeValue.trim().length;
        if (n >= min) return true;
      }
    }
    return false;
  }

  const sizeOk = (el) => {
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8;
  };

  /** Walks up from `el` to the closest block-level element that carries its own text/media. */
  function textBlockAbove(el) {
    let cur = el;
    for (let i = 0; i < 8 && cur && cur !== document.body && cur !== document.documentElement; i++, cur = cur.parentElement) {
      if (!sizeOk(cur)) continue;
      const display = getComputedStyle(cur).display;
      if (display === 'inline' || display === 'contents') continue;
      if (hasOwnText(cur, 12) || cur.matches(MEDIA_SELECTOR)) return cur;
    }
    return null;
  }

  /** Maps any element under the pointer to the content block that should be lit. */
  function pickBlock(el) {
    if (!(el instanceof Element) || el === document.documentElement || el === document.body) return null;
    const vp = viewport();
    const huge = (n) => {
      const r = n.getBoundingClientRect();
      return r.width * r.height > vp.w * vp.h * 0.72;
    };

    let primary = el.closest(BLOCK_SELECTOR);
    while (primary && !sizeOk(primary)) {
      primary = primary.parentElement ? primary.parentElement.closest(BLOCK_SELECTOR) : null;
    }
    if (primary && !huge(primary)) return primary;

    // Div-soup pages (feeds, SPAs): fall back to the closest text-bearing block.
    const alt = textBlockAbove(el);
    if (alt && primary && primary.contains(alt)) return alt;
    return primary || alt || null;
  }

  /**
   * Block under a viewport point. Returns `undefined` when the pointer is over
   * OdakNot's own UI (callers then keep the previous block).
   */
  function blockFromPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    if (el && ui && el === ui.host) return undefined;
    if (el && el === focus.host) return undefined;
    return pickBlock(el);
  }

  function paintHole(el) {
    let geom;
    if (el) {
      const r = el.getBoundingClientRect();
      geom = [Math.round(r.left - PAD), Math.round(r.top - PAD), Math.round(r.width + PAD * 2), Math.round(r.height + PAD * 2)];
    } else {
      // Nothing to light: collapse the hole around the last pointer position.
      geom = [Math.round(focus.mouse.x), Math.round(focus.mouse.y), 0, 0];
    }
    const sig = geom.join('|');
    if (sig === focus.lastGeom) return;
    focus.lastGeom = sig;
    for (const node of [focus.cut, focus.ring]) {
      node.setAttribute('x', geom[0]);
      node.setAttribute('y', geom[1]);
      node.setAttribute('width', geom[2]);
      node.setAttribute('height', geom[3]);
    }
    focus.curtain.classList.toggle('empty', !el);
  }

  function focusFrame() {
    if (!focus.active) return;
    focus.raf = requestAnimationFrame(focusFrame);
    try {
      if (focus.locked && !focus.locked.isConnected) unlockFocus();
      if (!focus.locked && focus.pending && focus.mouse.has) {
        focus.pending = false;
        const found = blockFromPoint(focus.mouse.x, focus.mouse.y);
        if (found !== undefined) focus.hoverEl = found;
      }
      paintHole(focus.locked || focus.hoverEl);
    } catch (_) { /* never let the frame loop die */ }
  }

  function lockFocus(el) {
    focus.locked = el;
    focus.hoverEl = el;
    focus.curtain.classList.add('locked');
    showHint('Odak kilitli — Esc veya boş bir yere tıkla: serbest bırak', 2600);
  }

  function unlockFocus() {
    focus.locked = null;
    focus.pending = true;
    focus.curtain.classList.remove('locked');
    showHint('Odak serbest — Esc: perdeyi kapat', 1800);
  }

  function isOwnUiEvent(e) {
    const path = e.composedPath ? e.composedPath() : [];
    return Boolean(ui && path.includes(ui.host));
  }

  function onFocusMouseMove(e) {
    focus.mouse.x = e.clientX;
    focus.mouse.y = e.clientY;
    focus.mouse.has = true;
    focus.pending = true;
  }

  function markTracking() {
    // While the page scrolls/resizes, follow the block without easing so it never lags behind.
    focus.curtain.classList.add('tracking');
    focus.pending = true;
    clearTimeout(focus.trackTimer);
    focus.trackTimer = setTimeout(() => focus.curtain && focus.curtain.classList.remove('tracking'), 140);
  }

  function onFocusClick(e) {
    if (!focus.active || e.button !== 0 || isOwnUiEvent(e)) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const el = blockFromPoint(e.clientX, e.clientY);
    if (el === undefined) return;
    if (el) lockFocus(el);
    else if (focus.locked) unlockFocus();   // empty area: release the lock
    else stopFocus();                       // empty area while free: close the curtain
  }

  function onFocusKey(e) {
    if (!focus.active || e.key !== 'Escape' || isOwnUiEvent(e)) return;
    if (focus.locked) unlockFocus();
    else stopFocus();
  }

  function startFocus() {
    if (focus.active) return;
    clearTimeout(focus.removeTimer);
    if (!focus.host) buildFocusUi();
    if (!focus.host.isConnected) document.documentElement.appendChild(focus.host);

    focus.active = true;
    focus.locked = null;
    focus.hoverEl = null;
    focus.lastGeom = '';
    if (!focus.mouse.has) {
      const vp = viewport();
      focus.mouse.x = vp.w / 2;
      focus.mouse.y = vp.h / 2;
    }
    focus.pending = focus.mouse.has;
    focus.curtain.classList.remove('locked');
    focus.curtain.classList.add('empty');
    paintHole(null);

    const on = (target, type, fn, opts) => {
      target.addEventListener(type, fn, opts);
      focus.off.push(() => target.removeEventListener(type, fn, opts));
    };
    on(document, 'mousemove', onFocusMouseMove, { passive: true, capture: true });
    on(window, 'scroll', markTracking, { passive: true, capture: true });
    on(window, 'resize', markTracking, { passive: true });
    on(document, 'click', onFocusClick, true);
    on(document, 'keydown', onFocusKey, true);

    requestAnimationFrame(() => focus.curtain && focus.curtain.classList.add('on'));
    focus.raf = requestAnimationFrame(focusFrame);
    showHint('Bir bloğun üstüne gel • Tıkla: kilitle • Esc: kapat', 3200);
  }

  function stopFocus(immediate) {
    if (!focus.active && !immediate) return;
    focus.active = false;
    cancelAnimationFrame(focus.raf);
    focus.off.splice(0).forEach((fn) => fn());
    clearTimeout(focus.trackTimer);
    clearTimeout(focus.hintTimer);
    focus.locked = null;
    focus.hoverEl = null;
    if (!focus.host) return;
    focus.hint.classList.remove('show');
    focus.curtain.classList.remove('on');
    clearTimeout(focus.removeTimer);
    const remove = () => { if (!focus.active && focus.host) focus.host.remove(); };
    if (immediate) remove();
    else focus.removeTimer = setTimeout(remove, 320);
  }

  function toggleFocus() {
    if (focus.active) stopFocus();
    else startFocus();
    return focus.active;
  }

  /* ==================================================================== *
   * Messaging (toolbar popup + keyboard commands via the service worker)
   * ==================================================================== */
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });

  function onMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('odaknot:')) return false;

    (async () => {
      await readyPromise.catch(() => {});
      switch (msg.type) {
        case 'odaknot:toggle-note':
          if (state.open) closeNote();
          else await openNote(true);
          break;
        case 'odaknot:open-note':
          await openNote(true);
          break;
        case 'odaknot:toggle-focus':
          toggleFocus();
          break;
        case 'odaknot:get-state':
          break;
        default:
          sendResponse({ ok: false, error: 'unknown-message' });
          return;
      }
      sendResponse({
        ok: true,
        focus: focus.active,
        noteOpen: state.open,
        hasNote: hasText(state.notes.page) || hasText(state.notes.domain),
      });
    })().catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));

    return true; // async response
  }

  /* ==================================================================== *
   * Lifecycle
   * ==================================================================== */
  async function onLocationChange() {
    const prevScope = state.scope;
    const prevDomainKey = state.loc.keys.domain;
    await flush();
    await loadLocation();
    if (prevScope === 'domain' && state.loc.keys.domain === prevDomainKey) state.scope = 'domain';
    if (ui) renderNote();
    refreshBadge();
  }

  function checkUrl() {
    if (!extAlive()) { destroy(); return; }
    if (!state.ready || locBusy) return;
    let info;
    try { info = describeLocation(location.href); } catch (_) { return; }
    if (info.keys.page === state.loc.keys.page && info.keys.domain === state.loc.keys.domain) return;
    locBusy = true;
    onLocationChange().catch(() => {}).finally(() => { locBusy = false; });
  }

  function destroy() {
    try { stopFocus(true); } catch (_) { /* ignore */ }
    clearInterval(urlTimer);
    clearTimeout(saveTimer);
    clearTimeout(uiSaveTimer);
    cleanups.splice(0).forEach((fn) => { try { fn(); } catch (_) { /* ignore */ } });
    if (ui) ui.host.remove();
    if (focus.host) focus.host.remove();
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (_) { /* context gone */ }
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch (_) { /* context gone */ }
    if (window[INSTANCE_KEY] && window[INSTANCE_KEY].destroy === destroy) delete window[INSTANCE_KEY];
  }

  window[INSTANCE_KEY] = { alive: extAlive, destroy };

  // Listeners are registered synchronously so messages never miss this script.
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);

  listen(window, 'resize', () => { if (ui && state.open) applyGeometry(); }, { passive: true });
  listen(window, 'pagehide', () => { flush(); });
  listen(document, 'visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  urlTimer = setInterval(checkUrl, URL_POLL_MS);

  (async () => {
    try {
      await loadUiPrefs();
      await loadLocation();
      state.ready = true;
      resolveReady();
      refreshBadge();
    } catch (err) {
      rejectReady(err);
      if (!extAlive()) destroy();
    }
  })();
})();
