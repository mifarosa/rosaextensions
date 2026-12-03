const LANGS = {
  tr: "Türkçe", en: "English", de: "Deutsch", fr: "Français", es: "Español",
  it: "Italiano", pt: "Português", ru: "Русский", ar: "العربية", ja: "日本語",
  ko: "한국어", "zh-CN": "中文 (简体)", nl: "Nederlands", pl: "Polski", uk: "Українська",
};
const DEFAULTS = { enabled: true, target: "tr", delay: 300 };
const $ = (id) => document.getElementById(id);

for (const [code, name] of Object.entries(LANGS)) {
  $("target").add(new Option(name, code));
}

chrome.storage.sync.get(DEFAULTS, (s) => {
  $("enabled").checked = s.enabled;
  $("target").value = s.target;
  $("delay").value = s.delay;
  $("dv").textContent = s.delay;
});

$("enabled").onchange = (e) => chrome.storage.sync.set({ enabled: e.target.checked });
$("target").onchange = (e) => chrome.storage.sync.set({ target: e.target.value });
$("delay").oninput = (e) => {
  $("dv").textContent = e.target.value;
  chrome.storage.sync.set({ delay: Number(e.target.value) });
};
