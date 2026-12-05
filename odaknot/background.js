/*
 * OdakNot — service worker.
 * Handles keyboard commands (Alt+N / Alt+F) and relays popup actions to the
 * content script of a tab. If the content script is not present yet (tab was
 * opened before the extension was installed/reloaded) it is injected on demand.
 */
'use strict';

const COMMAND_TO_MESSAGE = {
  'toggle-note': 'odaknot:toggle-note',
  'toggle-focus': 'odaknot:toggle-focus',
};

const POPUP_ACTION_TO_MESSAGE = {
  'toggle-note': 'odaknot:toggle-note',
  'open-note': 'odaknot:open-note',
  'toggle-focus': 'odaknot:toggle-focus',
  'get-state': 'odaknot:get-state',
};

/** Sends a message to the top frame of a tab, injecting content.js first if needed. */
async function sendToTab(tabId, type) {
  const message = { type };
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch (_) {
    // No listener yet: try to inject the content script once, then retry.
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch (err) {
    // chrome://, Chrome Web Store, PDF viewer, etc. cannot be scripted.
    return { ok: false, error: 'unsupported', detail: String((err && err.message) || err) };
  }
}

/** Shows a short red "!" on the toolbar icon to tell the user the page is unsupported. */
async function flashBadge(tabId) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#d64545' });
    await chrome.action.setBadgeText({ tabId, text: '!' });
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    }, 1800);
  } catch (_) {
    // The tab may have been closed in the meantime.
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  const type = COMMAND_TO_MESSAGE[command];
  if (!type) return;

  let target = tab;
  if (!target || target.id == null) {
    [target] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  }
  if (!target || target.id == null) return;

  const result = await sendToTab(target.id, type);
  if (!result || !result.ok) flashBadge(target.id);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'odaknot:bg-action') return false;

  const type = POPUP_ACTION_TO_MESSAGE[msg.action];
  if (!type || typeof msg.tabId !== 'number') {
    sendResponse({ ok: false, error: 'bad-request' });
    return false;
  }

  sendToTab(msg.tabId, type).then(sendResponse);
  return true; // keep the channel open for the async response
});
