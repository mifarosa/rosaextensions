// Service worker: performs translation requests (avoids page CORS/CSP limits).
const cache = new Map();
const MAX_CACHE = 500;
const MAX_TEXT = 500;
const TIMEOUT_MS = 8000;

async function translate(text, target) {
  const key = target + "\n" + text;
  if (cache.has(key)) return cache.get(key);

  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t" +
    "&tl=" + encodeURIComponent(target) +
    "&q=" + encodeURIComponent(text);
  // A hung request would leave the tooltip waiting forever; give up after a few seconds.
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = await res.json();

  // Response shape: [[[translated, original, ...], ...], null, detectedLang]
  const translated = (data[0] || []).map((seg) => seg[0]).join("");
  const result = { translated, source: data[2] || "" };

  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "translate") return false;
  if (typeof msg.text !== "string" || typeof msg.target !== "string" || !msg.text.trim()) {
    sendResponse({ ok: false, error: "bad request" });
    return false;
  }
  translate(msg.text.slice(0, MAX_TEXT), msg.target)
    .then((r) => sendResponse({ ok: true, ...r }))
    .catch((e) =>
      sendResponse({ ok: false, error: e?.name === "TimeoutError" ? "timed out" : String(e?.message || e) })
    );
  return true; // keep the channel open for the async response
});
