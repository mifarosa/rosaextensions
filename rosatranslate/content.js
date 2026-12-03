(() => {
  const DEFAULTS = { enabled: true, target: "tr", delay: 300 };
  let settings = { ...DEFAULTS };
  chrome.storage.sync.get(DEFAULTS, (s) => (settings = s));
  chrome.storage.onChanged.addListener((changes) => {
    for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue;
    if (!settings.enabled) hide();
  });

  const WORD_CHAR = /[\p{L}\p{M}\p{N}'’-]/u;
  // Longer "words" are hashes, tokens or glued-together text, not something to translate.
  const MAX_WORD = 40;

  // ---- Tooltip (shadow DOM keeps page CSS from leaking in) ----
  let host, box, srcEl, textEl;
  function ensureTooltip() {
    if (host) return;
    host = document.createElement("div");
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;top:0;left:0;pointer-events:none;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>
        .box{position:fixed;max-width:320px;padding:8px 10px;border-radius:8px;
          background:#1f2430;color:#fff;font:14px/1.4 system-ui,sans-serif;
          box-shadow:0 4px 14px rgba(0,0,0,.35);display:none;word-wrap:break-word}
        .src{font-size:11px;opacity:.6;margin-bottom:2px;text-transform:uppercase}
      </style>
      <div class="box"><div class="src"></div><div class="txt"></div></div>`;
    box = root.querySelector(".box");
    srcEl = root.querySelector(".src");
    textEl = root.querySelector(".txt");
    document.documentElement.appendChild(host);
  }

  function show(rect, text, src) {
    ensureTooltip();
    srcEl.textContent = src ? `${src} → ${settings.target}` : settings.target;
    textEl.textContent = text;
    box.style.display = "block";
    const bw = box.offsetWidth, bh = box.offsetHeight;
    let left = Math.min(Math.max(8, rect.left), window.innerWidth - bw - 8);
    let top = rect.bottom + 6;
    if (top + bh > window.innerHeight - 8) top = Math.max(8, rect.top - bh - 6);
    box.style.left = left + "px";
    box.style.top = top + "px";
  }

  function hide() {
    clearTimeout(timer);
    currentKey = null;
    if (box) box.style.display = "none";
  }

  // ---- Find the word (or selection) under the cursor ----
  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      return p ? { node: p.offsetNode, offset: p.offset } : null;
    }
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      return r ? { node: r.startContainer, offset: r.startOffset } : null;
    }
    return null;
  }

  function inRect(r, x, y) {
    return x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1;
  }

  function targetAt(x, y) {
    // 1) Selected phrase under the cursor wins.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) {
      const range = sel.getRangeAt(0);
      const rects = [...range.getClientRects()];
      if (rects.some((r) => inRect(r, x, y))) {
        const text = sel.toString().trim().slice(0, 500);
        return { text, rect: range.getBoundingClientRect() };
      }
    }
    // 2) Otherwise the single word under the cursor.
    const c = caretAt(x, y);
    if (!c || !c.node || c.node.nodeType !== Node.TEXT_NODE) return null;
    const s = c.node.data;
    let a = Math.min(c.offset, s.length), b = a;
    while (a > 0 && WORD_CHAR.test(s[a - 1])) a--;
    while (b < s.length && WORD_CHAR.test(s[b])) b++;
    const word = s.slice(a, b).replace(/^[-'’]+|[-'’]+$/g, "");
    if (!word || word.length > MAX_WORD || !/\p{L}/u.test(word)) return null;
    const range = document.createRange();
    range.setStart(c.node, a);
    range.setEnd(c.node, b);
    // The caret API snaps to the nearest text; make sure the cursor is really on the word.
    const hit = [...range.getClientRects()].find((r) => inRect(r, x, y));
    if (!hit) return null;
    return { text: word, rect: range.getBoundingClientRect() };
  }

  // ---- Event handling ----
  let timer = null;
  let currentKey = null;
  let lastRect = null;

  document.addEventListener(
    "mousemove",
    (e) => {
      if (!settings.enabled) return;
      // Still inside the word we already translated: keep the tooltip.
      if (lastRect && currentKey && inRect(lastRect, e.clientX, e.clientY)) return;
      if (currentKey) hide();
      clearTimeout(timer);
      timer = setTimeout(() => {
        const t = targetAt(e.clientX, e.clientY);
        if (!t) return;
        // After the extension is updated or reloaded, this old copy of the script stays in open
        // tabs but can no longer reach the background; go quiet instead of throwing on every hover.
        if (!chrome.runtime?.id) {
          settings.enabled = false;
          return;
        }
        const key = t.text;
        currentKey = key;
        lastRect = t.rect;
        chrome.runtime.sendMessage(
          { type: "translate", text: t.text, target: settings.target },
          (res) => {
            if (chrome.runtime.lastError || currentKey !== key) return;
            if (res?.ok && res.translated && res.translated.toLowerCase() !== t.text.toLowerCase()) {
              show(t.rect, res.translated, res.source);
            } else if (!res?.ok) {
              show(t.rect, "⚠ " + (res?.error || "translation failed"), "");
            } else {
              hide();
            }
          }
        );
      }, settings.delay);
    },
    { passive: true }
  );

  for (const ev of ["scroll", "mousedown", "keydown", "blur"]) {
    window.addEventListener(ev, hide, { passive: true, capture: true });
  }
})();
