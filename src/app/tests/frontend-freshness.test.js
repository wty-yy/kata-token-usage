'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS_PATH = path.join(__dirname, '../public/app.js');
const APP_JS_SOURCE = fs.readFileSync(APP_JS_PATH, 'utf8');

function createMockClassList() {
  const set = new Set();
  return {
    add(...names) { for (const n of names) if (n) set.add(n); },
    remove(...names) { for (const n of names) set.delete(n); },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) { return set.has(name); },
    values() { return [...set]; }
  };
}

function createMockElement(id = '', tagName = 'div', withParent = true) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    id,
    tagName: tagName.toUpperCase(),
    textContent: '',
    innerHTML: '',
    value: '',
    title: '',
    hidden: id === 'notice',
    disabled: false,
    checked: false,
    dataset: {},
    style: {
      setProperty() {},
      removeProperty() {}
    },
    classList: createMockClassList(),
    children: [],
    childElementCount: 0,
    options: [],
    parentElement: withParent ? createMockElement('', 'div', false) : null,
    offsetWidth: 0,
    offsetHeight: 0,
    offsetLeft: 0,
    offsetTop: 0,
    clientWidth: 800,
    scrollWidth: 800,
    scrollLeft: 0,
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    setAttribute(name, val) { attrs.set(name, String(val)); },
    removeAttribute(name) { attrs.delete(name); },
    toggleAttribute(name, force) {
      const next = force === undefined ? !attrs.has(name) : Boolean(force);
      if (next) attrs.set(name, '');
      else attrs.delete(name);
      if (name === 'hidden') el.hidden = next;
      return next;
    },
    replaceChildren(...nodes) { this.children = nodes; this.childElementCount = nodes.length; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(type, event = {}) {
      const list = listeners.get(type) || [];
      return list.map((fn) => fn(event));
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest(selector) { return selector === '.provider-label' ? this.parentElement : null; },
    prepend() {},
    append() {},
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child) { this.children.push(child); return child; },
    remove() {},
    focus() {},
    getBoundingClientRect() { return { width: 700, height: 240, left: 0, top: 0, right: 700, bottom: 240 }; }
  };
  return el;
}

function makeStatsPayload({
  generatedAt = '2026-12-29T08:00:08.136Z',
  devices = [],
  demo = undefined,
  staleAfterMs = undefined
} = {}) {
  const mappedDevices = devices.map((d, idx) => ({
    id: d.id || `dev-${idx + 1}`,
    name: d.name || `Device ${idx + 1}`,
    platform: d.platform || 'linux',
    updatedAt: d.updatedAt ?? '2026-12-29T07:31:03.000Z',
    stale: d.stale ?? false,
    ...(d.staleAfterMs !== undefined ? { staleAfterMs: d.staleAfterMs } : {}),
    historyAvailable: true,
    activeDays: d.activeDays ?? 5,
    history: {
      daily: [{ date: '2026-12-29', tokens: 1000, cost: 0.05, messages: 2, perClient: { codex: { tokens: 1000, cost: 0.05 } }, perModel: { 'gpt-5': { tokens: 1000, cost: 0.05 } } }]
    },
    periods: {
      today: { totalTokens: 1000, costUsd: 0.05, clients: { codex: 1000 }, models: { 'gpt-5': 1000 } },
      month: { totalTokens: 1000, costUsd: 0.05, clients: { codex: 1000 }, models: { 'gpt-5': 1000 } },
      allTime: { totalTokens: 1000, costUsd: 0.05, clients: { codex: 1000 }, models: { 'gpt-5': 1000 } }
    }
  }));
  return {
    schemaVersion: 2,
    generatedAt,
    timeZone: 'Asia/Shanghai',
    ...(demo !== undefined ? { demo } : {}),
    ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
    users: [{
      id: 'wty',
      name: 'wty',
      periods: {
        today: { totalTokens: 1000, costUsd: 0.05, clients: { codex: 1000 }, models: { 'gpt-5': 1000 } },
        month: { totalTokens: 1000, costUsd: 0.05, clients: { codex: 1000 }, models: { 'gpt-5': 1000 } },
        allTime: { totalTokens: 1000, costUsd: 0.05, clients: { codex: 1000 }, models: { 'gpt-5': 1000 } }
      },
      devices: mappedDevices
    }],
    accounts: [],
    groups: [],
    history: {}
  };
}

function makeUploadsPayload(generatedAt = '2026-12-29T08:00:09.074Z') {
  return {
    generatedAt,
    timeZone: 'Asia/Shanghai',
    day: '2026-12-29',
    month: '2026-12',
    todayBytes: 1024,
    monthBytes: 4096,
    totalBytes: 8192,
    users: [{
      id: 'wty',
      name: 'wty',
      todayBytes: 1024,
      monthBytes: 4096,
      totalBytes: 8192,
      devices: []
    }]
  };
}

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) { return lower.get(String(name).toLowerCase()) ?? null; }
    },
    async json() { return typeof body === 'string' ? JSON.parse(body) : structuredClone(body); }
  };
}

function bootApp({
  nowMs = Date.parse('2026-12-29T09:45:00.000Z'),
  search = '',
  lang = 'zh',
  fetchImpl = null,
  clipboardImpl = null
} = {}) {
  let fakeNow = nowMs;
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };
  const docListeners = new Map();
  const winListeners = new Map();
  const intervals = [];
  const storage = new Map([['token-usage-language', lang]]);

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() { return fakeNow; }
  }

  const documentMock = {
    hidden: false,
    title: 'Token Usage',
    activeElement: null,
    documentElement: { lang: 'zh-CN', dataset: {}, classList: createMockClassList() },
    body: createMockElement('body', 'body'),
    getElementById: getEl,
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag) { return createMockElement('', tag); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    fonts: { ready: Promise.resolve() }
  };

  const windowMock = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    matchMedia: () => ({ matches: true }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {}
  };

  let currentFetch = fetchImpl || (async (url) => {
    if (url === '/api/public/uploads') return makeResponse(makeUploadsPayload());
    return makeResponse(makeStatsPayload());
  });

  const sandbox = {
    console,
    Date: FakeDate,
    Intl,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    JSON,
    RegExp,
    Error,
    Promise,
    URL,
    URLSearchParams,
    AbortSignal,
    performance: { now: () => fakeNow },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval(fn, ms) {
      const entry = { fn, ms };
      intervals.push(entry);
      return intervals.length;
    },
    clearInterval: () => {},
    location: {
      search,
      href: 'https://token.wty-yy.top/' + search,
      pathname: '/',
      origin: 'https://token.wty-yy.top'
    },
    history: {
      state: null,
      replaceState() {},
      pushState() {}
    },
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); }
    },
    navigator: {
      language: lang === 'zh' ? 'zh-CN' : 'en-US',
      languages: [lang === 'zh' ? 'zh-CN' : 'en-US'],
      clipboard: clipboardImpl || { async writeText() {} }
    },
    document: documentMock,
    window: windowMock,
    fetch: (url, opts) => currentFetch(url, opts)
  };
  sandbox.globalThis = sandbox;
  windowMock.document = documentMock;
  windowMock.location = sandbox.location;
  windowMock.navigator = sandbox.navigator;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(APP_JS_SOURCE, ctx, { filename: APP_JS_PATH });

  const api = vm.runInContext(`({
    state,
    isDeviceStale,
    relative,
    evaluateSnapshotFreshness,
    formatSnapshotStaleMessage,
    syncNotice,
    refreshFreshnessUI,
    renderDevices,
    refresh,
    refreshUploads,
    translatePage,
    setStatsData,
    DEVICE_STALE_AFTER_MS,
    SNAPSHOT_STALE_AFTER_MS,
    FRESHNESS_TICK_MS,
    getNoticeInternals: () => ({ snapshotSource, snapshotPublishedAt, networkNoticeKey, transientNoticeText }),
    setSnapshotMeta: (src, pubAt) => { snapshotSource = src; snapshotPublishedAt = pubAt; },
    setUploadData: (data) => { uploadData = data; }
  })`, ctx);

  return {
    api,
    getEl,
    documentMock,
    intervals,
    setNow(ms) { fakeNow = ms; },
    setFetch(fn) { currentFetch = fn; },
    dispatchDoc(type) {
      for (const fn of docListeners.get(type) || []) fn({});
    },
    async flushMicrotasks() {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
  };
}

test('isDeviceStale evaluates live device age, respects server stale flag, clock skew, and custom threshold', async () => {
  const baseNow = Date.parse('2026-12-29T09:31:03.000Z');
  const { api, flushMicrotasks } = bootApp({ nowMs: baseNow });
  await flushMicrotasks();

  assert.equal(api.DEVICE_STALE_AFTER_MS, 2 * 60 * 60 * 1000);
  // Fresh (< 2h) and stale:false -> not stale
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T07:31:04.000Z', stale: false }, baseNow), false);
  // Exact 2h boundary (7200s) with frozen stale:false -> stale (matches relative() showing 2h ago)
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T07:31:03.000Z', stale: false }, baseNow), true);
  // 2h15m old with frozen stale:false -> stale
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T07:16:03.000Z', stale: false }, baseNow), true);
  // Server-flagged stale:true even if updatedAt < 2h -> stale
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T09:20:00.000Z', stale: true }, baseNow), true);
  // Client clock behind updatedAt (future timestamp) -> not stale
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T10:00:00.000Z', stale: false }, baseNow), false);
  // Missing updatedAt with stale:false -> not stale; with stale:true -> stale
  assert.equal(api.isDeviceStale({ updatedAt: null, stale: false }, baseNow), false);
  assert.equal(api.isDeviceStale({ updatedAt: null, stale: true }, baseNow), true);
  // Custom per-device staleAfterMs threshold respected
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T08:40:00.000Z', stale: false, staleAfterMs: 30 * 60 * 1000 }, baseNow), true);
  assert.equal(api.isDeviceStale({ updatedAt: '2026-12-29T08:40:00.000Z', stale: false, staleAfterMs: 60 * 60 * 1000 }, baseNow), false);
});

test('frozen KV snapshot (origin 522) flips 2h+ devices to Awaiting sync and shows bilingual stale-snapshot banner', async () => {
  // Simulate exact incident: snapshot frozen at 16:00:08 CST (08:00:08Z), device synced at 15:31:03 CST (07:31:03Z), viewed at 17:45 CST (09:45Z)
  const viewNow = Date.parse('2026-12-29T09:45:00.000Z');
  const stats = makeStatsPayload({
    generatedAt: '2026-12-29T08:00:08.136Z',
    devices: [
      { id: 'd1', name: 'win-box', updatedAt: '2026-12-29T07:31:03.000Z', stale: false },
      { id: 'd2', name: 'recent-box', updatedAt: '2026-12-29T07:55:00.000Z', stale: false }
    ]
  });
  const uploads = makeUploadsPayload('2026-12-29T08:00:09.074Z');

  const env = bootApp({
    nowMs: viewNow,
    lang: 'zh',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') {
        return makeResponse(uploads, {
          headers: { 'x-hub-source': 'cloudflare-kv', 'x-hub-published-at': '2026-12-29T08:00:08.063637+00:00' }
        });
      }
      return makeResponse(stats, {
        headers: {
          etag: '"frozen-etag"',
          'x-hub-source': 'cloudflare-kv',
          'x-hub-published-at': '2026-12-29T08:00:08.063637+00:00'
        }
      });
    }
  });
  await env.flushMicrotasks();

  // d1 is 2h13m old -> MUST render as stale ("待更新") alongside "2小时前", NOT green "同步正常"
  // d2 is 1h50m old -> still within 2h -> "同步正常"
  const rowsHtml = env.getEl('devices-list').innerHTML;
  assert.match(rowsHtml, /win-box[\s\S]*?最近同步 2小时前[\s\S]*?<span class="status-pill stale">待更新<\/span>/);
  assert.match(rowsHtml, /recent-box[\s\S]*?最近同步 1小时前[\s\S]*?<span class="status-pill">同步正常<\/span>/);

  // Stale-snapshot warning banner MUST be visible in ZH
  const notice = env.getEl('notice');
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-stale-snapshot'), true);
  assert.match(notice.textContent, /公开快照自 .*起未更新/);
  assert.match(notice.textContent, /1h44m前/);
  assert.match(env.getEl('updated-at').title, /快照生成于/);

  // Clicking language toggle switches both notice banner and device status pills to EN
  env.getEl('language-toggle').dispatchEvent('click');
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-stale-snapshot'), true);
  assert.match(notice.textContent, /Public snapshot has not updated since /);
  assert.match(notice.textContent, /1h 44m ago/);
  const rowsEn = env.getEl('devices-list').innerHTML;
  assert.match(rowsEn, /win-box[\s\S]*?Last synced 2h ago[\s\S]*?<span class="status-pill stale">Awaiting sync<\/span>/);
  assert.match(rowsEn, /recent-box[\s\S]*?Last synced 1h ago[\s\S]*?<span class="status-pill">Synced<\/span>/);
});

test('periodic 60s tick and unchanged-ETag refresh flip crossing devices, reveal stale banner, and recover when KV push resumes', async () => {
  // Start at 16:05 CST (08:05Z): snapshot pushed 5m ago, device synced 1h40m ago (06:25Z)
  const t0 = Date.parse('2026-12-29T08:05:00.000Z');
  const stats = makeStatsPayload({
    generatedAt: '2026-12-29T08:00:08.000Z',
    devices: [{ id: 'd1', name: 'laptop', updatedAt: '2026-12-29T06:25:00.000Z', stale: false }]
  });
  let publishedAt = '2026-12-29T08:00:08.000Z';

  const env = bootApp({
    nowMs: t0,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(makeUploadsPayload(publishedAt));
      return makeResponse(stats, {
        headers: {
          etag: '"same-etag"',
          'x-hub-source': 'cloudflare-kv',
          'x-hub-published-at': publishedAt
        }
      });
    }
  });
  await env.flushMicrotasks();

  // Initially fresh: green Synced pill, no notice banner
  assert.match(env.getEl('devices-list').innerHTML, /<span class="status-pill">Synced<\/span>/);
  assert.equal(env.getEl('notice').hidden, true);

  // Locate the 60s freshness interval registered by app.js
  const tickInterval = env.intervals.find((i) => i.ms === env.api.FRESHNESS_TICK_MS);
  assert.ok(tickInterval, 'expected 60s freshness setInterval');

  // Advance clock +36m to 08:41Z: device is now 2h16m old (>2h) and snapshot is 41m old (>35m)
  env.setNow(Date.parse('2026-12-29T08:41:00.000Z'));
  tickInterval.fn();

  assert.match(env.getEl('devices-list').innerHTML, /Last synced 2h ago[\s\S]*?<span class="status-pill stale">Awaiting sync<\/span>/);
  assert.equal(env.getEl('notice').hidden, false);
  assert.equal(env.getEl('notice').classList.contains('is-stale-snapshot'), true);

  // Manual refresh while KV is STILL frozen (unchanged ETag!) must KEEP stale banner visible
  await env.api.refresh();
  assert.equal(env.getEl('notice').hidden, false);
  assert.equal(env.getEl('notice').classList.contains('is-stale-snapshot'), true);

  // Origin recovers & cf-push.py runs on an idle night: SAME ETag and old stats.generatedAt,
  // but fresh x-hub-published-at (08:40:00Z, 1m ago) -> banner MUST clear immediately!
  publishedAt = '2026-12-29T08:40:00.000Z';
  await env.api.refresh();
  assert.equal(env.getEl('notice').hidden, true);
  assert.equal(env.getEl('notice').classList.contains('is-stale-snapshot'), false);
});

test('idle direct-origin server does not false-alarm, while frozen non-KV cache and demo mode behave correctly', async () => {
  const viewNow = Date.parse('2026-12-29T10:00:00.000Z');

  // Case 1: Idle direct-origin server (no x-hub-source): stats.generatedAt is 2h old,
  // all devices are ALREADY stale:true, and /api/public/uploads is fresh -> NO false positive
  const idleStats = makeStatsPayload({
    generatedAt: '2026-12-29T08:00:00.000Z',
    devices: [{ id: 'd1', name: 'asleep', updatedAt: '2026-12-29T05:00:00.000Z', stale: true }]
  });
  const freshUploads = makeUploadsPayload('2026-12-29T09:59:55.000Z');
  const directEnv = bootApp({
    nowMs: viewNow,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(freshUploads);
      return makeResponse(idleStats);
    }
  });
  await directEnv.flushMicrotasks();
  assert.equal(directEnv.api.evaluateSnapshotFreshness(viewNow).isStale, false);
  assert.equal(directEnv.getEl('notice').hidden, true);

  // Case 2: Non-KV generic frozen proxy cache: device has frozen stale:false at >2h age -> warning shown
  const proxyFrozenStats = makeStatsPayload({
    generatedAt: '2026-12-29T08:00:00.000Z',
    devices: [{ id: 'd1', name: 'cached-dev', updatedAt: '2026-12-29T07:30:00.000Z', stale: false }]
  });
  const proxyEnv = bootApp({
    nowMs: viewNow,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(freshUploads);
      return makeResponse(proxyFrozenStats);
    }
  });
  await proxyEnv.flushMicrotasks();
  assert.equal(proxyEnv.api.evaluateSnapshotFreshness(viewNow).isStale, true);
  assert.equal(proxyEnv.getEl('notice').hidden, false);

  // Case 2b: Non-KV frozen proxy where all devices are already stale:true, corroborated by stale /api/public/uploads
  const staleUploadsEnv = bootApp({
    nowMs: viewNow,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(makeUploadsPayload('2026-12-29T08:00:00.000Z'));
      return makeResponse(idleStats);
    }
  });
  await staleUploadsEnv.flushMicrotasks();
  assert.equal(staleUploadsEnv.api.evaluateSnapshotFreshness(viewNow).isStale, true);
  assert.equal(staleUploadsEnv.getEl('notice').hidden, false);

  // Case 2c: KV source with missing/malformed x-hub-published-at falls back to data.generatedAt
  const kvFallbackEnv = bootApp({
    nowMs: viewNow,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(freshUploads);
      return makeResponse(idleStats, {
        headers: { 'x-hub-source': 'cloudflare-kv', 'x-hub-published-at': 'not-a-timestamp' }
      });
    }
  });
  await kvFallbackEnv.flushMicrotasks();
  assert.equal(kvFallbackEnv.api.evaluateSnapshotFreshness(viewNow).isStale, true);
  assert.equal(kvFallbackEnv.getEl('notice').hidden, false);

  // Case 3: Static demo mode (?demo query or data.demo === true) suppresses stale-snapshot banner
  const demoEnv = bootApp({
    nowMs: viewNow,
    search: '?demo=1',
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(makeUploadsPayload('2026-12-29T08:00:00.000Z'));
      return makeResponse(proxyFrozenStats, {
        headers: { 'x-hub-source': 'cloudflare-kv', 'x-hub-published-at': '2026-12-29T08:00:00.000Z' }
      });
    }
  });
  await demoEnv.flushMicrotasks();
  assert.equal(demoEnv.api.evaluateSnapshotFreshness(viewNow).isStale, false);
  assert.equal(demoEnv.getEl('notice').hidden, true);

  const demoPayloadEnv = bootApp({
    nowMs: viewNow,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(makeUploadsPayload('2026-12-29T08:00:00.000Z'));
      return makeResponse(makeStatsPayload({
        generatedAt: '2026-12-29T08:00:00.000Z',
        demo: true,
        devices: [{ id: 'd1', name: 'demo-dev', updatedAt: '2026-12-29T07:30:00.000Z', stale: false }]
      }), {
        headers: { 'x-hub-source': 'cloudflare-kv', 'x-hub-published-at': '2026-12-29T08:00:00.000Z' }
      });
    }
  });
  await demoPayloadEnv.flushMicrotasks();
  assert.equal(demoPayloadEnv.api.evaluateSnapshotFreshness(viewNow).isStale, false);
  assert.equal(demoPayloadEnv.getEl('notice').hidden, true);
});

test('visibilitychange (<60s) re-evaluates device staleness and snapshot banner without waiting for next poll', async () => {
  // Start 20s before device crosses 2h threshold (updatedAt 06:00:00Z, now 07:59:40Z, published 07:55:00Z)
  const t0 = Date.parse('2026-12-29T07:59:40.000Z');
  let fetchCalls = 0;
  const stats = makeStatsPayload({
    generatedAt: '2026-12-29T07:55:00.000Z',
    devices: [{ id: 'd1', name: 'edge-dev', updatedAt: '2026-12-29T06:00:00.000Z', stale: false }]
  });
  const env = bootApp({
    nowMs: t0,
    lang: 'en',
    fetchImpl: async (url) => {
      if (url === '/api/public/stats') {
        fetchCalls++;
        return makeResponse(stats, {
          headers: { etag: '"e1"', 'x-hub-source': 'cloudflare-kv', 'x-hub-published-at': '2026-12-29T07:55:00.000Z' }
        });
      }
      return makeResponse(makeUploadsPayload('2026-12-29T07:55:00.000Z'));
    }
  });
  await env.flushMicrotasks();
  assert.equal(fetchCalls, 1);
  assert.match(env.getEl('devices-list').innerHTML, /<span class="status-pill">Synced<\/span>/);

  // Advance +30s (< 60s refresh throttle): device is now 2h00m10s old -> visibilitychange flips pill without refetching
  env.setNow(Date.parse('2026-12-29T08:00:10.000Z'));
  env.documentMock.hidden = false;
  env.dispatchDoc('visibilitychange');
  assert.equal(fetchCalls, 1);
  assert.match(env.getEl('devices-list').innerHTML, /Last synced 2h ago[\s\S]*?<span class="status-pill stale">Awaiting sync<\/span>/);
});

test('notice priority preserves clipboard fallback and fetch errors over stale-snapshot banner', async () => {
  const viewNow = Date.parse('2026-12-29T09:45:00.000Z');
  const stats = makeStatsPayload({
    generatedAt: '2026-12-29T08:00:08.000Z',
    devices: [{ id: 'd1', name: 'win-box', updatedAt: '2026-12-29T07:31:03.000Z', stale: false }]
  });
  let shouldFail = false;

  const env = bootApp({
    nowMs: viewNow,
    lang: 'en',
    clipboardImpl: { async writeText() { throw new Error('clipboard blocked'); } },
    fetchImpl: async (url) => {
      if (shouldFail) throw new Error('network down');
      if (url === '/api/public/uploads') return makeResponse(makeUploadsPayload('2026-12-29T08:00:09.000Z'));
      return makeResponse(stats, {
        headers: {
          etag: '"frozen-etag"',
          'x-hub-source': 'cloudflare-kv',
          'x-hub-published-at': '2026-12-29T08:00:08.000Z'
        }
      });
    }
  });
  await env.flushMicrotasks();

  const notice = env.getEl('notice');
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-stale-snapshot'), true);

  // Share clipboard fallback overrides stale banner (and survives 60s tick)
  await Promise.all(env.getEl('share').dispatchEvent('click'));
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-stale-snapshot'), false);
  assert.match(notice.textContent, /^Page URL: https:\/\/token\.wty-yy\.top\//);
  env.api.refreshFreshnessUI(viewNow);
  assert.match(notice.textContent, /^Page URL:/);

  // Network error on refresh overrides stale banner
  shouldFail = true;
  await env.api.refresh();
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-stale-snapshot'), false);
  assert.equal(notice.textContent, 'Connection interrupted. Showing the last synced data.');

  // Language switch re-translates active network error notice
  env.getEl('language-toggle').dispatchEvent('click');
  assert.equal(notice.textContent, '连接暂时中断，当前显示上次同步的数据。');

  // Network recovers (still frozen KV snapshot) -> stale-snapshot banner returns cleanly
  shouldFail = false;
  await env.api.refresh();
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains('is-stale-snapshot'), true);
  assert.match(notice.textContent, /公开快照自 .*起未更新/);
});
