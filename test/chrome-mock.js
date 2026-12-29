function createStorageArea() {
  let data = {};
  // Optional test hook. When a gate is installed, every get/set/remove awaits
  // gate(op) before it touches `data`. A test can return a promise it resolves
  // at a chosen point to park one caller mid-update and let another complete --
  // the interleave a synchronously-resolving mock can never produce on its own
  // (issue #53). No gate means the ops resolve as before.
  let gate = null;
  const pass = async () => {};
  return {
    get: async (keys) => {
      await (gate ? gate('get') : pass());
      if (typeof keys === 'string') {
        return { [keys]: data[keys] };
      }
      const result = {};
      for (const [key, defaultValue] of Object.entries(keys)) {
        result[key] = key in data ? data[key] : defaultValue;
      }
      return result;
    },
    set: async (items) => {
      await (gate ? gate('set') : pass());
      Object.assign(data, items);
    },
    remove: async (keys) => {
      await (gate ? gate('remove') : pass());
      const keyList = Array.isArray(keys) ? keys : [keys];
      keyList.forEach((k) => delete data[k]);
    },
    _reset: () => { data = {}; },
    _data: () => ({ ...data }),
    // Install (or clear with null) the deferral gate described above.
    _gate: (fn) => { gate = fn; },
  };
}

function createEventTarget() {
  const listeners = [];
  return {
    addListener: (fn) => { listeners.push(fn); },
    removeListener: (fn) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    _listeners: listeners,
  };
}

let nextTabId = 100;

globalThis.chrome = {
  storage: {
    sync: createStorageArea(),
    local: createStorageArea(),
    session: createStorageArea(),
  },
  runtime: {
    id: 'test-extension-id',
    getManifest: () => ({ version: '1.0.0' }),
    sendMessage: (_msg, callback) => {
      if (callback) callback({ urls: [] });
    },
    onInstalled: createEventTarget(),
    onStartup: createEventTarget(),
    onMessage: createEventTarget(),
    onMessageExternal: createEventTarget(),
    openOptionsPage: () => {},
    getContexts: async () => [],
  },
  contextMenus: {
    create: () => {},
    removeAll: (cb) => { if (cb) cb(); },
    onClicked: createEventTarget(),
  },
  tabs: {
    create: async (options) => ({ id: nextTabId++, status: 'complete', ...options }),
    get: async (tabId) => ({ id: tabId, status: 'complete' }),
    remove: async () => {},
    query: async () => [],
    sendMessage: async () => ({}),
    onUpdated: createEventTarget(),
    onRemoved: createEventTarget(),
  },
  downloads: {
    download: async () => 1,
    show: () => {},
    resume: async () => {},
    onChanged: createEventTarget(),
    // Returns no filename by default, which is the real pre-assignment state rather
    // than a convenient one. Tests that need lifecycle state or the final filename
    // override this with a complete DownloadItem-shaped record.
    search: async () => [{}],
    onErased: createEventTarget(),
  },
  notifications: {
    create: () => {},
  },
  permissions: {
    contains: async () => false,
    // Granted by default in tests; a test can override to simulate a denial.
    request: async () => true,
    remove: async () => true,
    // No optional origins granted by default, which is the state a fresh
    // install is in.
    getAll: async () => ({ permissions: [], origins: [] }),
    onAdded: createEventTarget(),
    onRemoved: createEventTarget(),
  },
  webRequest: {
    onCompleted: createEventTarget(),
  },
  scripting: {
    executeScript: async () => [],
    // Registered scripts persist across sessions in Chrome, and registering an
    // id that already exists rejects the whole batch. Both matter to the
    // reconcile in background.js, so the mock keeps the state and the error.
    _registered: [],
    getRegisteredContentScripts: async () => [...globalThis.chrome.scripting._registered],
    registerContentScripts: async (scripts) => {
      const existing = new Set(globalThis.chrome.scripting._registered.map((s) => s.id));
      const clash = scripts.find((s) => existing.has(s.id));
      if (clash) throw new Error(`Duplicate script ID '${clash.id}'`);
      globalThis.chrome.scripting._registered.push(...scripts);
    },
    unregisterContentScripts: async ({ ids }) => {
      globalThis.chrome.scripting._registered = globalThis.chrome.scripting._registered
        .filter((s) => !ids.includes(s.id));
    },
  },
  offscreen: {
    createDocument: async () => {},
    closeDocument: async () => {},
    hasDocument: async () => false,
  },
};

// URL blob helpers (not present in the jsdom/node test env by default)
if (!globalThis.URL.createObjectURL) {
  globalThis.URL.createObjectURL = () => 'blob:mock/00000000-0000-0000-0000-000000000000';
}
if (!globalThis.URL.revokeObjectURL) {
  globalThis.URL.revokeObjectURL = () => {};
}

// navigator.clipboard
if (!globalThis.navigator) globalThis.navigator = {};
globalThis.navigator.clipboard = { writeText: async () => {} };

// Simple installable fetch mock. Tests call installFetch(map|fn); resetFetch() clears it.
globalThis.__fetchResponses = null;
globalThis.installFetch = (handler) => { globalThis.__fetchResponses = handler; };
globalThis.resetFetch = () => { globalThis.__fetchResponses = null; };
globalThis.fetch = async (url) => {
  const h = globalThis.__fetchResponses;
  const spec = typeof h === 'function' ? h(url) : (h ? h[url] : null);
  if (!spec) return { ok: false, status: 404, json: async () => ({}) };
  return {
    ok: spec.status ? spec.status >= 200 && spec.status < 400 : true,
    status: spec.status || 200,
    json: async () => spec.json,
    blob: async () => spec.blob || new Blob([]),
  };
};
