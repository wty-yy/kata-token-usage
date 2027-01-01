'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS_PATH = path.join(__dirname, '../public/app.js');
const APP_JS_SOURCE = fs.readFileSync(APP_JS_PATH, 'utf8');
const PUBLIC_DATA_PATH = path.join(__dirname, '../src/public-data.js');

function loadPublicData() {
  const vendorUsagePath = path.join(__dirname, '../vendor/token-monitor/src/shared/usage.js');
  if (fs.existsSync(vendorUsagePath)) {
    return require(PUBLIC_DATA_PATH);
  }
  // Source repo keeps upstream vendor packed in assets/upstream.tar.xz; stub the two non-quota helpers only when absent
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (parent && parent.filename === PUBLIC_DATA_PATH) {
      if (request.endsWith('/shared/usage')) return { isPeriodExpired: () => false };
      if (request.endsWith('/shared/syncUploadInterval')) return { staleAfterMsForSyncUpload: (_v, ms) => ms };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[PUBLIC_DATA_PATH];
    return require(PUBLIC_DATA_PATH);
  } finally {
    Module._load = origLoad;
  }
}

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
    style: { setProperty() {}, removeProperty() {} },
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
  nowMs = Date.parse('2027-01-01T08:55:00.000Z'),
  search = '?user=yjw',
  lang = 'zh',
  statsPayload
} = {}) {
  let fakeNow = nowMs;
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };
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
    history: { state: null, replaceState() {}, pushState() {} },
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
      if (url === '/api/public/uploads') {
        return makeResponse({ generatedAt: statsPayload.generatedAt, timeZone: 'Asia/Shanghai', users: [] });
      }
      return makeResponse(statsPayload, {
        headers: {
          etag: '"obs-etag"',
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
    render,
    renderChart,
    renderProfileQuotaRow,
    getQuotaSeriesForUser,
    getUserQuotaAccountIds,
    getProfileLiveQuotaEntries,
    getAvailable7dAccounts,
    resolveUsageQuotaSeries,
    activateProfileQuotaAccount
  })`, ctx);

  return {
    api,
    getEl,
    async flushMicrotasks() {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
  };
}

test('buildPublicQuotaWindows exposes sorted observer users (ou) while keeping m strictly for positive token/cost members', () => {
  const { buildPublicQuotaWindows, projectPublicStats, buildMonthlyShareSnapshot } = loadPublicData();
  const nowMs = Date.parse('2027-01-01T08:55:00Z');
  const nowSec = Math.floor(nowMs / 1000);

  const rows = [
    // Old yjw AGY account (ji***35@gmail.com) with attributed tokens, stale observation (25.9h ago)
    {
      provider: 'antigravity',
      accountKey: 'agy_9ad7cf25fefc',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-02',
      startSec: nowSec - 5 * 86400,
      resetSec: nowSec + 2 * 86400,
      windowMin: 10080,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 672,
      lastObservedSec: nowSec - 26 * 3600,
      source: 'rpc',
      pts: [[100, 672]],
      devices: {
        'yjw:yjw-desktop-dvffb09': { u: 'yjw', t: 1_280_000_000, c: 790.0, msg: 500, at: nowSec - 26 * 3600 }
      }
    },
    // Newly switched live yjw AGY account (yx***60@gmail.com) with ZERO attributed tokens (t=0, c=0)
    // Plus a deleted/invalid user that MUST be filtered out by validUsers
    {
      provider: 'antigravity',
      accountKey: 'agy_c37906a09ec8',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-03',
      startSec: nowSec - 4 * 86400,
      resetSec: nowSec + 3 * 86400,
      windowMin: 10080,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 720,
      lastObservedSec: nowSec - 1800,
      source: 'rpc',
      pts: [[100, 720]],
      devices: {
        'yjw:yjw-desktop-dvffb09': { u: 'yjw', t: 0, c: 0, msg: 0, at: nowSec - 1800 },
        'ghost:old-box': { u: 'deleted-user', t: 0, c: 0, msg: 0, at: nowSec - 3600 }
      }
    },
    // Shared pool: wty contributed tokens, yjw only observed with 0 tokens -> ou=['wty','yjw'], m={'wty':[...]}
    {
      provider: 'antigravity',
      accountKey: 'agy_aaaa00000001',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-04',
      startSec: nowSec - 2 * 86400,
      resetSec: nowSec + 5 * 86400,
      windowMin: 10080,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 400,
      lastObservedSec: nowSec - 600,
      source: 'oauth',
      pts: [[60, 400]],
      devices: {
        'wty:box1': { u: 'wty', t: 500_000, c: 1.25, msg: 10, at: nowSec - 600 },
        'yjw:box2': { u: 'yjw', t: 0, c: 0, msg: 0, at: nowSec - 600 }
      }
    },
    // Curve-only row with empty devices -> ou omitted completely
    {
      provider: 'antigravity',
      accountKey: 'agy_bbbb00000002',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-05',
      startSec: nowSec - 86400,
      resetSec: nowSec + 6 * 86400,
      windowMin: 10080,
      plan: 'Pro',
      maxUsedTenths: 100,
      lastObservedSec: nowSec - 600,
      source: 'oauth',
      pts: [[10, 100]],
      devices: {}
    }
  ];

  const privateMeta = {
    agy_9ad7cf25fefc: { hint: 'ji***35@gmail.com', plan: 'Google AI Ultra 20x' },
    agy_c37906a09ec8: { hint: 'yx***60@gmail.com', plan: 'Google AI Ultra 20x' }
  };
  const qw = buildPublicQuotaWindows(rows, {}, privateMeta, new Set(['yjw', 'wty']), []);
  assert.ok(qw);

  const newAgy = qw.series.find((s) => s.a === 'agy_c37906a09ec8');
  assert.ok(newAgy);
  assert.deepEqual(newAgy.ou, ['yjw']); // valid observer exposed, deleted-user stripped
  assert.deepEqual(newAgy.w[0].m, {}); // NO 0% ghost member in m!
  assert.equal(newAgy.w[0].t, 0);
  assert.equal(newAgy.w[0].c, 0);

  const shared = qw.series.find((s) => s.a === 'agy_aaaa00000001');
  assert.deepEqual(shared.ou, ['wty', 'yjw']); // deterministic sorted order
  assert.deepEqual(shared.w[0].m, { wty: [500_000, 1.25] }); // yjw NOT added to m with [0, 0]!

  const orphan = qw.series.find((s) => s.a === 'agy_bbbb00000002');
  assert.equal(Object.hasOwn(orphan, 'ou'), false);

  // Verify v1/v2 projection parity preserves ou verbatim
  const snap = {
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: 'Asia/Shanghai',
    users: [
      { id: 'yjw', name: 'yjw', periods: {}, devices: [] },
      { id: 'wty', name: 'wty', periods: {}, devices: [] }
    ],
    accounts: [
      { id: 'agy_9ad7cf25fefc', alias: 'ji***35@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' }
    ],
    groups: [],
    periods: {},
    history: {},
    quotaWindows: qw
  };
  const v1 = projectPublicStats(snap, 1);
  const v2 = projectPublicStats(snap, 2);
  assert.deepEqual(v2.quotaWindows, v1.quotaWindows);
  assert.deepEqual(v2.quotaWindows.series.find((s) => s.a === 'agy_c37906a09ec8').ou, ['yjw']);

  // Monthly share stays strictly free of 0% ghost members from ou
  const share = buildMonthlyShareSnapshot(snap, { month: '2027-01', now: nowMs });
  for (const acctReport of share.accounts || []) {
    for (const member of acctReport.members || []) {
      assert.ok(member.tokens > 0, 'Monthly share must never contain 0-token ghost members');
    }
  }
});

test('frontend shows zero-token live observed account (yjw agy_c37906a09ec8) in user top bar and reset-cycle selector without leaking to other users', async () => {
  const { buildPublicQuotaWindows, projectPublicStats } = loadPublicData();
  const nowMs = Date.parse('2027-01-01T08:55:00Z');
  const nowSec = Math.floor(nowMs / 1000);

  const qw = buildPublicQuotaWindows([
    // Old yjw account: stale 26h ago
    {
      provider: 'antigravity',
      accountKey: 'agy_9ad7cf25fefc',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-03',
      startSec: nowSec - 5 * 86400,
      resetSec: nowSec + 2 * 86400,
      windowMin: 10080,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 672,
      lastObservedSec: nowSec - 26 * 3600,
      source: 'rpc',
      pts: [[100, 672]],
      devices: {
        'yjw:yjw-desktop-dvffb09': { u: 'yjw', t: 1_280_000_000, c: 790.0, msg: 500, at: nowSec - 26 * 3600 }
      }
    },
    // New live yjw account (yx***60@gmail.com): 5h + 7d, ZERO attributed tokens
    {
      provider: 'antigravity',
      accountKey: 'agy_c37906a09ec8',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '5h',
      windowKey: '2027-01-01T11:17',
      startSec: nowSec - 2 * 3600,
      resetSec: nowSec + 3 * 3600,
      windowMin: 300,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 143,
      lastObservedSec: nowSec - 1500,
      source: 'rpc',
      pts: [[100, 143]],
      devices: {
        'yjw:yjw-desktop-dvffb09': { u: 'yjw', t: 0, c: 0, msg: 0, at: nowSec - 1500 }
      }
    },
    {
      provider: 'antigravity',
      accountKey: 'agy_c37906a09ec8',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-03b',
      startSec: nowSec - 4 * 86400,
      resetSec: nowSec + 3 * 86400,
      windowMin: 10080,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 720,
      lastObservedSec: nowSec - 1500,
      source: 'rpc',
      pts: [[100, 720]],
      devices: {
        'yjw:yjw-desktop-dvffb09': { u: 'yjw', t: 0, c: 0, msg: 0, at: nowSec - 1500 }
      }
    },
    // Unrelated user wty account (must NOT leak into yjw!)
    {
      provider: 'antigravity',
      accountKey: 'agy_cccc00000003',
      pool: 'gemini',
      poolLabel: 'Gemini',
      windowKind: '7d',
      windowKey: '2027-01-04',
      startSec: nowSec - 2 * 86400,
      resetSec: nowSec + 5 * 86400,
      windowMin: 10080,
      plan: 'Google AI Ultra 20x',
      maxUsedTenths: 120,
      lastObservedSec: nowSec - 600,
      source: 'rpc',
      pts: [[30, 120]],
      devices: {
        'wty:yy-x570': { u: 'wty', t: 0, c: 0, msg: 0, at: nowSec - 600 }
      }
    }
  ], {}, {
    agy_9ad7cf25fefc: { hint: 'ji***35@gmail.com', plan: 'Google AI Ultra 20x' },
    agy_c37906a09ec8: { hint: 'yx***60@gmail.com', plan: 'Google AI Ultra 20x' },
    agy_cccc00000003: { hint: 'wt***@example.com', plan: 'Google AI Ultra 20x' }
  }, new Set(['yjw', 'wty']), []);

  const statsPayload = projectPublicStats({
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: 'Asia/Shanghai',
    users: [
      {
        id: 'yjw',
        name: 'yjw',
        periods: {
          today: { totalTokens: 149_000_000, costUsd: 95, clients: { antigravity: 149_000_000 } },
          month: { totalTokens: 149_000_000, costUsd: 95, clients: { antigravity: 149_000_000 } },
          allTime: { totalTokens: 1_500_000_000, costUsd: 900, clients: { antigravity: 1_500_000_000 } }
        },
        devices: [{
          id: 'dev-yjw',
          name: 'yjw-desktop-dvffb09',
          platform: 'win32-x64',
          updatedAt: new Date(nowMs - 1500 * 1000).toISOString(),
          stale: false,
          historyAvailable: true,
          activeDays: 5,
          history: {
            daily: [
              { date: '2026-12-30', tokens: 200_000_000, cost: 120, perClient: { antigravity: { tokens: 200_000_000, cost: 120 } } },
              { date: '2027-01-01', tokens: 149_000_000, cost: 95, perClient: { antigravity: { tokens: 149_000_000, cost: 95 } } }
            ]
          },
          periods: {
            today: { totalTokens: 149_000_000, costUsd: 95, clients: { antigravity: 149_000_000 } },
            month: { totalTokens: 149_000_000, costUsd: 95, clients: { antigravity: 149_000_000 } },
            allTime: { totalTokens: 1_500_000_000, costUsd: 900, clients: { antigravity: 1_500_000_000 } }
          }
        }]
      },
      {
        id: 'wty',
        name: 'wty',
        periods: {
          today: { totalTokens: 10_000_000, costUsd: 5, clients: { antigravity: 10_000_000 } },
          month: { totalTokens: 10_000_000, costUsd: 5, clients: { antigravity: 10_000_000 } },
          allTime: { totalTokens: 10_000_000, costUsd: 5, clients: { antigravity: 10_000_000 } }
        },
        devices: [{
          id: 'dev-wty',
          name: 'yy-X570-UD',
          platform: 'linux-x64',
          updatedAt: new Date(nowMs - 600 * 1000).toISOString(),
          stale: false,
          historyAvailable: true,
          activeDays: 1,
          history: {
            daily: [{ date: '2027-01-01', tokens: 10_000_000, cost: 5, perClient: { antigravity: { tokens: 10_000_000, cost: 5 } } }]
          },
          periods: {
            today: { totalTokens: 10_000_000, costUsd: 5, clients: { antigravity: 10_000_000 } },
            month: { totalTokens: 10_000_000, costUsd: 5, clients: { antigravity: 10_000_000 } },
            allTime: { totalTokens: 10_000_000, costUsd: 5, clients: { antigravity: 10_000_000 } }
          }
        }]
      }
    ],
    // Note: agy_c37906a09ec8 has 0 attributed tokens, so it is NOT in stats.accounts (only in quotaWindows.accounts)
    accounts: [
      { id: 'agy_9ad7cf25fefc', alias: 'ji***35@gmail.com', provider: 'antigravity', plan: 'Google AI Ultra 20x' }
    ],
    groups: [],
    history: {
      yjw: {
        accounts: {
          daily: {
            agy_9ad7cf25fefc: [{ date: '2026-12-30', tokens: 200_000_000, cost: 120 }],
            unattributed: [{ date: '2027-01-01', tokens: 149_000_000, cost: 95 }]
          }
        }
      },
      wty: {}
    },
    quotaWindows: qw
  }, 2);

  const env = bootApp({ nowMs, search: '?user=yjw', lang: 'zh', statsPayload });
  await env.flushMicrotasks();

  // 1) yjw sees BOTH old ji***35@gmail.com AND new zero-token live yx***60@gmail.com, NOT wty's account
  const yjwIds = env.api.getUserQuotaAccountIds('yjw');
  assert.equal(yjwIds.has('agy_9ad7cf25fefc'), true);
  assert.equal(yjwIds.has('agy_c37906a09ec8'), true);
  assert.equal(yjwIds.has('agy_cccc00000003'), false);

  // Top-bar quota row renders yx***60@gmail.com live pill (fresh, 28% left) alongside ji***35@gmail.com
  const profileRowHtml = env.getEl('profile-quota-row').innerHTML;
  assert.match(profileRowHtml, /data-profile-quota-account="agy_c37906a09ec8"[\s\S]*?yx\*\*\*60@gmail\.com[\s\S]*?7d 剩 28\.0%/);
  assert.doesNotMatch(profileRowHtml, /agy_cccc00000003/);

  // Reset-cycle dropdown includes yx***60@gmail.com and selecting it renders both 5h + 7d live badges cleanly
  const avail7d = env.api.getAvailable7dAccounts('yjw');
  assert.ok(avail7d.some((a) => a.id === 'agy_c37906a09ec8'));
  assert.ok(!avail7d.some((a) => a.id === 'agy_cccc00000003'));
  const overlayHtml = env.getEl('chart-quota-overlay').innerHTML;
  assert.match(overlayHtml, /value="agy_c37906a09ec8"/);

  env.api.activateProfileQuotaAccount('agy_c37906a09ec8');
  assert.equal(env.api.state.user, 'yjw');
  assert.equal(env.api.state.tab, 'usage');
  assert.equal(env.api.state.chartQuotaOverlay, 'agy_c37906a09ec8');
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'agy_c37906a09ec8');
  const stripHtml = env.getEl('usage-quota-cycles').innerHTML;
  assert.match(stripHtml, /yx\*\*\*60@gmail\.com/);
  assert.match(stripHtml, /5h 剩 85\.7%/);
  assert.match(stripHtml, /7d 剩 28\.0%/);

  // 2) Isolation check: switching to ?user=wty sees ONLY wty's observer account, NEVER yjw's!
  const wtyIds = env.api.getUserQuotaAccountIds('wty');
  assert.equal(wtyIds.has('agy_cccc00000003'), true);
  assert.equal(wtyIds.has('agy_c37906a09ec8'), false);
  assert.equal(wtyIds.has('agy_9ad7cf25fefc'), false);

  env.api.state.user = 'wty';
  env.api.state.chartQuotaOverlay = '';
  env.api.render();
  const wtyRowHtml = env.getEl('profile-quota-row').innerHTML;
  assert.match(wtyRowHtml, /agy_cccc00000003/);
  assert.doesNotMatch(wtyRowHtml, /agy_c37906a09ec8/);
  assert.equal(env.api.state.usageActiveBandSeries?.a, 'agy_cccc00000003');
});

test('backwards compatibility: legacy snapshots without series.ou still work via win.m and account history', async () => {
  const nowMs = Date.parse('2027-01-01T08:55:00Z');
  const nowSec = Math.floor(nowMs / 1000);
  const legacyStats = {
    schemaVersion: 2,
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: 'Asia/Shanghai',
    users: [{
      id: 'yjw',
      name: 'yjw',
      periods: {
        today: { totalTokens: 1000, costUsd: 0.1, clients: { antigravity: 1000 } },
        month: { totalTokens: 1000, costUsd: 0.1, clients: { antigravity: 1000 } },
        allTime: { totalTokens: 1000, costUsd: 0.1, clients: { antigravity: 1000 } }
      },
      devices: [{
        id: 'dev-1',
        name: 'box',
        platform: 'win32-x64',
        updatedAt: new Date(nowMs - 60_000).toISOString(),
        stale: false,
        historyAvailable: true,
        activeDays: 1,
        history: { daily: [{ date: '2027-01-01', tokens: 1000, cost: 0.1, perClient: { antigravity: { tokens: 1000, cost: 0.1 } } }] },
        periods: {
          today: { totalTokens: 1000, costUsd: 0.1, clients: { antigravity: 1000 } },
          month: { totalTokens: 1000, costUsd: 0.1, clients: { antigravity: 1000 } },
          allTime: { totalTokens: 1000, costUsd: 0.1, clients: { antigravity: 1000 } }
        }
      }]
    }],
    accounts: [],
    groups: [],
    history: {},
    quotaWindows: {
      v: 1,
      accounts: [{ id: 'agy_dddd00000004', alias: 'le***@example.com', provider: 'antigravity', plan: 'Pro' }],
      series: [{
        pr: 'antigravity',
        a: 'agy_dddd00000004',
        pl: 'gemini',
        lb: 'Gemini',
        k: '7d',
        wm: 10080,
        plan: 'Pro',
        // Intentionally NO ou field!
        w: [{
          s: nowSec - 86400,
          r: nowSec + 6 * 86400,
          u: 100,
          o: nowSec - 300,
          src: 'rpc',
          p: [10, 100],
          t: 1000,
          c: 0.1,
          m: { yjw: [1000, 0.1] }
        }]
      }]
    }
  };

  const env = bootApp({ nowMs, search: '?user=yjw', lang: 'en', statsPayload: legacyStats });
  await env.flushMicrotasks();
  assert.equal(env.api.getUserQuotaAccountIds('yjw').has('agy_dddd00000004'), true);
  assert.match(env.getEl('profile-quota-row').innerHTML, /agy_dddd00000004/);
});
