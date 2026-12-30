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
  nowMs = Date.parse('2026-12-30T14:15:00.000Z'),
  search = '?user=yjw&period=month&group=account',
  lang = 'en',
  prefs = null,
  statsPayload,
  uploadsPayload = null
} = {}) {
  let fakeNow = nowMs;
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };
  const storage = new Map([['token-usage-language', lang]]);
  if (prefs) storage.set('token-usage-ui-prefs-v1', JSON.stringify(prefs));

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
    documentElement: { lang: 'en', dataset: {}, classList: createMockClassList() },
    body: createMockElement('body', 'body'),
    getElementById: getEl,
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag) { return createMockElement('', tag); },
    addEventListener() {},
    removeEventListener() {},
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

  const defaultUploads = uploadsPayload || {
    generatedAt: statsPayload.generatedAt,
    timeZone: 'Asia/Shanghai',
    day: '2026-12-30',
    month: '2026-12',
    todayBytes: 0,
    monthBytes: 0,
    totalBytes: 0,
    users: []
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
      clipboard: { async writeText() {} }
    },
    document: documentMock,
    window: windowMock,
    fetch: async (url) => {
      if (url === '/api/public/uploads') return makeResponse(defaultUploads);
      return makeResponse(statsPayload, {
        headers: {
          etag: '"test-etag"',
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
    chartData,
    renderChart,
    resolveUsageQuotaSeries,
    ensureValidChartQuotaOverlay,
    clearIncompatibleChartQuotaOverlay,
    scaleIntegerAllocations
  })`, ctx);

  return {
    api,
    getEl,
    storage,
    async flushMicrotasks() {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
  };
}

function sumSeriesTotals(cd) {
  const tokens = {};
  const cost = {};
  for (const r of cd.rows) {
    for (const [k, v] of Object.entries(r.tokensBySeries || {})) {
      tokens[k] = (tokens[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(r.costBySeries || {})) {
      cost[k] = (cost[k] || 0) + v;
    }
  }
  return { tokens, cost };
}

function buildYjwShapedStats() {
  // Mirrors real yjw Dec 2026 structure:
  // - Dec 01–20: 87,128,067 Codex tokens unattributed (acct.codex = 0)
  // - Dec 21–22: partial Codex attribution (1,184,308 gap)
  // - Dec 27: OVER-attributed Codex (acct.codex = 99,664,755 vs dev.codex = 79,802,899, +19,861,856)
  //   while AGY is UNDER-attributed (acct.agy = 231,693,464 vs dev.agy = 234,263,168, -2,569,704)
  // - Dec 30: exact match Codex + AGY
  const daily = [
    {
      date: '2026-12-20',
      tokens: 226_253_713,
      cost: 150.0,
      perClient: {
        antigravity: { tokens: 197_613_084, cost: 110.0 },
        codex: { tokens: 28_640_629, cost: 40.0 }
      }
    },
    {
      date: '2026-12-21',
      tokens: 117_763_146,
      cost: 82.5,
      perClient: {
        antigravity: { tokens: 116_572_036, cost: 80.0 },
        codex: { tokens: 1_191_110, cost: 2.5 }
      }
    },
    {
      date: '2026-12-27',
      tokens: 314_066_067,
      cost: 292.83,
      perClient: {
        antigravity: { tokens: 234_263_168, cost: 200.0 },
        codex: { tokens: 79_802_899, cost: 92.83 }
      }
    },
    {
      date: '2026-12-30',
      tokens: 246_320_169,
      cost: 187.25,
      perClient: {
        antigravity: { tokens: 228_548_917, cost: 160.0 },
        codex: { tokens: 17_771_252, cost: 27.25 }
      }
    }
  ];

  const decCodexDevTotal = 28_640_629 + 1_191_110 + 79_802_899 + 17_771_252; // 127,405,890
  const decAgyDevTotal = 197_613_084 + 116_572_036 + 234_263_168 + 228_548_917; // 776,997,205
  const decAllTotal = decCodexDevTotal + decAgyDevTotal; // 904,403,095

  return {
    schemaVersion: 2,
    generatedAt: '2026-12-30T14:10:04.337Z',
    timeZone: 'Asia/Shanghai',
    users: [{
      id: 'yjw',
      name: 'yjw',
      periods: {
        today: { totalTokens: 246_320_169, costUsd: 187.25, clients: { antigravity: 228_548_917, codex: 17_771_252 } },
        month: { totalTokens: decAllTotal, costUsd: 712.58, clients: { antigravity: decAgyDevTotal, codex: decCodexDevTotal } },
        allTime: { totalTokens: decAllTotal, costUsd: 712.58, clients: { antigravity: decAgyDevTotal, codex: decCodexDevTotal } }
      },
      devices: [{
        id: 'dev-yjw-1',
        name: 'yjw-win-desktop',
        platform: 'win32-x64',
        updatedAt: '2026-12-30T14:05:52.296Z',
        stale: false,
        historyAvailable: true,
        activeDays: 4,
        history: { daily },
        periods: {
          today: { totalTokens: 246_320_169, costUsd: 187.25, clients: { antigravity: 228_548_917, codex: 17_771_252 } },
          month: { totalTokens: decAllTotal, costUsd: 712.58, clients: { antigravity: decAgyDevTotal, codex: decCodexDevTotal } },
          allTime: { totalTokens: decAllTotal, costUsd: 712.58, clients: { antigravity: decAgyDevTotal, codex: decCodexDevTotal } }
        }
      }]
    }],
    accounts: [
      { id: 'agy_9ad7cf25fefc', alias: 'ji***35@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' },
      { id: 'codex_bf3a8051c314', alias: 'ji***35@gmail.com', provider: 'codex', plan: 'Pro Lite' },
      { id: 'codex_secondary001', alias: 'alt***@example.com', provider: 'codex', plan: 'Pro' }
    ],
    groups: [],
    history: {
      yjw: {
        accounts: {
          daily: {
            agy_9ad7cf25fefc: [
              { date: '2026-12-20', tokens: 196_656_922, cost: 109.5 },
              { date: '2026-12-21', tokens: 116_065_236, cost: 79.6 },
              { date: '2026-12-27', tokens: 231_693_464, cost: 198.0 },
              { date: '2026-12-30', tokens: 227_770_002, cost: 159.4 }
            ],
            codex_bf3a8051c314: [
              // Dec 20 missing (under-attributed by 28,640,629)
              { date: '2026-12-21', tokens: 1_014_085, cost: 2.21 }, // under-attributed by 177,025
              { date: '2026-12-27', tokens: 99_664_755, cost: 92.83 }, // OVER-attributed by +19,861,856; cost exact
              { date: '2026-12-30', tokens: 17_771_252, cost: 27.25 }
            ]
          }
        }
      }
    },
    quotaWindows: {
      v: 1,
      accounts: [
        { id: 'agy_9ad7cf25fefc', alias: 'ji***35@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' },
        { id: 'codex_bf3a8051c314', alias: 'ji***35@gmail.com', provider: 'codex', plan: 'Pro Lite' },
        { id: 'codex_secondary001', alias: 'alt***@example.com', provider: 'codex', plan: 'Pro' }
      ],
      series: [
        {
          pr: 'antigravity',
          a: 'agy_9ad7cf25fefc',
          pl: 'gemini',
          lb: 'Gemini',
          k: '7d',
          wm: 10080,
          plan: 'Google AI Ultra 20x',
          w: [{
            s: Math.floor(Date.parse('2026-12-26T22:12:07Z') / 1000),
            r: Math.floor(Date.parse('2027-01-02T22:12:07Z') / 1000),
            u: 602,
            o: Math.floor(Date.parse('2026-12-30T14:05:50Z') / 1000),
            src: 'rpc',
            p: [0, 0, 5274, 602],
            t: 772_185_624,
            c: 546.5,
            m: { yjw: [772_185_624, 546.5] }
          }]
        },
        {
          pr: 'codex',
          a: 'codex_bf3a8051c314',
          pl: 'codex',
          lb: 'Codex',
          k: '7d',
          wm: 10080,
          plan: 'Pro Lite',
          w: [{
            s: Math.floor(Date.parse('2026-12-30T01:23:53Z') / 1000),
            r: Math.floor(Date.parse('2027-01-06T01:23:53Z') / 1000),
            u: 0,
            o: Math.floor(Date.parse('2026-12-30T01:26:14Z') / 1000),
            src: 'codex_jsonl',
            p: [0, 0, 2, 0],
            t: 3_926_985,
            c: 6.02,
            m: { yjw: [3_926_985, 6.02] }
          }]
        },
        {
          pr: 'codex',
          a: 'codex_secondary001',
          pl: 'codex',
          lb: 'Codex',
          k: '7d',
          wm: 10080,
          plan: 'Pro',
          w: [{
            s: Math.floor(Date.parse('2026-12-28T00:00:00Z') / 1000),
            r: Math.floor(Date.parse('2027-01-04T00:00:00Z') / 1000),
            u: 150,
            o: Math.floor(Date.parse('2026-12-30T10:00:00Z') / 1000),
            src: 'codex_jsonl',
            p: [0, 0, 120, 150],
            t: 1_000_000,
            c: 1.5,
            m: { yjw: [1_000_000, 1.5] }
          }]
        }
      ]
    }
  };
}

test('reconcileAccountGap conserves exact range totals on over-attributed & under-attributed days without distorting AGY or cost', async () => {
  const stats = buildYjwShapedStats();
  const env = bootApp({ statsPayload: stats });
  await env.flushMicrotasks();

  // 1) group=account, provider=codex, period=month -> exact match with authoritative dev.codex total (127,405,890)
  env.api.state.period = 'month';
  env.api.state.chartGroup = 'account';
  env.api.state.provider = 'codex';
  env.api.state.metric = 'tokens';
  const cdCodex = env.api.chartData();
  const codexSums = sumSeriesTotals(cdCodex);
  const expectedCodexTotal = 28_640_629 + 1_191_110 + 79_802_899 + 17_771_252;
  assert.equal(cdCodex.rawTotal, expectedCodexTotal);
  assert.equal(codexSums.tokens.codex_bf3a8051c314, 1_014_085 + 79_802_899 + 17_771_252);
  assert.equal(codexSums.tokens.unattributed, 28_640_629 + 177_025);
  assert.equal(codexSums.tokens.codex_bf3a8051c314 + codexSums.tokens.unattributed, expectedCodexTotal);

  // Dec 27 cost MUST NOT be distorted by token scaling (devCost === acctCost === 92.83)
  const dec27CodexRow = cdCodex.rows.find((r) => r.date === '2026-12-27');
  assert.equal(dec27CodexRow.tokensBySeries.codex_bf3a8051c314, 79_802_899);
  assert.equal(dec27CodexRow.tokensBySeries.unattributed || 0, 0);
  assert.equal(dec27CodexRow.costBySeries.codex_bf3a8051c314, 92.83);

  // 2) group=account, provider=all -> per-provider pre-cap scales ONLY Codex on Dec 27, leaving AGY untouched!
  env.api.state.provider = 'all';
  const cdAll = env.api.chartData();
  const allSums = sumSeriesTotals(cdAll);
  const expectedAllTotal = 226_253_713 + 117_763_146 + 314_066_067 + 246_320_169;
  assert.equal(cdAll.rawTotal, expectedAllTotal);
  const dec27AllRow = cdAll.rows.find((r) => r.date === '2026-12-27');
  assert.equal(dec27AllRow.tokensBySeries.agy_9ad7cf25fefc, 231_693_464); // AGY untouched!
  assert.equal(dec27AllRow.tokensBySeries.codex_bf3a8051c314, 79_802_899); // Codex capped to dev.codex!
  assert.equal(dec27AllRow.tokensBySeries.unattributed, 2_569_704); // AGY gap preserved!
  assert.equal(dec27AllRow.total, 314_066_067);
  assert.equal(allSums.tokens.agy_9ad7cf25fefc, 196_656_922 + 116_065_236 + 231_693_464 + 227_770_002);
  assert.equal(allSums.tokens.codex_bf3a8051c314, 1_014_085 + 79_802_899 + 17_771_252);

  // 3) group=account, provider=antigravity -> AGY view remains exact
  env.api.state.provider = 'antigravity';
  const cdAgy = env.api.chartData();
  const expectedAgyTotal = 197_613_084 + 116_572_036 + 234_263_168 + 228_548_917;
  assert.equal(cdAgy.rawTotal, expectedAgyTotal);
});

test('reconcileAccountGap proportionally scales multi-account over-attributed days, handles zero-cost & stray days, and trims stored unattributed first', async () => {
  const stats = {
    schemaVersion: 2,
    generatedAt: '2026-12-30T14:10:04.337Z',
    timeZone: 'Asia/Shanghai',
    users: [{
      id: 'wty',
      name: 'wty',
      periods: {
        today: { totalTokens: 0, costUsd: 0, clients: {} },
        month: { totalTokens: 1000, costUsd: 10, clients: { codex: 400, antigravity: 600 } },
        allTime: { totalTokens: 1000, costUsd: 10, clients: { codex: 400, antigravity: 600 } }
      },
      devices: [{
        id: 'dev-1',
        name: 'desktop',
        platform: 'linux',
        updatedAt: '2026-12-30T14:00:00.000Z',
        stale: false,
        historyAvailable: true,
        activeDays: 3,
        history: {
          daily: [
            // Multi-account over-attributed Codex (3 accounts summing to 900 vs cap 100) + zero cost
            { date: '2026-12-25', tokens: 100, cost: 0, perClient: { codex: { tokens: 100, cost: 0 } } },
            // Multi-account over-attributed Codex with over-attributed cost too (300/600 vs cap 300, cost 12/24 vs cap 10)
            { date: '2026-12-26', tokens: 300, cost: 10, perClient: { codex: { tokens: 300, cost: 10 } } },
            // AGY day with real account 500 + stored unattributed 200 vs cap 600 -> unattributed trimmed to 100, real account stays 500!
            { date: '2026-12-27', tokens: 600, cost: 6, perClient: { antigravity: { tokens: 600, cost: 6 } } }
            // Dec 28 has NO device row at all, but accountDaily has a stray codex row -> capped to 0
          ]
        },
        periods: {
          today: { totalTokens: 0, costUsd: 0, clients: {} },
          month: { totalTokens: 1000, costUsd: 10, clients: { codex: 400, antigravity: 600 } },
          allTime: { totalTokens: 1000, costUsd: 10, clients: { codex: 400, antigravity: 600 } }
        }
      }]
    }],
    accounts: [
      { id: 'codex_a11111111111', alias: 'a@x.com', provider: 'codex', plan: 'Pro' },
      { id: 'codex_b22222222222', alias: 'b@x.com', provider: 'codex', plan: 'Pro' },
      { id: 'codex_c33333333333', alias: 'c@x.com', provider: 'codex', plan: 'Pro' },
      { id: 'agy_d44444444444', alias: 'd@x.com', provider: 'antigravity', plan: 'Ultra' }
    ],
    groups: [],
    history: {
      wty: {
        accounts: {
          daily: {
            codex_a11111111111: [
              { date: '2026-12-25', tokens: 300, cost: 0 },
              { date: '2026-12-26', tokens: 300, cost: 12 },
              { date: '2026-12-28', tokens: 500, cost: 5 }
            ],
            codex_b22222222222: [
              { date: '2026-12-25', tokens: 300, cost: 0 },
              { date: '2026-12-26', tokens: 600, cost: 24 }
            ],
            codex_c33333333333: [
              { date: '2026-12-25', tokens: 300, cost: 0 }
            ],
            agy_d44444444444: [
              { date: '2026-12-27', tokens: 500, cost: 5 }
            ],
            unattributed: [
              { date: '2026-12-27', tokens: 200, cost: 2 }
            ]
          }
        }
      }
    }
  };

  const env = bootApp({ search: '?user=wty&period=month&group=account', statsPayload: stats });
  await env.flushMicrotasks();

  // Codex view: exact sum 400 tokens, exact cost 10, zero NaN on zero-cost day, stray Dec 28 zeroed
  env.api.state.provider = 'codex';
  env.api.state.metric = 'tokens';
  const cdCodex = env.api.chartData();
  assert.equal(cdCodex.rawTotal, 400);

  const d25 = cdCodex.rows.find((r) => r.date === '2026-12-25');
  // 100 split equally across 3 accounts -> 34 + 33 + 33 = 100 (exact Hamilton apportionment)
  const d25Vals = [d25.tokensBySeries.codex_a11111111111, d25.tokensBySeries.codex_b22222222222, d25.tokensBySeries.codex_c33333333333];
  assert.deepEqual(d25Vals, [34, 33, 33]);
  assert.equal(d25.costBySeries.codex_a11111111111, 0);

  const d26 = cdCodex.rows.find((r) => r.date === '2026-12-26');
  assert.equal(d26.tokensBySeries.codex_a11111111111, 100);
  assert.equal(d26.tokensBySeries.codex_b22222222222, 200);
  assert.ok(Math.abs(d26.costBySeries.codex_a11111111111 - 10 / 3) < 1e-9);
  assert.ok(Math.abs(d26.costBySeries.codex_b22222222222 - 20 / 3) < 1e-9);

  const d28 = cdCodex.rows.find((r) => r.date === '2026-12-28');
  assert.equal(d28.tokensBySeries.codex_a11111111111, 0);
  assert.equal(d28.costBySeries.codex_a11111111111, 0);

  // AGY view: stored unattributed trimmed from 200 -> 100, real account preserved at 500
  env.api.state.provider = 'antigravity';
  const cdAgy = env.api.chartData();
  assert.equal(cdAgy.rawTotal, 600);
  const d27 = cdAgy.rows.find((r) => r.date === '2026-12-27');
  assert.equal(d27.tokensBySeries.agy_d44444444444, 500);
  assert.equal(d27.tokensBySeries.unattributed, 100);
  assert.equal(d27.costBySeries.agy_d44444444444, 5);
  assert.equal(d27.costBySeries.unattributed, 1);
});

test('#chart-provider switch clears incompatible pinned #chart-quota-overlay while preserving "off", compatible pins, and provider=all', async () => {
  const stats = buildYjwShapedStats();
  const env = bootApp({
    search: '?user=yjw&group=device',
    statsPayload: stats
  });
  await env.flushMicrotasks();

  const providerEl = env.getEl('chart-provider');
  const overlayEl = env.getEl('chart-quota-overlay');

  // Default under provider=all selects AGY (higher recent usage)
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'agy_9ad7cf25fefc');
  assert.equal(overlayEl.value, 'agy_9ad7cf25fefc');

  // 1) User manually pins AGY in #chart-quota-overlay, then switches #chart-provider -> codex
  overlayEl.dispatchEvent('change', { target: { value: 'agy_9ad7cf25fefc' } });
  assert.equal(env.api.state.chartQuotaOverlay, 'agy_9ad7cf25fefc');

  providerEl.dispatchEvent('change', { target: { value: 'codex' } });
  // Incompatible AGY pin MUST be cleared & persisted as '', auto-selecting Codex 7d series!
  assert.equal(env.api.state.chartQuotaOverlay, '');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'codex_bf3a8051c314');
  assert.equal(overlayEl.value, 'codex_bf3a8051c314');
  assert.doesNotMatch(overlayEl.innerHTML, /agy_9ad7cf25fefc/);
  const savedAfterCodex = JSON.parse(env.storage.get('token-usage-ui-prefs-v1'));
  assert.equal(savedAfterCodex.chartQuotaOverlay, '');

  // 2) User manually pins a compatible Codex account (codex_secondary001), then switches provider -> all -> codex
  overlayEl.dispatchEvent('change', { target: { value: 'codex_secondary001' } });
  assert.equal(env.api.state.chartQuotaOverlay, 'codex_secondary001');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'codex_secondary001');

  providerEl.dispatchEvent('change', { target: { value: 'all' } });
  // Pin MUST be preserved when switching to provider='all'
  assert.equal(env.api.state.chartQuotaOverlay, 'codex_secondary001');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'codex_secondary001');

  providerEl.dispatchEvent('change', { target: { value: 'codex' } });
  // Compatible Codex pin MUST be preserved when switching to provider='codex'
  assert.equal(env.api.state.chartQuotaOverlay, 'codex_secondary001');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'codex_secondary001');

  // 3) Switching provider -> antigravity clears incompatible Codex pin and auto-selects AGY
  providerEl.dispatchEvent('change', { target: { value: 'antigravity' } });
  assert.equal(env.api.state.chartQuotaOverlay, '');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'agy_9ad7cf25fefc');
  assert.equal(overlayEl.value, 'agy_9ad7cf25fefc');
  assert.doesNotMatch(overlayEl.innerHTML, /codex_bf3a8051c314/);

  // 4) Explicit "off" MUST be preserved across provider switches
  overlayEl.dispatchEvent('change', { target: { value: 'off' } });
  assert.equal(env.api.state.chartQuotaOverlay, 'off');
  assert.equal(env.api.state.usageActiveBandSeries, null);

  providerEl.dispatchEvent('change', { target: { value: 'codex' } });
  assert.equal(env.api.state.chartQuotaOverlay, 'off');
  assert.equal(env.api.state.usageActiveBandSeries, null);
  assert.equal(overlayEl.value, 'off');

  providerEl.dispatchEvent('change', { target: { value: 'all' } });
  assert.equal(env.api.state.chartQuotaOverlay, 'off');
  assert.equal(env.api.state.usageActiveBandSeries, null);
});

test('booting with stale localStorage incompatible pin (provider=codex + chartQuotaOverlay=AGY) self-heals cleanly', async () => {
  const stats = buildYjwShapedStats();
  const env = bootApp({
    search: '?user=yjw&group=device',
    prefs: {
      v: 1,
      user: 'yjw',
      tab: 'usage',
      chartGroup: 'device',
      provider: 'codex',
      chartQuotaOverlay: 'agy_9ad7cf25fefc'
    },
    statsPayload: stats
  });
  await env.flushMicrotasks();

  assert.equal(env.api.state.provider, 'codex');
  assert.equal(env.api.state.chartQuotaOverlay, '');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'codex_bf3a8051c314');
  assert.equal(env.getEl('chart-quota-overlay').value, 'codex_bf3a8051c314');
});
