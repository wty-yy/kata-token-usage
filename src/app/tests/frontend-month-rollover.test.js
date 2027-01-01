'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS_PATH = path.join(__dirname, '../public/app.js');
const INDEX_HTML_PATH = path.join(__dirname, '../public/index.html');
const STYLE_CSS_PATH = path.join(__dirname, '../public/style.css');
const APP_JS_SOURCE = fs.readFileSync(APP_JS_PATH, 'utf8');
const INDEX_HTML_SOURCE = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
const STYLE_CSS_SOURCE = fs.readFileSync(STYLE_CSS_PATH, 'utf8');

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
    checked: id === 'share-show-cycles',
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, display: '', transform: '' },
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
    closest(selector) {
      if (selector === '.provider-label') return this.parentElement;
      if (typeof selector === 'string') {
        const parts = selector.split(',').map((s) => s.trim());
        for (const p of parts) {
          if (p === '[data-share-range]' && this.dataset.shareRange !== undefined) return this;
          if (p === '[data-share-cycle]' && this.dataset.shareCycle !== undefined) return this;
          if (p === '[data-share-metric]' && this.dataset.shareMetric !== undefined) return this;
          if (p === '[data-share-curve]' && this.dataset.shareCurve !== undefined) return this;
          if (p === '[data-share-scope]' && this.dataset.shareScope !== undefined) return this;
          if (p === '[data-period]' && this.dataset.period !== undefined) return this;
          if (p === '[data-tab]' && this.dataset.tab !== undefined) return this;
          if (p.startsWith('#') && this.id === p.slice(1)) return this;
        }
      }
      return null;
    },
    matches() { return false; },
    prepend() {},
    append() {},
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child) { this.children.push(child); return child; },
    remove() {},
    focus() {},
    getBoundingClientRect() { return { width: 700, height: 260, left: 0, top: 0, right: 700, bottom: 260 }; }
  };
  return el;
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

function buildNewYearStats() {
  // 2027-01-01 22:40:26 Asia/Shanghai
  const nowSec = Math.floor(Date.parse('2027-01-01T14:40:26Z') / 1000);
  // Active 7d reset cycle crossing year boundary: 2026-12-29 00:00 +08 -> 2027-01-05 00:00 +08
  const curCycleStart = Math.floor(Date.parse('2026-12-28T16:00:00Z') / 1000);
  const curCycleReset = Math.floor(Date.parse('2027-01-04T16:00:00Z') / 1000);
  // Previous 7d reset cycle: 2026-12-22 00:00 +08 -> 2026-12-29 00:00 +08
  const prevCycleStart = Math.floor(Date.parse('2026-12-21T16:00:00Z') / 1000);
  const prevCycleReset = curCycleStart;

  return {
    schemaVersion: 2,
    generatedAt: '2027-01-01T14:40:26.477Z',
    timeZone: 'Asia/Shanghai',
    users: [
      {
        id: 'wty',
        name: 'wty',
        periods: {
          today: { totalTokens: 637_776_325, costUsd: 180.02, clients: { antigravity: 637_776_325 } },
          month: { totalTokens: 637_776_325, costUsd: 180.02, clients: { antigravity: 637_776_325 } },
          allTime: { totalTokens: 1_917_835_179, costUsd: 700.0, clients: { antigravity: 1_917_835_179 } }
        },
        devices: [{
          id: 'dev-wty',
          name: 'yy-X570-UD',
          platform: 'linux-x64',
          updatedAt: '2027-01-01T14:35:00.000Z',
          stale: false,
          historyAvailable: true,
          activeDays: 4,
          history: {
            daily: [
              {
                date: '2026-10-15',
                tokens: 200_000_000,
                cost: 80.0,
                perClient: { antigravity: { tokens: 200_000_000, cost: 80.0 } },
                perModel: { 'gemini-4-neon': { tokens: 200_000_000, cost: 80.0 } }
              },
              {
                date: '2026-12-23',
                tokens: 300_000_000,
                cost: 120.0,
                perClient: { antigravity: { tokens: 300_000_000, cost: 120.0 } },
                perModel: { 'gemini-4-neon': { tokens: 300_000_000, cost: 120.0 } }
              },
              {
                date: '2026-12-31',
                tokens: 780_058_854,
                cost: 319.98,
                perClient: { antigravity: { tokens: 780_058_854, cost: 319.98 } },
                perModel: { 'gemini-4-neon': { tokens: 500_000_000, cost: 220.0 }, 'gemini-4-helium': { tokens: 280_058_854, cost: 99.98 } }
              },
              {
                date: '2027-01-01',
                tokens: 637_776_325,
                cost: 180.02,
                perClient: { antigravity: { tokens: 637_776_325, cost: 180.02 } },
                perModel: { 'gemini-4-neon': { tokens: 420_000_000, cost: 120.0 }, 'gemini-4-helium': { tokens: 217_776_325, cost: 60.02 } }
              }
            ]
          },
          accountHistory: {
            agy_cc408f0e6cb1: [
              { month: '2026-10', tokens: 200_000_000, cost: 80.0, perModel: { 'gemini-4-neon': { tokens: 200_000_000, cost: 80.0 } } },
              { month: '2026-12', tokens: 1_080_058_854, cost: 439.98, perModel: { 'gemini-4-neon': { tokens: 800_000_000, cost: 340.0 } } },
              { month: '2027-01', tokens: 637_776_325, cost: 180.02, perModel: { 'gemini-4-neon': { tokens: 420_000_000, cost: 120.0 } } }
            ],
            agy_dec000000001: [
              { month: '2026-12', tokens: 50_000_000, cost: 20.0 }
            ],
            agy_oct000000001: [
              { month: '2026-10', tokens: 80_000_000, cost: 30.0 }
            ],
            unattributed: [
              { month: '2026-12', tokens: 15_000_000, cost: 6.0 }
            ]
          },
          periods: {
            today: { totalTokens: 637_776_325, costUsd: 180.02, clients: { antigravity: 637_776_325 } },
            month: { totalTokens: 637_776_325, costUsd: 180.02, clients: { antigravity: 637_776_325 } },
            allTime: { totalTokens: 1_917_835_179, costUsd: 700.0, clients: { antigravity: 1_917_835_179 } }
          }
        }]
      },
      {
        id: 'wt',
        name: 'wt',
        periods: {
          today: { totalTokens: 48_915_769, costUsd: 16.71, clients: { antigravity: 48_915_769 } },
          month: { totalTokens: 48_915_769, costUsd: 16.71, clients: { antigravity: 48_915_769 } },
          allTime: { totalTokens: 426_803_147, costUsd: 150.0, clients: { antigravity: 426_803_147 } }
        },
        devices: [{
          id: 'dev-wt',
          name: 'wt-linux',
          platform: 'linux-x64',
          updatedAt: '2027-01-01T14:30:00.000Z',
          stale: false,
          historyAvailable: true,
          activeDays: 2,
          history: {
            daily: [
              {
                date: '2026-12-31',
                tokens: 377_887_378,
                cost: 133.29,
                perClient: { antigravity: { tokens: 377_887_378, cost: 133.29 } },
                perModel: { 'gemini-4-neon': { tokens: 377_887_378, cost: 133.29 } }
              },
              {
                date: '2027-01-01',
                tokens: 48_915_769,
                cost: 16.71,
                perClient: { antigravity: { tokens: 48_915_769, cost: 16.71 } },
                perModel: { 'gemini-4-neon': { tokens: 48_915_769, cost: 16.71 } }
              }
            ]
          },
          accountHistory: {
            agy_cc408f0e6cb1: [
              { month: '2026-12', tokens: 377_887_378, cost: 133.29, perModel: { 'gemini-4-neon': { tokens: 377_887_378, cost: 133.29 } } },
              { month: '2027-01', tokens: 48_915_769, cost: 16.71, perModel: { 'gemini-4-neon': { tokens: 48_915_769, cost: 16.71 } } }
            ]
          },
          periods: {
            today: { totalTokens: 48_915_769, costUsd: 16.71, clients: { antigravity: 48_915_769 } },
            month: { totalTokens: 48_915_769, costUsd: 16.71, clients: { antigravity: 48_915_769 } },
            allTime: { totalTokens: 426_803_147, costUsd: 150.0, clients: { antigravity: 426_803_147 } }
          }
        }]
      },
      {
        id: 'idle',
        name: 'idle',
        periods: {
          today: { totalTokens: 0, costUsd: 0, clients: {} },
          month: { totalTokens: 0, costUsd: 0, clients: {} },
          allTime: { totalTokens: 100_000, costUsd: 0.5, clients: { antigravity: 100_000 } }
        },
        devices: [{
          id: 'dev-idle',
          name: 'idle-box',
          platform: 'linux-x64',
          updatedAt: '2026-12-31T10:00:00.000Z',
          stale: true,
          historyAvailable: true,
          activeDays: 1,
          history: {
            daily: [{ date: '2026-12-31', tokens: 100_000, cost: 0.5, perClient: { antigravity: { tokens: 100_000, cost: 0.5 } } }]
          },
          periods: {
            today: { totalTokens: 0, costUsd: 0, clients: {} },
            month: { totalTokens: 0, costUsd: 0, clients: {} },
            allTime: { totalTokens: 100_000, costUsd: 0.5, clients: { antigravity: 100_000 } }
          }
        }]
      }
    ],
    accounts: [
      { id: 'agy_cc408f0e6cb1', alias: 'yy***51@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' },
      { id: 'agy_dec000000001', alias: 'de***01@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' },
      { id: 'agy_oct000000001', alias: 'oc***01@gmail.com', provider: 'antigravity', plan: 'Google AI Pro' }
    ],
    groups: [],
    history: {
      wty: {
        accounts: {
          daily: {
            agy_cc408f0e6cb1: [
              { date: '2026-10-15', tokens: 200_000_000, cost: 80.0, perModel: { 'gemini-4-neon': { tokens: 200_000_000, cost: 80.0 } } },
              { date: '2026-12-23', tokens: 300_000_000, cost: 120.0, perModel: { 'gemini-4-neon': { tokens: 300_000_000, cost: 120.0 } } },
              { date: '2026-12-31', tokens: 780_058_854, cost: 319.98, perModel: { 'gemini-4-neon': { tokens: 500_000_000, cost: 220.0 } } },
              { date: '2027-01-01', tokens: 637_776_325, cost: 180.02, perModel: { 'gemini-4-neon': { tokens: 420_000_000, cost: 120.0 } } }
            ],
            agy_dec000000001: [
              { date: '2026-12-31', tokens: 50_000_000, cost: 20.0 }
            ],
            agy_oct000000001: [
              { date: '2026-10-15', tokens: 80_000_000, cost: 30.0 }
            ],
            unattributed: [
              { date: '2026-12-23', tokens: 15_000_000, cost: 6.0 }
            ]
          }
        }
      },
      wt: {
        accounts: {
          daily: {
            agy_cc408f0e6cb1: [
              { date: '2026-12-31', tokens: 377_887_378, cost: 133.29, perModel: { 'gemini-4-neon': { tokens: 377_887_378, cost: 133.29 } } },
              { date: '2027-01-01', tokens: 48_915_769, cost: 16.71, perModel: { 'gemini-4-neon': { tokens: 48_915_769, cost: 16.71 } } }
            ]
          }
        }
      },
      idle: {}
    },
    quotaWindows: {
      v: 1,
      accounts: [
        { id: 'agy_cc408f0e6cb1', alias: 'yy***51@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' },
        { id: 'agy_dec000000001', alias: 'de***01@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' },
        { id: 'agy_oct000000001', alias: 'oc***01@gmail.com', provider: 'antigravity', plan: 'Google AI Pro' }
      ],
      series: [
        {
          pr: 'antigravity',
          a: 'agy_cc408f0e6cb1',
          pl: 'gemini',
          lb: 'Gemini',
          k: '7d',
          wm: 10080,
          plan: 'Google AI Ultra 20x',
          ou: ['wty'],
          w: [
            {
              s: prevCycleStart,
              r: prevCycleReset,
              u: 450,
              o: prevCycleReset - 600,
              src: 'oauth',
              p: [0, 0, 4000, 450],
              t: 300_000_000,
              c: 120.0,
              m: { wty: [300_000_000, 120.0] }
            },
            {
              s: curCycleStart,
              r: curCycleReset,
              u: 794,
              o: nowSec - 600,
              src: 'oauth',
              p: [0, 0, 4000, 794],
              t: 1_844_638_326,
              c: 650.0,
              m: { wty: [1_417_835_179, 500.0], wt: [426_803_147, 150.0] }
            }
          ]
        },
        {
          pr: 'antigravity',
          a: 'agy_dec000000001',
          pl: 'gemini',
          lb: 'Gemini',
          k: '7d',
          wm: 10080,
          plan: 'Google AI Ultra 20x',
          ou: ['wty'],
          w: [{
            s: curCycleStart,
            r: curCycleReset,
            u: 200,
            o: nowSec - 600,
            src: 'oauth',
            p: [0, 0, 4000, 200],
            t: 50_000_000,
            c: 20.0,
            m: { wty: [50_000_000, 20.0] }
          }]
        },
        {
          pr: 'antigravity',
          a: 'agy_oct000000001',
          pl: 'gemini',
          lb: 'Gemini',
          k: '7d',
          wm: 10080,
          plan: 'Google AI Pro',
          ou: ['wty'],
          w: [{
            s: curCycleStart,
            r: curCycleReset,
            u: 100,
            o: nowSec - 600,
            src: 'oauth',
            p: [0, 0, 4000, 100],
            t: 0,
            c: 0,
            m: {}
          }]
        }
      ]
    }
  };
}

function bootApp({
  nowMs = Date.parse('2027-01-01T14:42:00.000Z'),
  search = '',
  lang = 'zh',
  prefs = null,
  statsPayload = buildNewYearStats()
} = {}) {
  let fakeNow = nowMs;
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };
  const storage = new Map([['token-usage-language', lang]]);
  if (prefs) storage.set('token-usage-ui-prefs-v1', JSON.stringify(prefs));
  const urlUpdates = [];
  const clipboardWrites = [];
  const docListeners = new Map();

  const shareRangeButtons = ['lifetime', '30d', '7d', 'month', 'last-month'].map((val) => {
    const btn = createMockElement(`share-range-${val}`, 'button');
    btn.dataset.shareRange = val;
    if (val === '30d') btn.classList.add('active');
    return btn;
  });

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
    querySelectorAll(selector) {
      if (selector === '[data-share-range]') return shareRangeButtons;
      return [];
    },
    createElement(tag) { return createMockElement('', tag); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchClick(target) {
      const ev = { target, preventDefault() {}, stopPropagation() {} };
      for (const fn of docListeners.get('click') || []) fn(ev);
    },
    fonts: { ready: Promise.resolve() }
  };

  const windowMock = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    matchMedia: () => ({ matches: true }),
    addEventListener() {},
    removeEventListener() {}
  };

  const locationObj = {
    search,
    href: 'https://token.wty-yy.top/' + search,
    pathname: '/',
    origin: 'https://token.wty-yy.top'
  };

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
    setInterval: () => 1,
    clearInterval: () => {},
    location: locationObj,
    history: {
      state: null,
      replaceState(st, _t, url) {
        this.state = st;
        if (url) {
          const s = String(url);
          urlUpdates.push(s);
          const parsed = new URL(s, 'https://token.wty-yy.top');
          locationObj.search = parsed.search;
          locationObj.href = parsed.href;
        }
      },
      pushState(st, _t, url) {
        this.state = st;
        if (url) {
          const s = String(url);
          urlUpdates.push(s);
          const parsed = new URL(s, 'https://token.wty-yy.top');
          locationObj.search = parsed.search;
          locationObj.href = parsed.href;
        }
      }
    },
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); }
    },
    navigator: {
      language: lang === 'zh' ? 'zh-CN' : 'en-US',
      languages: [lang === 'zh' ? 'zh-CN' : 'en-US'],
      clipboard: { async writeText(text) { clipboardWrites.push(text); } }
    },
    document: documentMock,
    window: windowMock,
    fetch: async (url) => {
      if (url === '/api/public/uploads') {
        return makeResponse({ generatedAt: statsPayload.generatedAt, timeZone: 'Asia/Shanghai', users: [] });
      }
      return makeResponse(statsPayload, {
        headers: {
          etag: '"ny-etag"',
          'x-hub-source': 'cloudflare-kv',
          'x-hub-published-at': statsPayload.generatedAt
        }
      });
    }
  };
  sandbox.globalThis = sandbox;
  windowMock.document = documentMock;
  windowMock.location = sandbox.location;
  windowMock.navigator = sandbox.navigator;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(APP_JS_SOURCE, ctx, { filename: APP_JS_PATH });

  const api = vm.runInContext(`({
    state,
    ZH,
    render,
    renderChart,
    inspectChart,
    chartIndexFromClientX,
    activateProfileQuotaAccount,
    toggleQuotaCycleSelection,
    getLatestShareReport: () => latestMonthlyShare
  })`, ctx);

  return {
    api,
    getEl,
    storage,
    urlUpdates,
    clipboardWrites,
    shareRangeButtons,
    clickShareRange(val) {
      const btn = shareRangeButtons.find((b) => b.dataset.shareRange === val);
      assert.ok(btn, `missing mock range button ${val}`);
      documentMock.dispatchClick(btn);
    },
    activeShareRangeButtons() {
      return shareRangeButtons.filter((b) => b.classList.contains('active')).map((b) => b.dataset.shareRange);
    },
    async flushMicrotasks() {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
  };
}

test('renamed UI labels: 订阅使用情况 replaces 月度占比 in index.html & app.js and 5 range buttons exist in daily trend header', () => {
  assert.doesNotMatch(INDEX_HTML_SOURCE, /Monthly share|月度占比/);
  assert.doesNotMatch(APP_JS_SOURCE, /月度占比|月度统计|Monthly share|Monthly Share/);
  assert.match(INDEX_HTML_SOURCE, /id="tab-share"[^>]*data-i18n="Subscription usage"|data-i18n="Subscription usage"[^>]*id="tab-share"/);
  assert.match(INDEX_HTML_SOURCE, /<h2 data-i18n="Subscription usage">Subscription usage<\/h2>/);
  for (const val of ['lifetime', '30d', '7d', 'month', 'last-month']) {
    assert.match(INDEX_HTML_SOURCE, new RegExp(`data-share-range="${val}"`));
  }
  assert.match(STYLE_CSS_SOURCE, /\.share-range-tabs\b/);
  assert.match(STYLE_CSS_SOURCE, /\.share-trend-controls[\s\S]*?flex-wrap:\s*wrap/);
});

test('stale localStorage shareMonth is ignored on month rollover, fresh visit defaults to 30d, explicit &month=/&shareRange= honored, and savePrefs never persists shareMonth', async () => {
  // 1) Legacy localStorage has shareMonth="2026-12" from yesterday; fresh visit /?tab=share on 2027-01-01 MUST default to 30d (NOT 2026-12!)
  const rolloverEnv = bootApp({
    search: '?tab=share&shareScope=account:agy_cc408f0e6cb1',
    prefs: { v: 1, tab: 'share', user: 'all', shareScope: 'account:agy_cc408f0e6cb1', shareMonth: '2026-12' }
  });
  await rolloverEnv.flushMicrotasks();
  assert.equal(rolloverEnv.api.state.shareRange, '30d');
  assert.equal(rolloverEnv.api.state.shareMonth, '');
  assert.equal(rolloverEnv.getEl('share-month').value, '');
  assert.match(rolloverEnv.getEl('share-month').innerHTML, /<option value="">近30天<\/option>/);
  assert.deepEqual(rolloverEnv.activeShareRangeButtons(), ['30d']);
  assert.doesNotMatch(rolloverEnv.urlUpdates.at(-1) || '', /month=|shareRange=/);

  // Changing dropdown in-session to 2026-12 switches to last-month + updates URL, but NEVER writes shareMonth/shareRange to localStorage
  rolloverEnv.getEl('share-month').dispatchEvent('change', { target: { value: '2026-12' } });
  assert.equal(rolloverEnv.api.state.shareRange, 'last-month');
  assert.equal(rolloverEnv.api.state.shareMonth, '2026-12');
  assert.deepEqual(rolloverEnv.activeShareRangeButtons(), ['last-month']);
  assert.match(rolloverEnv.urlUpdates.at(-1), /month=2026-12/);
  // Trigger savePrefs via metric toggle and ensure neither shareMonth nor shareRange is written
  rolloverEnv.api.state.shareMetric = 'cost';
  rolloverEnv.api.render();
  const savedPrefsRaw = rolloverEnv.storage.get('token-usage-ui-prefs-v1');
  if (savedPrefsRaw) {
    const savedPrefs = JSON.parse(savedPrefsRaw);
    assert.equal(Object.hasOwn(savedPrefs, 'shareMonth'), false);
    assert.equal(Object.hasOwn(savedPrefs, 'shareRange'), false);
  }

  // 2) Explicit URL ?tab=share&month=2026-12 IS honored and lights up 上月 (last-month)
  const explicitPrevEnv = bootApp({
    search: '?tab=share&shareScope=account:agy_cc408f0e6cb1&month=2026-12'
  });
  await explicitPrevEnv.flushMicrotasks();
  assert.equal(explicitPrevEnv.api.state.shareRange, 'last-month');
  assert.equal(explicitPrevEnv.api.state.shareMonth, '2026-12');
  assert.equal(explicitPrevEnv.getEl('share-month').value, '2026-12');
  assert.deepEqual(explicitPrevEnv.activeShareRangeButtons(), ['last-month']);

  // Explicit URL ?tab=share&month=2027-01 lights up 本月 (month)
  const explicitCurEnv = bootApp({
    search: '?tab=share&shareScope=account:agy_cc408f0e6cb1&month=2027-01'
  });
  await explicitCurEnv.flushMicrotasks();
  assert.equal(explicitCurEnv.api.state.shareRange, 'month');
  assert.equal(explicitCurEnv.api.state.shareMonth, '2027-01');
  assert.deepEqual(explicitCurEnv.activeShareRangeButtons(), ['month']);

  // Explicit URL ?tab=share&month=2026-10 (historical) clears all 5 range pills
  const explicitHistEnv = bootApp({
    search: '?tab=share&shareScope=account:agy_cc408f0e6cb1&month=2026-10'
  });
  await explicitHistEnv.flushMicrotasks();
  assert.equal(explicitHistEnv.api.state.shareRange, 'custom-month');
  assert.equal(explicitHistEnv.api.state.shareMonth, '2026-10');
  assert.deepEqual(explicitHistEnv.activeShareRangeButtons(), []);

  // Explicit URL &sharePeriod=7d (alias) and &shareRange=lifetime both honored
  const explicit7dEnv = bootApp({
    search: '?tab=share&shareScope=account:agy_cc408f0e6cb1&sharePeriod=7d'
  });
  await explicit7dEnv.flushMicrotasks();
  assert.equal(explicit7dEnv.api.state.shareRange, '7d');
  assert.deepEqual(explicit7dEnv.activeShareRangeButtons(), ['7d']);
  assert.match(explicit7dEnv.urlUpdates.at(-1), /shareRange=7d/);

  // 3) Clicking live top-bar quota pill lands on 30d even if state held stale 2026-12; older account falls back to its latest month (2026-10)
  const pillEnv = bootApp({
    search: '',
    prefs: { v: 1, tab: 'usage', user: 'all', shareMonth: '2026-12' }
  });
  await pillEnv.flushMicrotasks();
  pillEnv.api.state.shareRange = 'last-month';
  pillEnv.api.state.shareMonth = '2026-12';
  pillEnv.api.activateProfileQuotaAccount('agy_cc408f0e6cb1');
  assert.equal(pillEnv.api.state.tab, 'share');
  assert.equal(pillEnv.api.state.shareScope, 'account:agy_cc408f0e6cb1');
  assert.equal(pillEnv.api.state.shareRange, '30d');
  assert.equal(pillEnv.api.state.shareMonth, '');

  // Account only active in 2026-10 (outside last 30d) falls back cleanly to 2026-10
  pillEnv.api.activateProfileQuotaAccount('agy_oct000000001');
  assert.equal(pillEnv.api.state.shareScope, 'account:agy_oct000000001');
  assert.equal(pillEnv.api.state.shareRange, 'custom-month');
  assert.equal(pillEnv.api.state.shareMonth, '2026-10');
  assert.match(pillEnv.urlUpdates.at(-1), /month=2026-10/);
});

test('Subscription usage 5 ranges (lifetime/30d/7d/month/last-month), dropdown sync, cross-month reset-cycle click/clear, empty range safety, and copyShareBill', async () => {
  const env = bootApp({
    search: '?tab=share&shareScope=account:agy_cc408f0e6cb1'
  });
  await env.flushMicrotasks();

  // Default: 30d (2026-12-03 .. 2027-01-01) -> includes Dec 23 (300M) + Dec 31 (780.06M + 377.89M) + Jan 1 (637.78M + 48.92M) = 2,144,638,326
  let report = env.api.getLatestShareReport();
  assert.equal(report.rangeKind, '30d');
  assert.equal(report.startDate, '2026-12-03');
  assert.equal(report.endDate, '2027-01-01');
  assert.equal(report.elapsedDays, 30);
  assert.equal(report.totalTokens, 2_144_638_326);
  assert.equal(report.unattributedSummary.tokens, 15_000_000);
  assert.match(env.getEl('share-donut-meta').innerHTML, /近30天/);
  assert.equal(env.getEl('share-member-count').textContent, '2');
  assert.match(env.getEl('share-unattributed-note').innerHTML, /data-unattr-period="30d"/);
  assert.equal(env.api.state.shareActiveBands.length, 2);

  // Clicking cross-month reset cycle band (12/29 - 01/05) updates donut to cycle slice (Dec 31 + Jan 1 = 1,844,638,326) with 显示全部 reset button
  const curBand = env.api.state.shareActiveBands.at(-1);
  env.api.toggleQuotaCycleSelection('share', curBand.cycleKey);
  assert.equal(env.api.state.shareSelectedCycleKey, curBand.cycleKey);
  assert.equal(env.getEl('share-donut-total').title, '1,844,638,326');
  assert.match(env.getEl('share-donut-meta').innerHTML, /显示全部/);

  // Blank-area click on #share-view clears cycle selection back to 近30天 full range
  env.getEl('share-view').dispatchEvent('click', { target: { closest: () => null } });
  assert.equal(env.api.state.shareSelectedCycleKey, '');
  assert.equal(env.getEl('share-donut-total').title, '2,144,638,326');
  assert.match(env.getEl('share-donut-meta').innerHTML, /近30天/);

  // Copy summary in 30d includes 订阅用量占比 + range dates + exact total
  await env.getEl('share-copy').dispatchEvent('click')[0];
  assert.match(env.clipboardWrites.at(-1), /近30天（2026-12-03 ~ 2027-01-01） 订阅用量占比/);
  assert.match(env.clipboardWrites.at(-1), /2,144,638,326 tokens/);

  // Click 近7天 (7d: 2026-12-26 .. 2027-01-01) -> excludes Dec 23 (300M) and Dec 23 unattributed (15M)
  env.clickShareRange('7d');
  report = env.api.getLatestShareReport();
  assert.equal(report.rangeKind, '7d');
  assert.equal(report.startDate, '2026-12-26');
  assert.equal(report.endDate, '2027-01-01');
  assert.equal(report.elapsedDays, 7);
  assert.equal(report.totalTokens, 1_844_638_326);
  assert.equal(report.unattributedSummary.tokens, 0);
  assert.equal(env.getEl('share-unattributed-note').hidden, true);
  assert.match(env.getEl('share-donut-meta').innerHTML, /近7天/);
  assert.deepEqual(env.activeShareRangeButtons(), ['7d']);
  assert.equal(env.getEl('share-month').value, '');
  assert.match(env.getEl('share-month').innerHTML, /<option value="">近7天<\/option>/);

  // Click 累计 (lifetime) -> includes 2026-10-15 (200M) through 2027-01-01 = 2,344,638,326
  env.clickShareRange('lifetime');
  report = env.api.getLatestShareReport();
  assert.equal(report.rangeKind, 'lifetime');
  assert.equal(report.startDate, '2026-10-15');
  assert.equal(report.endDate, '2027-01-01');
  assert.equal(report.totalTokens, 2_344_638_326);
  assert.match(env.getEl('share-donut-meta').innerHTML, /累计/);
  assert.deepEqual(env.activeShareRangeButtons(), ['lifetime']);

  // Click 本月 (month: 2027-01 -> 1 day n===1) -> syncs dropdown to 2027-01, renders centered dots (no NaN)
  env.clickShareRange('month');
  report = env.api.getLatestShareReport();
  assert.equal(report.rangeKind, 'month');
  assert.equal(report.month, '2027-01');
  assert.equal(report.dailyRows.length, 1);
  assert.equal(report.totalTokens, 686_692_094);
  assert.equal(env.getEl('share-month').value, '2027-01');
  assert.deepEqual(env.activeShareRangeButtons(), ['month']);
  assert.match(env.getEl('share-donut-meta').innerHTML, /全月/);
  const shareSvg1Day = env.getEl('share-daily-chart').innerHTML;
  assert.doesNotMatch(shareSvg1Day, /NaN/);
  assert.match(shareSvg1Day, /<circle /);

  // Click 上月 (last-month: 2026-12) -> syncs dropdown to 2026-12
  env.clickShareRange('last-month');
  report = env.api.getLatestShareReport();
  assert.equal(report.rangeKind, 'last-month');
  assert.equal(report.month, '2026-12');
  assert.equal(report.totalTokens, 1_457_946_232);
  assert.equal(env.getEl('share-month').value, '2026-12');
  assert.deepEqual(env.activeShareRangeButtons(), ['last-month']);
  assert.match(env.getEl('share-donut-meta').innerHTML, /全月/);
  await env.getEl('share-copy').dispatchEvent('click')[0];
  assert.match(env.clipboardWrites.at(-1), /2026-12 订阅用量占比/);

  // Dropdown select historical month 2026-10 -> clears 5-pill active state, keeps dropdown at 2026-10
  env.getEl('share-month').dispatchEvent('change', { target: { value: '2026-10' } });
  report = env.api.getLatestShareReport();
  assert.equal(report.rangeKind, 'custom-month');
  assert.equal(report.month, '2026-10');
  assert.equal(report.totalTokens, 200_000_000);
  assert.equal(env.getEl('share-month').value, '2026-10');
  assert.deepEqual(env.activeShareRangeButtons(), []);

  // Empty-range safety: back in 30d select agy_dec000000001 (active in Dec, 0 usage on Jan 1), then click 本月 -> keeps scope and keeps #share-visuals visible!
  env.clickShareRange('30d');
  env.getEl('share-scope').dispatchEvent('change', { target: { value: 'account:agy_dec000000001' } });
  assert.equal(env.api.getLatestShareReport().totalTokens, 50_000_000);
  env.clickShareRange('month');
  report = env.api.getLatestShareReport();
  assert.equal(env.api.state.shareScope, 'account:agy_dec000000001');
  assert.equal(report.totalTokens, 0);
  assert.equal(env.getEl('share-visuals').hidden, false);
  assert.equal(env.getEl('share-empty').hidden, false);

  // User-mode scope ('all') works across 7d/30d/lifetime
  env.getEl('share-scope').dispatchEvent('change', { target: { value: 'all' } });
  env.clickShareRange('7d');
  report = env.api.getLatestShareReport();
  assert.equal(report.mode, 'users');
  assert.equal(report.totalTokens, 1_844_738_326); // wty + wt + idle(100k on Dec 31)
});

test('renderChart renders centered stems + circles with zero NaN and working hover/click/bands on 1-day month (2027-01-01)', async () => {
  // 1) Overview non-stacked mode: period=month on 2027-01-01 (rows.length === 1)
  const env = bootApp({
    search: '?user=all&period=month'
  });
  await env.flushMicrotasks();

  assert.equal(env.api.state.chartRows.length, 1);
  assert.equal(env.api.state.chartRows[0].date, '2027-01-01');

  const svgHtml = env.getEl('usage-chart').innerHTML;
  assert.doesNotMatch(svgHtml, /NaN/);
  // Must NOT emit degenerate zero-length <path d="M50.0,..."/> stuck at left axis
  assert.doesNotMatch(svgHtml, /<path d="M50\.0,/);
  // Centered x = left(50) + (right(692) - left(50)) / 2 = 371.0
  const circles = [...svgHtml.matchAll(/<circle cx="([^"]+)" cy="([^"]+)" r="4"/g)];
  // wty and wt have >0 tokens on 2027-01-01; idle has 0 -> exactly 2 visible circle markers
  assert.equal(circles.length, 2);
  for (const [, cx, cy] of circles) {
    assert.equal(cx, '371.0');
    assert.ok(Number.isFinite(Number(cy)) && Number(cy) < 246);
  }
  const stems = [...svgHtml.matchAll(/<line x1="371\.0" y1="246\.0" x2="371\.0" y2="([^"]+)"/g)];
  assert.equal(stems.length, 2);
  // Quota reset band also renders cleanly on 1-day chart
  assert.ok(env.api.state.usageActiveBands.length >= 1);
  assert.equal(env.getEl('chart-start').textContent.length > 0, true);
  assert.equal(env.getEl('chart-end').textContent, '');

  // Hover & click index resolution for n === 1 -> always index 0, crosshair centered at 371
  assert.equal(env.api.chartIndexFromClientX(100), 0);
  assert.equal(env.api.chartIndexFromClientX(600), 0);
  env.api.inspectChart(0, 371);
  assert.equal(env.getEl('chart-cursor').getAttribute('x1'), '371');
  assert.equal(env.getEl('chart-cursor').getAttribute('x2'), '371');
  assert.equal(env.getEl('chart-tooltip').hidden, false);
  assert.match(env.getEl('chart-tooltip').innerHTML, /wty/);
  assert.match(env.getEl('chart-tooltip').innerHTML, /wt/);

  // Click selects 2027-01-01 cleanly without throwing
  env.getEl('usage-chart').dispatchEvent('click', { clientX: 371, clientY: 120, target: { closest: () => null } });
  assert.equal(env.api.state.day, '2027-01-01');

  // 2) Stacked user model view (user=wty, group=model, period=month) with 2 models on 2027-01-01
  const stackedEnv = bootApp({
    search: '?user=wty&period=month&group=model'
  });
  await stackedEnv.flushMicrotasks();
  assert.equal(stackedEnv.api.state.chartRows.length, 1);
  const stackedSvg = stackedEnv.getEl('usage-chart').innerHTML;
  assert.doesNotMatch(stackedSvg, /NaN/);
  const stackedCircles = [...stackedSvg.matchAll(/<circle cx="371\.0" cy="([^"]+)" r="4"/g)];
  assert.equal(stackedCircles.length, 2);
  // Top of 2nd stacked model must sit strictly above top of 1st model (smaller y)
  assert.ok(Number(stackedCircles[1][1]) < Number(stackedCircles[0][1]));

  // 3) Multi-day period (30d) still renders standard <path> curves unchanged
  env.api.state.period = '30d';
  env.api.render();
  assert.ok(env.api.state.chartRows.length > 1);
  const multiSvg = env.getEl('usage-chart').innerHTML;
  assert.match(multiSvg, /<path d="M/);
  assert.doesNotMatch(multiSvg, /<circle /);
  assert.ok(env.getEl('chart-end').textContent.length > 0);
});
