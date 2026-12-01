'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = readFileSync(path.join(__dirname, 'popup.js'), 'utf8');
const html = readFileSync(path.join(__dirname, 'popup.html'), 'utf8');
const css = readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
const optionIds = ['cookies', 'cache', 'cacheStorage', 'localStorage', 'serviceWorkers', 'indexedDB'];
const origin = 'https://app.example.test:8443';

function createPopup(overrides = {}) {
  const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => {
    const classes = new Set();
    return [id, {
      checked: optionIds.includes(id),
      disabled: false,
      hidden: false,
      textContent: '',
      className: '',
      attributes: {},
      listeners: {},
      classList: { toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) },
      closest() { return this; },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(name, handler) { this.listeners[name] = handler; },
    }];
  }));
  const calls = { removals: [], reloads: [], writes: [] };
  const state = { tab: { id: 7, url: `${origin}/dashboard?token=not-displayed` }, saved: {} };
  const chrome = {
    tabs: {
      query: async () => [state.tab],
      get: async () => state.tab,
      reload: async (id) => { calls.reloads.push(id); },
    },
    storage: { local: {
      get: async () => state.saved,
      set: async (value) => { calls.writes.push(JSON.parse(JSON.stringify(value))); },
    } },
    browsingData: { remove: async (options, types) => {
      calls.removals.push(JSON.parse(JSON.stringify({ options, types })));
    } },
  };
  const errors = [];
  const document = {
    getElementById(id) {
      assert.ok(elements[id], `Missing HTML element: ${id}`);
      return elements[id];
    },
    addEventListener(name, handler) { this[name] = handler; },
  };
  const context = vm.createContext({ chrome, document, URL, console: { error: (...args) => errors.push(args) } });
  vm.runInContext(script, context);
  overrides.setup?.({ chrome, state, calls });
  return {
    elements, calls, state, chrome, errors,
    initialize: () => document.DOMContentLoaded(),
    clear: () => context.clearSelectedData(),
    click: (id) => elements[id].listeners.click(),
    change: (id, checked) => {
      elements[id].checked = checked;
      elements[id].listeners.change();
    },
    saved: () => vm.runInContext('optionsWrite', context),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('popup has a readable minimum width instead of collapsing in narrow viewports', () => {
  const bodyRule = css.match(/body\s*\{([^}]+)\}/)[1];
  assert.match(bodyRule, /min-width:\s*320px\s*;/);
  assert.match(bodyRule, /width:\s*390px\s*;/);
});

test('detects exact origin without displaying paths or query parameters', async () => {
  const popup = createPopup();
  await popup.initialize();
  assert.equal(popup.elements.siteInfo.textContent, 'app.example.test:8443');
  assert.equal(popup.elements.siteOrigin.textContent, origin);
  assert.equal(popup.elements.siteOrigin.title, origin);
  assert.equal(popup.elements.clearBtn.disabled, false);
  assert.equal(popup.elements.selectionCount.textContent, '6 of 6');
  assert.equal(popup.elements.options.attributes['aria-busy'], 'false');
});

test('locks controls while initialization is pending', async () => {
  const gate = deferred();
  const popup = createPopup({ setup: ({ chrome }) => { chrome.storage.local.get = () => gate.promise; } });
  const pending = popup.initialize();
  assert.equal(popup.elements.options.disabled, true);
  assert.equal(popup.elements.clearBtn.disabled, true);
  assert.equal(popup.elements.options.attributes['aria-busy'], 'true');
  gate.resolve({});
  await pending;
  assert.equal(popup.elements.options.disabled, false);
});

test('restores only known boolean preferences', async () => {
  const popup = createPopup({ setup: ({ state }) => {
    state.saved = { selectedOptions: { cookies: false, cache: 'false', history: true, indexedDB: false } };
  } });
  await popup.initialize();
  assert.equal(popup.elements.cookies.checked, false);
  assert.equal(popup.elements.cache.checked, true);
  assert.equal(popup.elements.indexedDB.checked, false);
  assert.equal(popup.elements.selectionCount.textContent, '4 of 6');
  assert.equal(popup.elements.cookieNote.hidden, true);
  assert.equal(popup.elements.storageNote.hidden, false);
});

test('ignores corrupt array preferences', async () => {
  const popup = createPopup({ setup: ({ state }) => { state.saved = { selectedOptions: [] }; } });
  await popup.initialize();
  assert.equal(popup.elements.selectionCount.textContent, '6 of 6');
});

test('restored empty selection cannot start a cleanup', async () => {
  const popup = createPopup({ setup: ({ state }) => {
    state.saved = { selectedOptions: Object.fromEntries(optionIds.map((id) => [id, false])) };
  } });
  await popup.initialize();
  assert.equal(popup.elements.clearBtn.disabled, true);
  assert.equal(popup.elements.selectNoneBtn.disabled, true);
  assert.match(popup.elements.status.textContent, /Select at least one/);
  await popup.clear();
  assert.equal(popup.calls.removals.length, 0);
});

for (const url of ['chrome://settings', 'file:///tmp/site.html', 'about:blank', 'data:text/html,hello', 'not a URL', undefined]) {
  test(`rejects unsupported or invalid tab URL: ${url}`, async () => {
    const popup = createPopup({ setup: ({ state }) => { state.tab.url = url; } });
    await popup.initialize();
    assert.equal(popup.elements.clearBtn.disabled, true);
    assert.equal(popup.elements.options.disabled, true);
    assert.equal(popup.elements.options.attributes['aria-busy'], 'false');
    assert.equal(popup.elements.status.className, 'status error');
    await popup.clear();
    assert.equal(popup.calls.removals.length, 0);
  });
}

test('handles missing active tabs and query failures', async () => {
  for (const query of [async () => [], async () => { throw new Error('Query failed'); }]) {
    const popup = createPopup({ setup: ({ chrome }) => { chrome.tabs.query = query; } });
    await popup.initialize();
    assert.equal(popup.elements.clearBtn.disabled, true);
    assert.equal(popup.elements.status.className, 'status error');
  }
});

test('never targets an unspecified tab ID', async () => {
  const popup = createPopup({ setup: ({ state }) => { delete state.tab.id; } });
  await popup.initialize();
  await popup.clear();
  assert.equal(popup.calls.removals.length, 0);
  assert.equal(popup.calls.reloads.length, 0);
});

test('bulk selection updates count, scope, disabled actions, and preferences', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.click('selectNoneBtn');
  assert.equal(popup.elements.selectionCount.textContent, '0 of 6');
  assert.equal(popup.elements.clearBtn.disabled, true);
  assert.equal(popup.elements.cookieNote.hidden, true);
  popup.click('selectAllBtn');
  await popup.saved();
  assert.equal(popup.elements.selectionCount.textContent, '6 of 6');
  assert.equal(popup.elements.selectAllBtn.disabled, true);
  assert.deepEqual(popup.calls.writes.map((entry) => Object.values(entry.selectedOptions)), [
    Array(6).fill(false), Array(6).fill(true),
  ]);
});

test('serializes preference writes so older selections cannot finish last', async () => {
  const gate = deferred();
  let writes = 0;
  const popup = createPopup({ setup: ({ chrome }) => {
    chrome.storage.local.set = async () => { writes += 1; if (writes === 1) await gate.promise; };
  } });
  await popup.initialize();
  popup.change('cookies', false);
  popup.change('cookies', true);
  await Promise.resolve();
  assert.equal(writes, 1);
  gate.resolve();
  await popup.saved();
  assert.equal(writes, 2);
});

test('handles async preference rejection and recovers on the next write', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.chrome.storage.local.set = async () => { throw new Error('Storage full'); };
  popup.change('cookies', false);
  await popup.saved();
  assert.match(popup.elements.preferenceStatus.textContent, /Could not save/);
  assert.equal(popup.elements.clearBtn.disabled, false);
  popup.chrome.storage.local.set = async () => {};
  popup.change('cookies', true);
  await popup.saved();
  assert.equal(popup.elements.preferenceStatus.textContent, '');
});

test('preference restore failure leaves cleanup usable with a warning', async () => {
  const popup = createPopup({ setup: ({ chrome }) => {
    chrome.storage.local.get = async () => { throw new Error('Storage unavailable'); };
  } });
  await popup.initialize();
  assert.equal(popup.elements.clearBtn.disabled, false);
  assert.match(popup.elements.preferenceStatus.textContent, /Default options/);
});

test('clears only selected supported types for the exact origin and reloads the explicit tab', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.click('selectNoneBtn');
  popup.change('cache', true);
  popup.change('indexedDB', true);
  await popup.clear();
  assert.deepEqual(popup.calls.removals, [
    { options: { origins: [origin] }, types: { cache: true } },
    { options: { origins: [origin] }, types: { indexedDB: true } },
  ]);
  assert.deepEqual(popup.calls.reloads, [7]);
  assert.equal(popup.elements.status.className, 'status success');
  assert.equal(popup.elements.options.disabled, false);
  assert.equal(popup.elements.options.attributes['aria-busy'], 'false');
});

test('guards duplicate cleanup calls and bulk selection while busy', async () => {
  const gate = deferred();
  const popup = createPopup({ setup: ({ chrome }) => { chrome.tabs.get = () => gate.promise; } });
  await popup.initialize();
  const pending = popup.clear();
  assert.equal(popup.elements.clearBtn.disabled, true);
  assert.equal(popup.elements.options.disabled, true);
  assert.equal(popup.elements.selectNoneBtn.disabled, true);
  assert.equal(popup.elements.options.attributes['aria-busy'], 'true');
  popup.click('selectNoneBtn');
  await popup.clear();
  assert.equal(popup.elements.selectionCount.textContent, '6 of 6');
  gate.resolve(popup.state.tab);
  await pending;
  assert.equal(popup.calls.removals.length, 6);
  assert.equal(popup.calls.reloads.length, 1);
});

test('continues after an individual removal failure and reports partial success without reloading', async () => {
  const popup = createPopup();
  await popup.initialize();
  const remove = popup.chrome.browsingData.remove;
  popup.chrome.browsingData.remove = async (options, types) => {
    await remove(options, types);
    if (types.cache) throw new Error('Cache failed');
  };
  await popup.clear();
  assert.equal(popup.calls.removals.length, 6);
  assert.deepEqual(popup.calls.reloads, []);
  assert.match(popup.elements.status.textContent, /Some data was cleared.*browser cache/);
  assert.equal(popup.elements.status.className, 'status error');
  assert.equal(popup.elements.clearBtn.disabled, false);
});

test('all failed removals do not claim that data was cleared', async () => {
  const popup = createPopup({ setup: ({ chrome }) => {
    chrome.browsingData.remove = async () => { throw new Error('Removal failed'); };
  } });
  await popup.initialize();
  await popup.clear();
  assert.match(popup.elements.status.textContent, /^Cleanup failed/);
  assert.deepEqual(popup.calls.reloads, []);
});

test('navigation before cleanup blocks deletion and stops the loading state', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.state.tab = { id: 7, url: 'https://different.example.test/' };
  await popup.clear();
  assert.equal(popup.calls.removals.length, 0);
  assert.match(popup.elements.status.textContent, /site changed/i);
  assert.equal(popup.elements.clearBtn.disabled, true);
  assert.equal(popup.elements.options.attributes['aria-busy'], 'false');
});

test('same-origin path navigation remains a valid cleanup target', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.state.tab.url = `${origin}/another-path`;
  await popup.clear();
  assert.equal(popup.calls.removals.length, 6);
  assert.deepEqual(popup.calls.reloads, [7]);
});

test('navigation during cleanup skips reload without retargeting removal', async () => {
  const popup = createPopup();
  await popup.initialize();
  const remove = popup.chrome.browsingData.remove;
  popup.chrome.browsingData.remove = async (options, types) => {
    await remove(options, types);
    popup.state.tab = { id: 7, url: 'https://different.example.test/' };
  };
  await popup.clear();
  assert.equal(popup.calls.removals.length, 6);
  assert.ok(popup.calls.removals.every((call) => call.options.origins[0] === origin));
  assert.deepEqual(popup.calls.reloads, []);
  assert.match(popup.elements.status.textContent, /not reloaded/);
  assert.equal(popup.elements.clearBtn.disabled, true);
});

test('closed or inaccessible tab blocks cleanup safely', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.chrome.tabs.get = async () => { throw new Error('Tab closed'); };
  await popup.clear();
  assert.equal(popup.calls.removals.length, 0);
  assert.match(popup.elements.status.textContent, /no longer available/);
  assert.equal(popup.elements.clearBtn.disabled, true);
});

test('reload failures preserve the successful cleanup result', async () => {
  const popup = createPopup();
  await popup.initialize();
  popup.chrome.tabs.reload = async () => { throw new Error('Reload failed'); };
  await popup.clear();
  assert.equal(popup.calls.removals.length, 6);
  assert.equal(popup.elements.status.className, 'status warning');
  assert.match(popup.elements.status.textContent, /^Data cleared, but/);
  assert.equal(popup.elements.clearBtn.disabled, false);
});

for (const navigation of [{ pendingUrl: 'https://different.example.test/' }, { status: 'loading' }]) {
  test(`blocks cleanup during pending navigation: ${Object.keys(navigation)[0]}`, async () => {
    const popup = createPopup();
    await popup.initialize();
    Object.assign(popup.state.tab, navigation);
    await popup.clear();
    assert.equal(popup.calls.removals.length, 0);
    assert.equal(popup.calls.reloads.length, 0);
    assert.equal(popup.elements.clearBtn.disabled, true);
    assert.match(popup.elements.status.textContent, /still loading/);
  });

  test(`skips reload during pending navigation: ${Object.keys(navigation)[0]}`, async () => {
    const popup = createPopup();
    await popup.initialize();
    const remove = popup.chrome.browsingData.remove;
    popup.chrome.browsingData.remove = async (options, types) => {
      await remove(options, types);
      Object.assign(popup.state.tab, navigation);
    };
    await popup.clear();
    assert.equal(popup.calls.removals.length, 6);
    assert.equal(popup.calls.reloads.length, 0);
    assert.equal(popup.elements.clearBtn.disabled, true);
    assert.match(popup.elements.status.textContent, /still loading.*not reloaded/);
  });
}

test('initial loading tabs show a stable unavailable state', async () => {
  const popup = createPopup({ setup: ({ state }) => { state.tab.status = 'loading'; } });
  await popup.initialize();
  assert.match(popup.elements.status.textContent, /still loading/);
  assert.equal(popup.elements.clearBtn.disabled, true);
  assert.equal(popup.elements.options.attributes['aria-busy'], 'false');
});

test('busy semantics never cover the live progress region', async () => {
  const gate = deferred();
  const popup = createPopup({ setup: ({ chrome }) => { chrome.tabs.get = () => gate.promise; } });
  await popup.initialize();
  const pending = popup.clear();
  assert.equal(popup.elements.popup.attributes['aria-busy'], undefined);
  assert.equal(popup.elements.popup.attributes['data-busy'], 'true');
  assert.equal(popup.elements.options.attributes['aria-busy'], 'true');
  assert.equal(popup.elements.status.attributes['aria-busy'], undefined);
  gate.resolve(popup.state.tab);
  await pending;
  assert.equal(popup.elements.popup.attributes['data-busy'], 'false');
});

test('tab closure after removal is reported as a reload warning', async () => {
  let checks = 0;
  const popup = createPopup({ setup: ({ chrome, state }) => {
    chrome.tabs.get = async () => { if (++checks > 1) throw new Error('Tab closed'); return state.tab; };
  } });
  await popup.initialize();
  await popup.clear();
  assert.equal(popup.calls.removals.length, 6);
  assert.deepEqual(popup.calls.reloads, []);
  assert.equal(popup.elements.status.className, 'status warning');
});
