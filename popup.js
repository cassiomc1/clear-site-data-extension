'use strict';

const OPTION_IDS = ['cookies', 'cache', 'cacheStorage', 'localStorage', 'serviceWorkers', 'indexedDB'];
const LABELS = {
  cookies: 'cookies',
  cache: 'browser cache',
  cacheStorage: 'Cache Storage',
  localStorage: 'Local Storage',
  serviceWorkers: 'Service Workers',
  indexedDB: 'IndexedDB',
};
const STORAGE_KEY = 'selectedOptions';
const els = {};
let targetTab;
let targetOrigin;
let ready = false;
let busy = false;
let loading = true;
let optionsWrite = Promise.resolve();

function setStatus(message, kind = '') {
  els.status.textContent = message;
  els.status.className = kind ? `status ${kind}` : 'status';
}

function getSelectedIds() {
  return OPTION_IDS.filter((id) => els[id].checked);
}

function updateControls() {
  const count = getSelectedIds().length;
  els.popup.setAttribute('data-busy', String(busy || loading));
  els.options.setAttribute('aria-busy', String(busy || loading));
  els.options.disabled = busy || !ready;
  els.clearBtn.disabled = busy || !ready || count === 0;
  els.selectAllBtn.disabled = busy || !ready || count === OPTION_IDS.length;
  els.selectNoneBtn.disabled = busy || !ready || count === 0;
  els.selectionCount.textContent = `${count} of ${OPTION_IDS.length}`;
  els.clearLabel.textContent = busy ? 'Clearing site data…' : count ? 'Clear selected data' : 'Select data to clear';
  els.cookieNote.hidden = !els.cookies.checked;
  els.storageNote.hidden = els.cookies.checked;
  for (const id of OPTION_IDS) {
    els[id].closest('label').classList.toggle('selected', els[id].checked);
  }
}

function getOriginFromTab(tab) {
  if (tab && (tab.pendingUrl || tab.status === 'loading')) {
    throw new Error('This tab is still loading. Wait for it to finish and reopen the extension.');
  }
  if (!tab || !tab.url) {
    throw new Error('Open a regular web page to clear its data.');
  }
  let url;
  try {
    url = new URL(tab.url);
  } catch {
    throw new Error('This tab has an invalid URL. Open a regular web page.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Browser pages and local files cannot be cleared. Open a website.');
  }
  return url.origin;
}

function saveOptions() {
  const state = Object.fromEntries(OPTION_IDS.map((id) => [id, els[id].checked]));
  optionsWrite = optionsWrite
    .then(() => chrome.storage.local.set({ [STORAGE_KEY]: state }))
    .then(() => {
      els.preferenceStatus.textContent = '';
    }, (err) => {
      console.error('Failed to save options:', err);
      els.preferenceStatus.textContent = 'Could not save your selection. It may reset next time.';
    });
  return optionsWrite;
}

async function restoreOptions() {
  try {
    const saved = await chrome.storage.local.get(STORAGE_KEY);
    const options = saved[STORAGE_KEY];
    if (!options || typeof options !== 'object' || Array.isArray(options)) return;
    for (const id of OPTION_IDS) {
      if (typeof options[id] === 'boolean') els[id].checked = options[id];
    }
  } catch (err) {
    console.error('Failed to restore options:', err);
    els.preferenceStatus.textContent = 'Could not load your selection. Default options are shown.';
  }
}

async function clearSelectedData() {
  if (busy || !ready) return;
  const dataTypes = getSelectedIds();
  if (!dataTypes.length) {
    setStatus('Select at least one data type to continue.');
    return;
  }

  busy = true;
  updateControls();
  setStatus('Checking the target site…', 'progress');

  try {
    let currentOrigin;
    try {
      currentOrigin = getOriginFromTab(await chrome.tabs.get(targetTab.id));
    } catch (err) {
      console.error('Could not verify target tab:', err);
      ready = false;
      setStatus('The tab is no longer available or is still loading. Wait, then reopen the extension.', 'error');
      return;
    }
    if (currentOrigin !== targetOrigin) {
      ready = false;
      setStatus('The site changed. Reopen the extension to clear the new site.', 'warning');
      return;
    }

    const failed = [];
    for (const [step, id] of dataTypes.entries()) {
      setStatus(`Removing ${LABELS[id]}… ${step + 1} of ${dataTypes.length}`, 'progress');
      try {
        await chrome.browsingData.remove({ origins: [targetOrigin] }, { [id]: true });
      } catch (err) {
        console.error(`Failed to remove ${id}:`, err);
        failed.push(LABELS[id]);
      }
    }

    if (failed.length) {
      const prefix = failed.length === dataTypes.length ? 'Cleanup failed.' : 'Some data was cleared.';
      setStatus(`${prefix} Could not remove ${failed.join(', ')}. Try again.`, 'error');
      return;
    }

    setStatus('Selected data cleared. Reloading the tab…', 'success');
    try {
      const tab = await chrome.tabs.get(targetTab.id);
      if (tab.pendingUrl || tab.status === 'loading') {
        ready = false;
        setStatus('Data cleared. The tab is still loading, so it was not reloaded.', 'warning');
        return;
      }
      if (getOriginFromTab(tab) !== targetOrigin) {
        ready = false;
        setStatus('Data cleared. The site changed, so the tab was not reloaded.', 'warning');
        return;
      }
      await chrome.tabs.reload(targetTab.id);
      setStatus('Selected data cleared. The tab was reloaded.', 'success');
    } catch (err) {
      console.error('Failed to reload target tab:', err);
      setStatus('Data cleared, but the tab could not be reloaded.', 'warning');
    }
  } finally {
    busy = false;
    updateControls();
  }
}

function selectionChanged() {
  updateControls();
  setStatus(getSelectedIds().length ? 'The tab reloads after clearing.' : 'Select at least one data type to continue.');
  saveOptions();
}

function cacheElements() {
  for (const id of [
    'popup', 'siteInfo', 'siteOrigin', 'options', 'selectionCount', 'cookieNote',
    'storageNote', 'clearBtn', 'clearLabel', 'selectAllBtn', 'selectNoneBtn',
    'status', 'preferenceStatus', ...OPTION_IDS,
  ]) {
    els[id] = document.getElementById(id);
  }
}

function wireEvents() {
  els.clearBtn.addEventListener('click', clearSelectedData);
  els.selectAllBtn.addEventListener('click', () => {
    if (busy || !ready) return;
    for (const id of OPTION_IDS) els[id].checked = true;
    selectionChanged();
  });
  els.selectNoneBtn.addEventListener('click', () => {
    if (busy || !ready) return;
    for (const id of OPTION_IDS) els[id].checked = false;
    selectionChanged();
  });
  for (const id of OPTION_IDS) els[id].addEventListener('change', selectionChanged);
}

async function initializePopup() {
  cacheElements();
  updateControls();
  wireEvents();
  await restoreOptions();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const origin = getOriginFromTab(tab);
    if (!Number.isInteger(tab.id) || tab.id < 0) throw new Error('Could not identify the active tab. Reopen the extension.');
    targetTab = tab;
    targetOrigin = origin;
    els.siteInfo.textContent = new URL(origin).host;
    els.siteInfo.title = new URL(origin).host;
    els.siteOrigin.textContent = origin;
    els.siteOrigin.title = origin;
    ready = true;
    if (!getSelectedIds().length) setStatus('Select at least one data type to continue.');
  } catch (err) {
    console.error('Failed to identify target site:', err);
    els.siteInfo.textContent = 'No website selected';
    els.siteOrigin.textContent = 'Open the extension on a website';
    setStatus(err.message || 'Could not identify the site. Reopen the extension.', 'error');
  }

  loading = false;
  updateControls();
}

document.addEventListener('DOMContentLoaded', initializePopup);
