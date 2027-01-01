'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const qw = require('./quota-windows.cjs');
const agy = require('./agy-accounts.cjs');

function makeJwt(payload) {
 const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
 const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
 return `${h}.${p}.sig`;
}

function encodeVarint(val) {
 let v = BigInt(val);
 const out = [];
 while (v >= 0x80n) {
  out.push(Number((v & 0x7fn) | 0x80n));
  v >>= 7n;
 }
 out.push(Number(v));
 return Buffer.from(out);
}
function pbVarint(fn, val) { return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]); }
function pbBytes(fn, buf) {
 const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
 return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
}
function createConvDb(filePath, steps, gens) {
 fs.mkdirSync(path.dirname(filePath), { recursive: true });
 const db = new DatabaseSync(filePath);
 db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
 const insStep = db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (?, ?)');
 for (const [idx, tsSec] of steps) insStep.run(idx, pbBytes(1, pbVarint(1, tsSec)));
 const insGen = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)');
 gens.forEach((g, i) => {
  const usage = Buffer.concat([
   pbVarint(2, g.input),
   pbVarint(3, g.output),
   pbVarint(4, g.cacheWrite || 0),
   pbVarint(5, g.cacheRead || 0),
   pbBytes(11, g.responseId)
  ]);
  const kv = (k, v) => pbBytes(20, Buffer.concat([pbBytes(1, k), pbBytes(2, v)]));
  const modelParts = [
   pbBytes(4, usage),
   pbBytes(19, g.modelId),
   kv('trajectory_source', 'CORTEX_TRAJECTORY_SOURCE_CLI'),
   kv('last_step_index', String(g.stepIndex))
  ];
  insGen.run(i, Buffer.concat([pbBytes(1, Buffer.concat(modelParts)), pbVarint(2, g.stepIndex)]));
 });
 db.close();
}

function makeIsolatedEnv(home, extra = {}) {
 return {
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  XDG_CONFIG_HOME: path.join(home, '.config'),
  CODEX_HOME: path.join(home, '.codex'),
  GEMINI_CLI_HOME: path.join(home, '.gemini'),
  ...extra
 };
}

test('Codex window classification, pool normalization, deterministic hashing, and point thinning', () => {
 assert.deepEqual(qw.classifyCodexWindowMin(300), { kind: '5h', windowMin: 300 });
 assert.deepEqual(qw.classifyCodexWindowMin(299), { kind: '5h', windowMin: 300 });
 assert.deepEqual(qw.classifyCodexWindowMin(10080), { kind: '7d', windowMin: 10080 });
 assert.deepEqual(qw.classifyCodexWindowMin(10081), { kind: '7d', windowMin: 10080 });
 assert.equal(qw.classifyCodexWindowMin(null), null);
 assert.equal(qw.classifyCodexWindowMin(60), null);
 assert.deepEqual(qw.normalizeCodexPool('codex', null), { pool: 'codex', poolLabel: 'Codex' });
 assert.deepEqual(qw.normalizeCodexPool('codex_bengalfox', 'GPT-5.3 Codex Spark'), {
  pool: 'codex_bengalfox',
  poolLabel: 'GPT-5.3 Codex Spark'
 });
 assert.deepEqual(qw.normalizeAgyPool('Gemini 5-hour'), { pool: 'gemini', poolLabel: 'Gemini' });
 assert.deepEqual(qw.normalizeAgyPool('Claude/GPT weekly'), { pool: 'claude_gpt', poolLabel: 'Claude / GPT' });
 assert.deepEqual(qw.normalizeAgyPool('Gemini 4 Argon 5-hour'), { pool: 'gemini_argon', poolLabel: 'Gemini 4 Argon' });
 const k1 = qw.codexAccountKey('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE');
 const k2 = qw.codexAccountKey('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
 assert.equal(k1, k2);
 assert.match(k1, /^codex_[0-9a-f]{12}$/);
 for (const [raw, expected] of [
  ['x@example.com', '***@example.com'],
  ['ab@example.com', 'a***@example.com'],
  ['abc@example.com', 'ab***@example.com'],
  ['abcd@example.com', 'ab***@example.com'],
  ['john@example.com', 'jo***@example.com'],
  ['alice@example.com', 'al***e@example.com'],
  ['abcde@example.com', 'ab***e@example.com'],
  ['abcdef@example.com', 'ab***ef@example.com'],
  ['alice.smith@example.com', 'al***th@example.com']
 ]) {
  assert.equal(qw.maskEmailHint(raw), expected);
  assert.equal(qw.maskEmailHint(raw), agy.maskEmailHint(raw));
 }
 for (const [incoming, existing, expected] of [
  ['al***th@gmail.com', 'a***h@g***', 'al***th@gmail.com'],
  ['a***h@g***', 'al***th@gmail.com', 'al***th@gmail.com'],
  ['ab***e@gmail.com', 'a***e@gmail.com', 'ab***e@gmail.com'],
  ['a***e@gmail.com', 'ab***e@gmail.com', 'ab***e@gmail.com'],
  ['jo***@gmail.com', 'j***n@gmail.com', 'jo***@gmail.com'],
  ['j***n@gmail.com', 'jo***@gmail.com', 'jo***@gmail.com'],
  ['ab***@gmail.com', 'a***@gmail.com', 'ab***@gmail.com'],
  ['a***@gmail.com', 'ab***@gmail.com', 'ab***@gmail.com'],
  ['ab***ef@gmail.com', 'ab***e@gmail.com', 'ab***ef@gmail.com'],
  ['ab***e@gmail.com', 'ab***ef@gmail.com', 'ab***ef@gmail.com']
 ]) {
  assert.equal(qw.preferBetterHint(incoming, existing), expected);
  assert.equal(qw.preferBetterHint(incoming, existing), agy.preferBetterHint(incoming, existing));
 }
 const dense5h = [];
 for (let m = 0; m <= 300; m += 5) {
  const u = m === 100 ? 120 : Math.min(1000, m * 4);
  dense5h.push([m, u]);
 }
 const thinned5h = qw.normalizePoints(dense5h, 300, 20);
 assert.ok(thinned5h.length <= 20, `expected <= 20 pts, got ${thinned5h.length}`);
 assert.equal(thinned5h[0][0], 0);
 assert.equal(thinned5h.at(-1)[1], 1000);
 for (let i = 1; i < thinned5h.length; i += 1) {
  assert.ok(thinned5h[i][0] > thinned5h[i - 1][0], 'dtMin must be strictly increasing');
  assert.ok(thinned5h[i][1] >= thinned5h[i - 1][1], 'usedTenths must be monotonic non-decreasing');
 }
 const dense7d = [];
 for (let m = 0; m <= 10080; m += 60) {
  dense7d.push([m, Math.min(1000, Math.round((m / 10080) * 1000))]);
 }
 const thinned7d = qw.normalizePoints(dense7d, 10080, 36);
 assert.ok(thinned7d.length <= 36, `expected <= 36 pts, got ${thinned7d.length}`);
});

test('Codex incremental scanner handles 5h+7d, 7d-only, DST 10081, jitter clustering, stale-session drops, byteOffset resume, and cost scaling', (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-codex-test-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '12');
 fs.mkdirSync(sessDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const acctMainUuid = '12345678-1234-4123-8123-123456789abc';
 const acctOldUuid = '99999999-8888-4777-8666-555555555555';
 const mainEmail = 'codex.owner@example.com';
 const mainKey = qw.codexAccountKey(acctMainUuid);
 const oldKey = qw.codexAccountKey(acctOldUuid);
 fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
   account_id: acctMainUuid,
   id_token: makeJwt({
    email: mainEmail,
    'https://api.openai.com/auth': {
     chatgpt_account_id: acctMainUuid,
     chatgpt_plan_type: 'pro'
    }
   })
  }
 }));
 const nowSec = Math.floor(Date.UTC(2026, 11, 11, 12, 0, 0) / 1000);
 const nowMs = nowSec * 1000;
 const reset7d = nowSec + 2 * 86400;
 const reset5h = nowSec + 2 * 3600;
 const ev1Sec = nowSec - 7200;
 const ev2Sec = nowSec - 3600;
 const ev3Sec = nowSec - 1800;
 const f1 = path.join(sessDir, 'rollout-1.jsonl');
 const hugeLine = JSON.stringify({ type: 'response_item', payload: { image: 'A'.repeat(80000) } });
 fs.writeFileSync(f1, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(ev1Sec * 1000).toISOString(), payload: { creator_account_id: acctMainUuid } }),
  hugeLine,
  JSON.stringify({ type: 'turn_context', timestamp: new Date(ev1Sec * 1000).toISOString(), payload: { model: 'gpt-6-astra' } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(ev1Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 40000, cached_input_tokens: 20000, output_tokens: 1000, total_tokens: 41000 },
     last_token_usage: { input_tokens: 40000, cached_input_tokens: 20000, output_tokens: 1000, total_tokens: 41000 }
    },
    rate_limits: {
     limit_id: 'codex',
     limit_name: null,
     primary: { used_percent: 30, window_minutes: 300, resets_at: reset5h },
     secondary: { used_percent: 60, window_minutes: 10081, resets_at: reset7d },
     plan_type: 'pro'
    }
   }
  }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date((ev1Sec + 5) * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 40000, cached_input_tokens: 20000, output_tokens: 1000, total_tokens: 41000 },
     last_token_usage: { input_tokens: 40000, cached_input_tokens: 20000, output_tokens: 1000, total_tokens: 41000 }
    },
    rate_limits: {
     limit_id: 'premium',
     limit_name: null,
     primary: null,
     secondary: null,
     plan_type: 'pro'
    }
   }
  })
 ].join('\n') + '\n');
 const f2 = path.join(sessDir, 'rollout-2-stale.jsonl');
 fs.writeFileSync(f2, [
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(ev2Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 10000 },
     last_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 10000 }
    },
    rate_limits: {
     limit_id: 'codex',
     limit_name: null,
     primary: { used_percent: 12, window_minutes: 10080, resets_at: reset7d + 55 },
     secondary: null,
     plan_type: 'prolite'
    }
   }
  })
 ].join('\n') + '\n');
 const f3 = path.join(sessDir, 'rollout-3-old-acct.jsonl');
 fs.writeFileSync(f3, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(ev1Sec * 1000).toISOString(), payload: { creator_account_id: acctOldUuid } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(ev1Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 5500 },
     last_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 500, total_tokens: 5500 }
    },
    rate_limits: {
     limit_id: 'codex',
     limit_name: null,
     primary: { used_percent: 88.5, window_minutes: 10080, resets_at: reset7d - 7 * 86400 },
     secondary: null,
     plan_type: 'prolite'
    }
   }
  })
 ].join('\n') + '\n');
 const dayStr = qw.readCodexAuth ? '2026-12-11' : '2026-12-11';
 const historyDaily = [{
  date: dayStr,
  tokens: 56500,
  cost: 11.3,
  perClient: { codex: { tokens: 56500, cost: 11.3 } }
 }];
 const res1 = qw.scanCodexQuotaWindows({
  homeDir: home,
  codexHome,
  stateDir,
  env: makeIsolatedEnv(home),
  nowMs,
  timeZone: 'Asia/Shanghai',
  historyDaily
 });
 const serialized = JSON.stringify(res1);
 assert.equal(serialized.includes(acctMainUuid), false);
 assert.equal(serialized.includes(acctOldUuid), false);
 assert.equal(serialized.includes(mainEmail), false);
 assert.equal(serialized.includes('codex.owner'), false);
 assert.equal(res1.accounts[mainKey].hint, 'co***er@example.com');
 assert.equal(res1.accounts[oldKey].hint, '', 'historical account must NOT inherit current auth.json hint');
 assert.equal(res1.accounts[oldKey].plan, 'Pro Lite');
 const win5h = res1.windows.find((w) => w.accountKey === mainKey && w.kind === '5h');
 const win7d = res1.windows.find((w) => w.accountKey === mainKey && w.kind === '7d');
 const winOld = res1.windows.find((w) => w.accountKey === oldKey && w.kind === '7d');
 assert.ok(win5h && win7d && winOld);
 assert.equal(res1.windows.filter((w) => w.accountKey === mainKey && w.kind === '7d').length, 1);
 assert.equal(win7d.tokens, 51000, '41000 (deduped) + 10000');
 assert.equal(win7d.messages, 2);
 assert.ok(win7d.pts.every(([, u]) => u >= 600), `stale 12% drop must be clamped to >= 600, got ${JSON.stringify(win7d.pts)}`);
 assert.equal(Math.round(win7d.cost * 100) / 100, 10.2);
 assert.equal(Math.round(winOld.cost * 100) / 100, 1.1);
 const partialTail = '{"type":"event_msg","timestamp":"2026-12-11T11:50:00Z","payload":{"trun';
 fs.appendFileSync(f1, JSON.stringify({
  type: 'event_msg',
  timestamp: new Date(ev3Sec * 1000).toISOString(),
  payload: {
   type: 'token_count',
   info: {
    total_token_usage: { input_tokens: 55000, cached_input_tokens: 30000, output_tokens: 2000, total_tokens: 57000 },
    last_token_usage: { input_tokens: 15000, cached_input_tokens: 10000, output_tokens: 1000, total_tokens: 16000 }
   },
   rate_limits: {
    limit_id: 'codex',
    limit_name: null,
    primary: { used_percent: 48, window_minutes: 300, resets_at: reset5h + 12 },
    secondary: { used_percent: 74, window_minutes: 10080, resets_at: reset7d + 10 },
    plan_type: 'pro'
   }
  }
 }) + '\n' + partialTail);
 const futureMtime = (Date.now() + 5000) / 1000;
 fs.utimesSync(f1, futureMtime, futureMtime);
 const res2 = qw.scanCodexQuotaWindows({
  homeDir: home,
  codexHome,
  stateDir,
  env: makeIsolatedEnv(home),
  nowMs: nowMs + 60_000,
  timeZone: 'Asia/Shanghai',
  historyDaily
 });
 const win7dAfter = res2.windows.find((w) => w.accountKey === mainKey && w.kind === '7d');
 const win5hAfter = res2.windows.find((w) => w.accountKey === mainKey && w.kind === '5h');
 assert.equal(win7dAfter.tokens, 67000, '51000 + 16000 incremental delta only');
 assert.equal(win7dAfter.pts.at(-1)[1], 740);
 assert.equal(win5hAfter.pts.at(-1)[1], 480);
 const diskCache = JSON.parse(fs.readFileSync(path.join(stateDir, 'quota-codex-cache.json'), 'utf8'));
 assert.equal(diskCache.files[f1].byteOffset, fs.statSync(f1).size - Buffer.byteLength(partialTail, 'utf8'));
});

test('AGY Tier 1 OAuth + Tier 2 RPC dedup, multi-tick curve + idle plateau deferral, log429 anchors, and per-pool token/cost attribution', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-agy-test-')));
 const stateDir = path.join(home, 'state');
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const email1 = 'desktop.one@gmail.com';
 const email2 = 'oauth.two@gmail.com';
 const key1 = qw.agyAccountKey(email1);
 const key2 = qw.agyAccountKey(email2);
 const oauthDir = path.join(home, '.agy2-home', '.gemini', 'antigravity-cli');
 const oauthLogDir = path.join(oauthDir, 'log');
 const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
 const mainLogDir = path.join(home, '.gemini', 'antigravity-cli', 'log');
 fs.mkdirSync(oauthLogDir, { recursive: true });
 fs.mkdirSync(mainLogDir, { recursive: true });
 fs.mkdirSync(convDir, { recursive: true });
 const oauthFile = path.join(oauthDir, 'antigravity-oauth-token');
 const originalOauthContent = JSON.stringify({
  token: { access_token: 'secret-access-tok', refresh_token: 'secret-refresh-tok', expiry: '2026-12-10T00:00:00Z' },
  id_token_email: email2
 });
 fs.writeFileSync(oauthFile, originalOauthContent);
 fs.writeFileSync(path.join(oauthLogDir, 'cli-20261205_180000.log'), [
  `I1205 18:00:01.000 1 auth.go:1] applyAuthResult: email=${email2}`,
  'E1205 18:09:40.022 1 err.go:1] transport error (ResourceExhausted, HTTP 429): Third-party quota reached. Please switch to Gemini models. Resets in 142h58m27s.',
  'E1205 18:09:40.099 1 err.go:1] transport error (ResourceExhausted, HTTP 429): Third-party quota reached. Please switch to Gemini models. Resets in 142h58m27s.',
  'E1205 18:10:00.000 1 err.go:1] transport error (ResourceExhausted, HTTP 429): Gemini model quota reached. Resets in 2h15m0s.'
 ].join('\n'));
 const nowSec = Math.floor(Date.UTC(2026, 11, 11, 10, 0, 0) / 1000);
 const reset5hSec = nowSec + 3 * 3600;
 const genTsSec = nowSec - 1800;
 const convId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 fs.writeFileSync(path.join(mainLogDir, 'cli-20261211_170000.log'), [
  `I1211 17:00:00.000 1 a.go:1] applyAuthResult: email=${email2}`,
  `I1211 17:00:01.000 1 a.go:2] Resuming conversation ${convId}`
 ].join('\n'));
 createConvDb(path.join(convDir, `${convId}.db`), [[1, genTsSec], [2, genTsSec + 60]], [
  { stepIndex: 1, responseId: 'agy-gem-1', modelId: 'gemini-4-neon', input: 10000, output: 2000, cacheRead: 88000, cacheWrite: 0 },
  { stepIndex: 2, responseId: 'agy-cl-1', modelId: 'claude-sonnet-5-5-medium', input: 20000, output: 4000, cacheRead: 176000, cacheWrite: 0 }
 ]);
 const env = makeIsolatedEnv(home);
 agy.scanAgyAccounts({ homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai', nowMs: nowSec * 1000 });
 let oauthUsedFrac = 0.80;
 const mockOauthMod = {
  _officialOAuthClient: () => ({ clientId: 'cid', clientSecret: 'csec' }),
  async fetchRemoteSnapshot(account, deps) {
   await deps.onCredentialRenewed?.(account, { ...account.credential, accessToken: 'new-in-mem-tok' }, account.credential);
   return {
    accountEmail: account.accountEmail,
    accountPlan: 'Google AI Ultra',
    windows: [
     { kind: 'session', name: 'Gemini 5-hour', remainingFraction: oauthUsedFrac, resetTime: new Date(reset5hSec * 1000).toISOString() },
     { kind: 'session', name: 'Claude/GPT 5-hour', remainingFraction: 0.50, resetTime: new Date(reset5hSec * 1000).toISOString() }
    ]
   };
  }
 };
 const mockProbeMod = {
  async probe() {
   return {
    accountEmail: email1,
    accountPlan: 'Google AI Ultra',
    windows: [
     { kind: 'session', name: 'Gemini 5-hour', remainingFraction: 0.65, resetTime: new Date(reset5hSec * 1000).toISOString() }
    ]
   };
  }
 };
 const historyDaily = [{
  date: '2026-12-11',
  tokens: 300000,
  cost: 6.0,
  perClient: { antigravity: { tokens: 300000, cost: 6.0 } },
  perModel: {
   'gemini-4-neon': { tokens: 100000, cost: 1.5 },
   'claude-sonnet-5-5-medium': { tokens: 200000, cost: 4.5 }
  }
 }];
 const tick1Hashes = new Map();
 const p1 = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  historyDaily,
  oauthMod: mockOauthMod,
  probeMod: mockProbeMod,
  collectWindowHashes: tick1Hashes
 });
 assert.equal(fs.readFileSync(oauthFile, 'utf8'), originalOauthContent);
 const p1Json = JSON.stringify(p1);
 assert.equal(p1Json.includes(email1), false);
 assert.equal(p1Json.includes(email2), false);
 assert.equal(p1Json.includes('secret-access-tok'), false);
 assert.equal(p1Json.includes('secret-refresh-tok'), false);
 const gem2 = p1.windows.find((w) => w.accountKey === key2 && w.pool === 'gemini' && w.kind === '5h' && w.source === 'oauth');
 const cl2 = p1.windows.find((w) => w.accountKey === key2 && w.pool === 'claude_gpt' && w.kind === '5h' && w.source === 'oauth');
 const gem1 = p1.windows.find((w) => w.accountKey === key1 && w.pool === 'gemini' && w.kind === '5h' && w.source === 'rpc');
 const log429_7d = p1.windows.find((w) => w.accountKey === key2 && w.pool === 'claude_gpt' && w.kind === '7d' && w.source === 'log429');
 const log429_5h = p1.windows.find((w) => w.accountKey === key2 && w.pool === 'gemini' && w.kind === '5h' && w.source === 'log429');
 assert.ok(gem2 && cl2 && gem1 && log429_7d && log429_5h);
 assert.equal(gem2.tokens, 100000);
 assert.equal(gem2.cost, 1.5);
 assert.equal(gem2.messages, 1);
 assert.equal(gem2.pts[0][1], 200);
 assert.equal(cl2.tokens, 200000);
 assert.equal(cl2.cost, 4.5);
 assert.equal(cl2.messages, 1);
 assert.equal(cl2.pts[0][1], 500);
 assert.equal(gem1.pts[0][1], 350);
 assert.equal(log429_7d.pts[0][1], 1000);
 assert.equal(log429_5h.pts[0][1], 1000);
 const p2 = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 1800) * 1000,
  historyDaily,
  oauthMod: mockOauthMod,
  probeMod: mockProbeMod,
  ackedWindowHashes: tick1Hashes
 });
 assert.equal(p2, null, 'unchanged usage % and tokens must return null to preserve idle heartbeat');
 oauthUsedFrac = 0.45;
 const tick3Hashes = new Map();
 const p3 = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 3600) * 1000,
  historyDaily,
  oauthMod: mockOauthMod,
  probeMod: mockProbeMod,
  ackedWindowHashes: tick1Hashes,
  collectWindowHashes: tick3Hashes
 });
 assert.ok(p3);
 assert.equal(p3.windows.length, 1, 'only the changed Gemini 5h window should be emitted on delta');
 assert.equal(p3.windows[0].accountKey, key2);
 assert.equal(p3.windows[0].pool, 'gemini');
 assert.deepEqual(p3.windows[0].pts, [[120, 200], [150, 200], [180, 550]]);
 qw.resetMemoryCaches(stateDir);
 const reloaded = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 3600) * 1000,
  historyDaily,
  skipLiveProbes: true
 });
 const reloadedGem2 = reloaded.windows.find((w) => w.accountKey === key2 && w.pool === 'gemini' && w.source === 'oauth');
 assert.deepEqual(reloadedGem2.pts, [[120, 200], [150, 200], [180, 550]]);
});

test('TOKEN_MONITOR_QUOTA_WINDOWS_ENABLED=0 disables collector and maxBytes/128-cap trims oldest windows cleanly', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-budget-test-')));
 const stateDir = path.join(home, 'state');
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const disabled = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  stateDir,
  env: makeIsolatedEnv(home, { TOKEN_MONITOR_QUOTA_WINDOWS_ENABLED: '0' }),
  skipLiveProbes: true
 });
 assert.equal(disabled, null);
 const nowSec = Math.floor(Date.now() / 1000);
 const acctKey = qw.codexAccountKey('budget-acct');
 const windows = [];
 const collectHashes = new Map();
 for (let i = 0; i < 140; i += 1) {
  const resetSec = nowSec - (140 - i) * 3600;
  const w = {
   provider: 'codex',
   accountKey: acctKey,
   pool: 'codex',
   poolLabel: 'Codex',
   kind: '5h',
   windowMin: 300,
   startSec: resetSec - 18000,
   resetSec,
   plan: 'Pro',
   source: 'codex_jsonl',
   observedAtSec: resetSec - 60,
   pts: [[10, 100], [100, 500]],
   tokens: 1000 * i,
   cost: 0.1 * i,
   messages: i
  };
  windows.push(w);
  collectHashes.set(qw.windowIdentityKey(w), qw.hashWindowEntry(w));
 }
 const accounts = { [acctKey]: { provider: 'codex', hint: 'bu***ct@example.com', plan: 'Pro' } };
 const hashesCap = new Map(collectHashes);
 const capped = qw.trimQuotaWindowsToBudget({ version: 1, accounts, windows }, 512 * 1024, hashesCap);
 assert.equal(capped.windows.length, 128);
 assert.equal(capped.windows[0].resetSec, windows[12].resetSec, 'oldest 12 windows must be dropped');
 assert.equal(hashesCap.size, 128, 'dropped windows must be removed from collectWindowHashes');
 const hashesTight = new Map(collectHashes);
 const tightBudget = 1200;
 const trimmed = qw.trimQuotaWindowsToBudget({ version: 1, accounts, windows }, tightBudget, hashesTight);
 assert.ok(trimmed && trimmed.windows.length > 0 && trimmed.windows.length < 10);
 assert.ok(Buffer.byteLength(JSON.stringify(trimmed), 'utf8') <= tightBudget);
 assert.equal(trimmed.windows.at(-1).resetSec, windows.at(-1).resetSec, 'newest window must always be kept');
 assert.equal(hashesTight.size, trimmed.windows.length);
});

test('auto-upgrades legacy ***-domain hints in quota-windows-state.json (live, log429, offline fallback) and Codex auth', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-hint-upgrade-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const codexSessDir = path.join(codexHome, 'sessions', '2026', '12');
 const oauthDir = path.join(home, '.gemini', 'antigravity-cli');
 const logDir = path.join(oauthDir, 'log');
 fs.mkdirSync(codexSessDir, { recursive: true });
 fs.mkdirSync(logDir, { recursive: true });
 fs.mkdirSync(stateDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const agyEmail = 'oauth.upgrade@gmail.com';
 const agyKey = qw.agyAccountKey(agyEmail);
 const logEmail = 'log429.owner@example.com';
 const logKey = qw.agyAccountKey(logEmail);
 const codexUuid = '55555555-4444-4333-8222-111111111111';
 const codexKey = qw.codexAccountKey(codexUuid);
 const oauthFile = path.join(oauthDir, 'antigravity-oauth-token');
 fs.writeFileSync(oauthFile, JSON.stringify({
  token: { access_token: 'tok-a', refresh_token: 'tok-r', expiry: '2026-12-12T00:00:00Z' },
  id_token_email: agyEmail
 }));
 const logFile = path.join(logDir, 'cli-20261210_180000.log');
 fs.writeFileSync(logFile, [
  `I1210 18:00:01.000 1 auth.go:1] applyAuthResult: email=${logEmail}`,
  'E1210 18:05:00.000 1 err.go:1] transport error (ResourceExhausted, HTTP 429): Gemini model quota reached. Resets in 2h0m0s.'
 ].join('\n'));
 const logStat = fs.statSync(logFile);
 const nowSec = Math.floor(Date.UTC(2026, 11, 11, 10, 0, 0) / 1000);
 const reset5h = nowSec + 3 * 3600;
 const start5h = reset5h - 300 * 60;
 const resetLog = Math.floor(new Date(2026, 11, 10, 20, 5, 0).getTime() / 1000);
 const startLog = resetLog - 300 * 60;
 const stateFile = path.join(stateDir, 'quota-windows-state.json');
 const seedLegacyState = () => {
  fs.writeFileSync(stateFile, JSON.stringify({
   version: 1,
   accounts: {
    [agyKey]: { provider: 'antigravity', hint: 'o***e@g***', plan: 'Google AI Ultra', lastSeenSec: nowSec - 60 },
    [logKey]: { provider: 'antigravity', hint: 'l***r@e***', plan: '', lastSeenSec: resetLog - 7200 }
   },
   windows: [
    {
     provider: 'antigravity',
     accountKey: agyKey,
     pool: 'gemini',
     poolLabel: 'Gemini',
     kind: '5h',
     windowMin: 300,
     startSec: start5h,
     resetSec: reset5h,
     plan: 'Google AI Ultra',
     source: 'oauth',
     observedAtSec: nowSec - 60,
     pts: [[120, 200]],
     pendingFlatDtMin: null
    },
    {
     provider: 'antigravity',
     accountKey: logKey,
     pool: 'gemini',
     poolLabel: 'Gemini',
     kind: '5h',
     windowMin: 300,
     startSec: startLog,
     resetSec: resetLog,
     plan: '',
     source: 'log429',
     observedAtSec: resetLog - 7200,
     pts: [[180, 1000]],
     pendingFlatDtMin: null
    }
   ],
   log429Cache: {
    [logFile]: {
     mtimeMs: logStat.mtimeMs,
     size: logStat.size,
     anchors: [{
      accountKey: logKey,
      hint: 'l***r@e***',
      pool: 'gemini',
      poolLabel: 'Gemini',
      kind: '5h',
      windowMin: 300,
      startSec: startLog,
      resetSec: resetLog,
      dtMin: 180,
      usedTenths: 1000,
      observedAtSec: resetLog - 7200,
      source: 'log429'
     }]
    }
   }
  }));
 };
 seedLegacyState();
 const codexAuthFile = path.join(codexHome, 'auth.json');
 fs.writeFileSync(codexAuthFile, JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
   account_id: codexUuid,
   id_token: makeJwt({
    email: 'codex.one@example.com',
    'https://api.openai.com/auth': { chatgpt_account_id: codexUuid, chatgpt_plan_type: 'pro' }
   })
  }
 }));
 fs.writeFileSync(path.join(codexSessDir, 'rollout-upgrade.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: new Date((nowSec - 600) * 1000).toISOString(), payload: { creator_account_id: codexUuid } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date((nowSec - 600) * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: { total_token_usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 } },
    rate_limits: {
     limit_id: 'codex',
     primary: { used_percent: 25, window_minutes: 300, resets_at: reset5h },
     plan_type: 'pro'
    }
   }
  })
 ].join('\n') + '\n');
 const env = makeIsolatedEnv(home);
 const mockOauthMod = {
  _officialOAuthClient: () => ({ clientId: 'cid', clientSecret: 'csec' }),
  async fetchRemoteSnapshot(account) {
   return {
    accountEmail: account.accountEmail,
    accountPlan: 'Google AI Ultra',
    windows: [{ kind: 'session', name: 'Gemini 5-hour', remainingFraction: 0.80, resetTime: new Date(reset5h * 1000).toISOString() }]
   };
  }
 };
 const legacyAgyWin = {
  provider: 'antigravity', accountKey: agyKey, pool: 'gemini', poolLabel: 'Gemini', kind: '5h',
  windowMin: 300, startSec: start5h, resetSec: reset5h, plan: 'Google AI Ultra', source: 'oauth',
  observedAtSec: nowSec - 60, pts: [[120, 200]], tokens: 0, cost: 0, messages: 0
 };
 const legacyLogWin = {
  provider: 'antigravity', accountKey: logKey, pool: 'gemini', poolLabel: 'Gemini', kind: '5h',
  windowMin: 300, startSec: startLog, resetSec: resetLog, plan: '', source: 'log429',
  observedAtSec: resetLog - 7200, pts: [[180, 1000]], tokens: 0, cost: 0, messages: 0
 };
 const ackedWithLegacy = new Map([
  [qw.windowIdentityKey(legacyAgyWin), qw.hashWindowEntry(legacyAgyWin, 'o***e@g***')],
  [qw.windowIdentityKey(legacyLogWin), qw.hashWindowEntry(legacyLogWin, 'l***r@e***')]
 ]);
 const collectedHashes = new Map();
 const res = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  codexHome,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  oauthMod: mockOauthMod,
  ackedWindowHashes: ackedWithLegacy,
  collectWindowHashes: collectedHashes
 });
 assert.ok(res, 'upgraded hints must emit windows even when usage points are unchanged');
 assert.equal(res.accounts[agyKey].hint, 'oa***de@gmail.com');
 assert.equal(res.accounts[logKey].hint, 'lo***er@example.com');
 assert.equal(res.accounts[codexKey].hint, 'co***ne@example.com');
 const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
 assert.equal(persisted.accounts[agyKey].hint, 'oa***de@gmail.com');
 assert.equal(persisted.accounts[logKey].hint, 'lo***er@example.com');
 const idleRes = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  codexHome,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 120) * 1000,
  oauthMod: mockOauthMod,
  ackedWindowHashes: collectedHashes
 });
 assert.equal(idleRes, null);
 fs.writeFileSync(codexAuthFile, JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
   account_id: codexUuid,
   id_token: makeJwt({
    email: 'codex.two@example.org',
    'https://api.openai.com/auth': { chatgpt_account_id: codexUuid, chatgpt_plan_type: 'pro' }
   })
  }
 }));
 const codexHintChanged = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  codexHome,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 180) * 1000,
  oauthMod: mockOauthMod,
  ackedWindowHashes: collectedHashes
 });
 assert.ok(codexHintChanged);
 assert.equal(codexHintChanged.accounts[codexKey].hint, 'co***wo@example.org');
 qw.resetMemoryCaches(stateDir);
 seedLegacyState();
 const offlineRes = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  skipLiveProbes: true
 });
 assert.equal(offlineRes.accounts[agyKey].hint, 'oa***de@gmail.com');
 assert.equal(offlineRes.accounts[logKey].hint, 'lo***er@example.com');
});

test('AGY IDE fallback prefers freshest app_storage.json over stale state.vscdb and Tier 2 RPC feeds recordObservedIdeAccount', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-agy2-test-')));
 const stateDir = path.join(home, 'state');
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const staleEmail = 'stale.v1@example.com';
 const freshEmail = 'fresh.v2@example.org';
 const staleKey = qw.agyAccountKey(staleEmail);
 const freshKey = qw.agyAccountKey(freshEmail);
 const stateDb = path.join(home, '.config', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
 const appStorage = path.join(home, '.config', 'Antigravity', 'app_storage.json');
 fs.mkdirSync(path.dirname(stateDb), { recursive: true });
 const db = new DatabaseSync(stateDb);
 db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT);');
 db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('antigravityAuthStatus', ?)")
  .run(JSON.stringify({ name: 'Stale User', email: staleEmail }));
 db.close();
 const nowSec = Math.floor(Date.UTC(2026, 11, 13, 12, 0, 0) / 1000);
 const reset5hSec = nowSec + 3 * 3600;
 const tOldSec = Math.floor(Date.UTC(2026, 3, 10, 9, 0, 0) / 1000);
 const tNewSec = nowSec - 600;
 fs.utimesSync(stateDb, tOldSec, tOldSec);
 fs.writeFileSync(appStorage, JSON.stringify({ 'agy.onboarding.lastLoginUsername': freshEmail }));
 fs.utimesSync(appStorage, tNewSec, tNewSec);
 const env = makeIsolatedEnv(home);
 const sources = agy.discoverAgySources({ homeDir: home, env, platform: 'linux' });
 assert.equal(sources.ideStates.length, 2);
 assert.equal(qw.resolveIdeFallbackEmail(sources), freshEmail);
 const fallbackRes = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  probeMod: {
   async probe() {
    return {
     accountEmail: '',
     accountPlan: 'Google AI Pro',
     windows: [
      { kind: 'session', name: 'Gemini 5-hour', remainingFraction: 0.70, resetTime: new Date(reset5hSec * 1000).toISOString() }
     ]
    };
   }
  }
 });
 assert.ok(fallbackRes.accounts[freshKey], 'freshest app_storage.json account must win in RPC fallback');
 assert.equal(fallbackRes.accounts[freshKey].hint, 'fr***v2@example.org');
 assert.equal(Object.hasOwn(fallbackRes.accounts, staleKey), false, 'stale state.vscdb must not be used');
 const cliStateDir = path.join(home, 'state-cli');
 t.after(() => qw.resetMemoryCaches(cliStateDir));
 const cliRes = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir: cliStateDir,
  env: makeIsolatedEnv(home, { TOKEN_MONITOR_QUOTA_CLI_FALLBACK: '1' }),
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  cliQuotaMod: {
   async readAntigravityCliQuota() {
    return {
     accountPlan: 'Google AI Pro',
     windows: [
      { kind: 'session', name: 'Gemini 5-hour', remainingFraction: 0.60, resetTime: new Date(reset5hSec * 1000).toISOString() }
     ]
    };
   }
  }
 });
 assert.ok(cliRes.accounts[freshKey]);
 assert.equal(Object.hasOwn(cliRes.accounts, staleKey), false);
 const rpcHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-rpc-feed-')));
 const rpcStateDir = path.join(rpcHome, 'state');
 t.after(() => {
  qw.resetMemoryCaches(rpcStateDir);
  agy.resetMemoryCaches(rpcStateDir);
  fs.rmSync(rpcHome, { recursive: true, force: true });
 });
 const rpcEmail = 'rpc.desktop@example.com';
 const rpcKey = qw.agyAccountKey(rpcEmail);
 const rpcEnv = makeIsolatedEnv(rpcHome);
 const ideCacheDir = path.join(rpcHome, '.config', 'tokscale', 'antigravity-cache', 'sessions');
 fs.mkdirSync(ideCacheDir, { recursive: true });
 fs.writeFileSync(path.join(ideCacheDir, '56565656-5656-4565-8565-565656565656-rpc.jsonl'), [
  JSON.stringify({
   responseId: 'rpc-attr-1',
   modelId: 'gemini-4-neon',
   input: 12000,
   output: 3000,
   cacheRead: 5000,
   cacheWrite: 0,
   timestamp: new Date((nowSec - 120) * 1000).toISOString()
  })
 ].join('\n'));
 agy.scanAgyAccounts({ homeDir: rpcHome, stateDir: rpcStateDir, env: rpcEnv, platform: 'linux', timeZone: 'Asia/Shanghai', nowMs: (nowSec - 60) * 1000 });
 const rpcProbeMod = {
  async probe() {
   return {
    accountEmail: rpcEmail,
    accountPlan: 'Google AI Ultra',
    windows: [
     { kind: 'session', name: 'Gemini 5-hour', remainingFraction: 0.75, resetTime: new Date(reset5hSec * 1000).toISOString() }
    ]
   };
  }
 };
 const rpcRes = await qw.collectAgyQuotaWindows({
  homeDir: rpcHome,
  stateDir: rpcStateDir,
  env: rpcEnv,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  probeMod: rpcProbeMod
 });
 const timelineFile = path.join(rpcStateDir, 'agy-auth-timeline.json');
 const persistedTl = JSON.parse(fs.readFileSync(timelineFile, 'utf8'));
 assert.equal(persistedTl.sources['rpc:antigravity'].accountKey, rpcKey);
 assert.equal(persistedTl.sources['rpc:antigravity'].hint, 'rp***op@example.com');
 assert.equal(persistedTl.events.some((e) => e.kind === 'ide' && e.source === 'rpc' && e.accountKey === rpcKey), true);
 const rpcWin = rpcRes.windows.find((w) => w.accountKey === rpcKey && w.pool === 'gemini' && w.kind === '5h');
 assert.ok(rpcWin);
 assert.equal(rpcWin.tokens, 20000);
 assert.equal(rpcWin.messages, 1);
 const pinned = new Date((nowSec - 300) * 1000);
 fs.utimesSync(timelineFile, pinned, pinned);
 const tlMtimeBefore = fs.statSync(timelineFile).mtimeMs;
 await qw.collectAgyQuotaWindows({
  homeDir: rpcHome,
  stateDir: rpcStateDir,
  env: rpcEnv,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 120) * 1000,
  probeMod: rpcProbeMod
 });
 assert.equal(fs.statSync(timelineFile).mtimeMs, tlMtimeBefore, 'repeat RPC snapshot with same email must not rewrite agy-auth-timeline.json');
});

test('collectCodexAccountDaily handles multi-account attribution, thread_settings_applied fallback, no-rate_limits turns, 90d backfill, knownAccounts switch preservation, weighted cost scaling, and incremental appends', (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-codex-daily-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '12');
 const oldSessDir = path.join(codexHome, 'sessions', '2026', '09');
 fs.mkdirSync(sessDir, { recursive: true });
 fs.mkdirSync(oldSessDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const uuidA = 'aaaaaaaa-1111-4111-8111-111111111111';
 const uuidB = 'bbbbbbbb-2222-4222-8222-222222222222';
 const emailA = 'codex.alpha@example.com';
 const emailB = 'codex.beta@example.org';
 const keyA = qw.codexAccountKey(uuidA);
 const keyB = qw.codexAccountKey(uuidB);
 const authPath = path.join(codexHome, 'auth.json');
 const writeAuth = (uuid, email, planType) => {
  fs.writeFileSync(authPath, JSON.stringify({
   auth_mode: 'chatgpt',
   tokens: {
    account_id: uuid,
    id_token: makeJwt({
     email,
     'https://api.openai.com/auth': { chatgpt_account_id: uuid, chatgpt_plan_type: planType }
    })
   }
  }));
 };
 writeAuth(uuidA, emailA, 'pro');
 fs.mkdirSync(stateDir, { recursive: true });
 const cachePath = path.join(stateDir, 'quota-codex-cache.json');
 fs.writeFileSync(cachePath, JSON.stringify({ version: 1, files: { '/stale/v1.jsonl': { mtimeMs: 1, size: 1 } } }));
 const nowSec = Math.floor(Date.UTC(2026, 11, 14, 4, 0, 0) / 1000);
 const nowMs = nowSec * 1000;
 const reset5h = nowSec + 3 * 3600;
 const t1Sec = nowSec - 3600;
 const t2Sec = nowSec - 1800;
 const tOldSec = nowSec - 90 * 86400;
 const fA1 = path.join(sessDir, 'rollout-a1.jsonl');
 fs.writeFileSync(fA1, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(t1Sec * 1000).toISOString(), payload: { creator_account_id: uuidA } }),
  JSON.stringify({ type: 'event_msg', timestamp: new Date(t1Sec * 1000).toISOString(), payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.2-sol' } } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(t1Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 20000, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 1000, total_tokens: 21000 },
     last_token_usage: { input_tokens: 20000, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 1000, total_tokens: 21000 }
    },
    rate_limits: null
   }
  }),
  JSON.stringify({ type: 'turn_context', timestamp: new Date((t1Sec + 60) * 1000).toISOString(), payload: { model: 'gpt-6-astra' } }),
  JSON.stringify({ type: 'event_msg', timestamp: new Date((t1Sec + 61) * 1000).toISOString(), payload: { type: 'thread_settings_applied', thread_settings: { model: 'should-not-override' } } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(t2Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 30000, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 3000, total_tokens: 33000 },
     last_token_usage: { input_tokens: 10000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2000, total_tokens: 12000 }
    },
    rate_limits: {
     limit_id: 'codex',
     primary: { used_percent: 20, window_minutes: 300, resets_at: reset5h },
     plan_type: 'pro'
    }
   }
  })
 ].join('\n') + '\n');
 const fB1 = path.join(sessDir, 'rollout-b1.jsonl');
 fs.writeFileSync(fB1, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(t1Sec * 1000).toISOString(), payload: { creator_account_id: uuidB } }),
  JSON.stringify({ type: 'turn_context', timestamp: new Date(t1Sec * 1000).toISOString(), payload: { model: 'gpt-6.2-sol' } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(t1Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 20000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 6000, total_tokens: 26000 },
     last_token_usage: { input_tokens: 20000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 6000, total_tokens: 26000 }
    },
    rate_limits: {
     limit_id: 'codex',
     primary: { used_percent: 35, window_minutes: 300, resets_at: reset5h },
     plan_type: 'plus'
    }
   }
  })
 ].join('\n') + '\n');
 const fOld = path.join(oldSessDir, 'rollout-old-90d.jsonl');
 fs.writeFileSync(fOld, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(tOldSec * 1000).toISOString(), payload: { creator_account_id: uuidA } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(tOldSec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 5000 },
     last_token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 5000 }
    },
    rate_limits: {
     limit_id: 'codex',
     primary: { used_percent: 50, window_minutes: 300, resets_at: tOldSec + 3600 },
     plan_type: 'pro'
    }
   }
  })
 ].join('\n') + '\n');
 fs.utimesSync(fOld, tOldSec, tOldSec);
 const oldDate = agy.localDateKey(tOldSec * 1000, 'Asia/Shanghai');
 const historyDaily = [
  {
   date: '2026-12-14',
   tokens: 59000,
   cost: 12.0,
   perClient: { codex: { tokens: 59000, cost: 12.0 } },
   perModel: {
    'gpt-6.2-sol': { tokens: 47000, cost: 6.6 },
    'gpt-6-astra': { tokens: 12000, cost: 5.4 }
   }
  },
  {
   date: oldDate,
   tokens: 5000,
   cost: 1.25,
   perClient: { codex: { tokens: 5000, cost: 1.25 } }
  }
 ];
 const env = makeIsolatedEnv(home);
 const res1 = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs, timeZone: 'Asia/Shanghai', historyDaily });
 const serialized1 = JSON.stringify({ accounts: res1.accounts, days: [...res1.dailyByDate.entries()] });
 assert.equal(serialized1.includes(emailA), false);
 assert.equal(serialized1.includes(emailB), false);
 assert.equal(serialized1.includes(uuidA), false);
 assert.equal(serialized1.includes(uuidB), false);
 assert.equal(res1.accounts[keyA].provider, 'codex');
 assert.equal(res1.accounts[keyA].hint, 'co***ha@example.com');
 assert.equal(res1.accounts[keyA].plan, 'Pro');
 assert.equal(res1.accounts[keyA].firstSeen, new Date(tOldSec * 1000).toISOString());
 assert.equal(res1.accounts[keyA].lastSeen, new Date(t2Sec * 1000).toISOString());
 assert.equal(res1.accounts[keyB].plan, 'Plus');
 assert.equal(res1.accounts[keyB].hint, '');
 const dec14 = res1.dailyByDate.get('2026-12-14');
 assert.ok(dec14);
 assert.equal(dec14[keyA].tokens, 33000);
 assert.equal(dec14[keyA].messages, 2);
 assert.equal(dec14[keyA].cacheReadTokens, 10000);
 assert.equal(dec14[keyA].outputTokens, 3000);
 assert.equal(dec14[keyA].unclassifiedTokens, 0);
 assert.equal(dec14[keyA].perModel['gpt-6.2-sol'].tokens, 21000);
 assert.equal(dec14[keyA].perModel['gpt-6-astra'].tokens, 12000);
 assert.equal(Object.hasOwn(dec14[keyA].perModel, 'should-not-override'), false);
 assert.equal(Math.round(dec14[keyA].cost * 1e6) / 1e6, 7.0);
 assert.equal(Math.round(dec14[keyB].cost * 1e6) / 1e6, 5.0);
 assert.equal(Math.round((dec14[keyA].cost + dec14[keyB].cost) * 1e6) / 1e6, 12.0);
 const oldRow = res1.dailyByDate.get(oldDate);
 assert.equal(oldRow[keyA].tokens, 5000);
 assert.equal(oldRow[keyA].cost, 1.25);
 assert.equal(oldRow[keyA].perModel['codex-unknown'].tokens, 5000);
 const origOpenSync = fs.openSync;
 let openCalls = 0;
 fs.openSync = (...args) => { openCalls += 1; return origOpenSync.apply(fs, args); };
 let qwRes;
 try {
  qwRes = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs, timeZone: 'Asia/Shanghai', historyDaily });
 } finally {
  fs.openSync = origOpenSync;
 }
 assert.equal(openCalls, 0, 'scanCodexQuotaWindows must reuse mem.codexCache with 0 file opens');
 assert.equal(qwRes.windows.every((w) => w.resetSec >= nowSec - 60 * 86400), true, '90d-old window must be pruned from quotaWindows');
 const diskCache1 = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
 assert.equal(diskCache1.version, qw.CODEX_CACHE_VERSION);
 assert.equal(qw.CODEX_CACHE_VERSION, 4);
 assert.equal(diskCache1.knownAccounts[keyA].hint, 'co***ha@example.com');
 assert.equal(diskCache1.knownAccounts[keyA].plan, 'Pro');
 assert.ok(diskCache1.knownAccounts[keyA].planSec > 0);
 assert.equal(diskCache1.knownAccounts[keyB].plan, 'Plus');
 assert.ok(diskCache1.knownAccounts[keyB].planSec > 0);
 writeAuth(uuidB, emailB, 'team');
 const resSwitched = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 10_000, timeZone: 'Asia/Shanghai', historyDaily });
 assert.equal(resSwitched.accounts[keyA].hint, 'co***ha@example.com', 'switching to B must preserve A masked hint');
 assert.equal(resSwitched.accounts[keyA].plan, 'Pro', 'switching to B must preserve A plan');
 assert.equal(resSwitched.accounts[keyB].hint, 'co***ta@example.org');
 assert.equal(resSwitched.accounts[keyB].plan, 'Team');
 qw.resetMemoryCaches(stateDir);
 fs.appendFileSync(fA1, JSON.stringify({
  type: 'event_msg',
  timestamp: new Date((t2Sec + 120) * 1000).toISOString(),
  payload: {
   type: 'token_count',
   info: {
    total_token_usage: { input_tokens: 35000, cached_input_tokens: 12000, cache_write_input_tokens: 0, output_tokens: 4000, total_tokens: 39000 },
    last_token_usage: { input_tokens: 5000, cached_input_tokens: 2000, cache_write_input_tokens: 0, output_tokens: 1000, total_tokens: 6000 }
   },
   rate_limits: null
  }
 }) + '\n');
 const bumped = (Date.now() + 5000) / 1000;
 fs.utimesSync(fA1, bumped, bumped);
 const resIncr = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 120_000, timeZone: 'Asia/Shanghai', historyDaily });
 assert.equal(resIncr.accounts[keyA].hint, 'co***ha@example.com');
 assert.equal(resIncr.accounts[keyB].hint, 'co***ta@example.org');
 assert.equal(resIncr.dailyByDate.get('2026-12-14')[keyA].tokens, 39000, '33000 + 6000 incremental only, no double-counting');
 assert.equal(resIncr.dailyByDate.get('2026-12-14')[keyA].messages, 3);
 assert.equal(resIncr.dailyByDate.get('2026-12-14')[keyA].perModel['gpt-6-astra'].tokens, 18000);
 const emptyPlansDir = path.join(home, 'no-state');
 assert.deepEqual(qw.getKnownAgyPlans(emptyPlansDir), {});
 assert.equal(fs.existsSync(emptyPlansDir), false);
 const agyKey = qw.agyAccountKey('ultra.plan@gmail.com');
 fs.writeFileSync(path.join(stateDir, 'quota-windows-state.json'), JSON.stringify({
  version: 1,
  accounts: { [agyKey]: { provider: 'antigravity', hint: 'ul***an@gmail.com', plan: 'Google AI Ultra', lastSeenSec: nowSec } },
  windows: [],
  log429Cache: {}
 }));
 assert.deepEqual(qw.getKnownAgyPlans(stateDir), {
  [agyKey]: { plan: 'Google AI Ultra', planUpdatedAt: new Date(nowSec * 1000).toISOString() }
 });
});

test('Bug 1: Codex auth.json fresher plan (Pro -> Free) syncs with planUpdatedAt even with 0 new sessions or 0 total sessions', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-bug1-plan-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '11');
 fs.mkdirSync(sessDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const uuidA = '11111111-aaaa-4111-8111-aaaaaaaaaaaa';
 const uuidB = '22222222-bbbb-4222-8222-bbbbbbbbbbbb';
 const keyA = qw.codexAccountKey(uuidA);
 const keyB = qw.codexAccountKey(uuidB);
 const authPath = path.join(codexHome, 'auth.json');
 const nov25Sec = Math.floor(Date.UTC(2026, 10, 25, 3, 25, 56) / 1000);
 const nov30ResetSec = Math.floor(Date.UTC(2026, 10, 30, 3, 25, 56) / 1000);
 const dec09Sec = Math.floor(Date.UTC(2026, 11, 9, 1, 20, 27) / 1000);
 const dec14Sec = Math.floor(Date.UTC(2026, 11, 14, 12, 0, 0) / 1000);
 const dec09Iso = new Date(dec09Sec * 1000).toISOString();
 const writeAuthAt = (uuid, email, planType, tsSec) => {
  fs.writeFileSync(authPath, JSON.stringify({
   auth_mode: 'chatgpt',
   tokens: {
    account_id: uuid,
    id_token: makeJwt({
     email,
     iat: tsSec,
     'https://api.openai.com/auth': { chatgpt_account_id: uuid, chatgpt_plan_type: planType }
    })
   }
  }));
  fs.utimesSync(authPath, tsSec, tsSec);
 };
 writeAuthAt(uuidA, 'owner.alpha@example.com', 'pro', nov25Sec);
 const f1 = path.join(sessDir, 'rollout-nov25.jsonl');
 fs.writeFileSync(f1, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(nov25Sec * 1000).toISOString(), payload: { creator_account_id: uuidA } }),
  JSON.stringify({ type: 'turn_context', timestamp: new Date(nov25Sec * 1000).toISOString(), payload: { model: 'gpt-6-astra' } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: new Date(nov25Sec * 1000).toISOString(),
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 10000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 11000 },
     last_token_usage: { input_tokens: 10000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 11000 }
    },
    rate_limits: {
     limit_id: 'codex',
     primary: { used_percent: 40, window_minutes: 10080, resets_at: nov30ResetSec },
     plan_type: 'pro'
    }
   }
  })
 ].join('\n') + '\n');
 fs.utimesSync(f1, nov25Sec, nov25Sec);
 const env = makeIsolatedEnv(home);
 const dailyBefore = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: dec14Sec * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(dailyBefore.accounts[keyA].plan, 'Pro');
 assert.equal(dailyBefore.accounts[keyA].planUpdatedAt, new Date(nov25Sec * 1000).toISOString());
 const ackedDayHashes = new Map();
 let ackedAccountsKey = '';
 agy.enrichIngestPayload({ deviceId: 'alpha-dev', history: { daily: [] } }, {
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  extraAccounts: dailyBefore.accounts,
  extraDailyByDate: dailyBefore.dailyByDate,
  collectDayHashes: ackedDayHashes,
  onAccountsKey: (k) => { ackedAccountsKey = k; }
 });
 const ackedWinHashes = new Map();
 const qwBefore = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  codexHome,
  stateDir,
  env,
  nowMs: dec14Sec * 1000,
  timeZone: 'Asia/Shanghai',
  skipLiveProbes: true,
  collectWindowHashes: ackedWinHashes
 });
 assert.equal(qwBefore.accounts[keyA].plan, 'Pro');
 writeAuthAt(uuidA, 'owner.alpha@example.com', 'free', dec09Sec);
 const authRead = qw.readCodexAuth(codexHome, dec14Sec);
 assert.equal(authRead.plan, 'Free');
 assert.equal(authRead.planSec, dec09Sec);
 const dailyAfter = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: dec14Sec * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(dailyAfter.accounts[keyA].plan, 'Free');
 assert.equal(dailyAfter.accounts[keyA].planUpdatedAt, dec09Iso);
 assert.equal(dailyAfter.accounts[keyA].lastSeen, new Date(nov25Sec * 1000).toISOString(), 'lastSeen must stay Nov 25');
 const scanAfter = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: dec14Sec * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(scanAfter.accounts[keyA].plan, 'Free');
 assert.equal(scanAfter.accounts[keyA].planUpdatedAt, dec09Iso);
 assert.equal(scanAfter.windows[0].plan, 'Pro', 'historical Nov 25 window keeps its original plan');
 const deltaAgy = agy.enrichIngestPayload({ deviceId: 'alpha-dev', history: { daily: [] } }, {
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  extraAccounts: dailyAfter.accounts,
  extraDailyByDate: dailyAfter.dailyByDate,
  ackedDayHashes,
  ackedAccountsKey
 });
 assert.ok(deltaAgy.agyAccounts, 'Pro -> Free plan transition must trigger delta agyAccounts upload');
 assert.equal(deltaAgy.agyAccounts.daily.length, 0);
 assert.equal(deltaAgy.agyAccounts.accounts[keyA].plan, 'Free');
 assert.equal(deltaAgy.agyAccounts.accounts[keyA].planUpdatedAt, dec09Iso);
 const qwAfter = await qw.collectQuotaWindowsPayload({
  homeDir: home,
  codexHome,
  stateDir,
  env,
  nowMs: dec14Sec * 1000,
  timeZone: 'Asia/Shanghai',
  skipLiveProbes: true,
  ackedWindowHashes: ackedWinHashes
 });
 assert.ok(qwAfter);
 assert.equal(qwAfter.accounts[keyA].plan, 'Free');
 assert.equal(qwAfter.accounts[keyA].planUpdatedAt, dec09Iso);
 const nov20Sec = Math.floor(Date.UTC(2026, 10, 20, 0, 0, 0) / 1000);
 writeAuthAt(uuidA, 'owner.alpha@example.com', 'pro', nov20Sec);
 const dailyStale = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: dec14Sec * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(dailyStale.accounts[keyA].plan, 'Free');
 assert.equal(dailyStale.accounts[keyA].planUpdatedAt, dec09Iso);
 const dec12Sec = Math.floor(Date.UTC(2026, 11, 12, 8, 0, 0) / 1000);
 writeAuthAt(uuidB, 'zero.sessions@example.com', 'free', dec12Sec);
 const dailySwitch = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: dec14Sec * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(dailySwitch.accounts[keyA].plan, 'Free', 'knownAccounts must preserve A Dec 9 Free after switching to B');
 assert.equal(dailySwitch.accounts[keyA].planUpdatedAt, dec09Iso);
 assert.deepEqual(dailySwitch.accounts[keyB], {
  hint: 'ze***ns@example.com',
  provider: 'codex',
  plan: 'Free',
  planUpdatedAt: new Date(dec12Sec * 1000).toISOString(),
  firstSeen: '',
  lastSeen: ''
 });
 const emptyHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-bug1-empty-')));
 const emptyCodex = path.join(emptyHome, '.codex');
 const emptyState = path.join(emptyHome, 'state');
 fs.mkdirSync(emptyCodex, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(emptyState);
  fs.rmSync(emptyHome, { recursive: true, force: true });
 });
 const emptyAuth = path.join(emptyCodex, 'auth.json');
 fs.writeFileSync(emptyAuth, JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
   account_id: uuidA,
   id_token: makeJwt({
    email: 'owner.alpha@example.com',
    iat: dec09Sec,
    'https://api.openai.com/auth': { chatgpt_account_id: uuidA, chatgpt_plan_type: 'free' }
   })
  }
 }));
 fs.utimesSync(emptyAuth, dec09Sec, dec09Sec);
 const zeroSessDaily = qw.collectCodexAccountDaily({
  homeDir: emptyHome,
  codexHome: emptyCodex,
  stateDir: emptyState,
  env: makeIsolatedEnv(emptyHome),
  nowMs: dec14Sec * 1000,
  timeZone: 'Asia/Shanghai'
 });
 assert.equal(zeroSessDaily.dailyByDate.size, 0);
 assert.deepEqual(zeroSessDaily.accounts[keyA], {
  hint: 'ow***ha@example.com',
  provider: 'codex',
  plan: 'Free',
  planUpdatedAt: dec09Iso,
  firstSeen: '',
  lastSeen: ''
 });
});

test('Bug 2: cross-account resumed Codex thread reattributes Nov 28-30 (7d owner) and Dec 1 (plan+switch timeline) to B without touching A', (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-bug2-resume-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '11');
 fs.mkdirSync(sessDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const uuidA = '11111111-2222-4111-8111-111111111111';
 const uuidB = '33333333-4444-4222-8222-222222222222';
 const uuidC = 'cccccccc-3333-4333-8333-333333333333';
 const keyA = qw.codexAccountKey(uuidA);
 const keyB = qw.codexAccountKey(uuidB);
 const keyC = qw.codexAccountKey(uuidC);
 const ts = (iso) => Math.floor(Date.parse(iso) / 1000);
 const nowSec = ts('2026-12-10T12:00:00Z');
 const resetA = ts('2026-11-27T08:00:00Z');
 const resetB1 = ts('2026-11-30T11:56:00Z');
 const resetB2 = ts('2026-12-07T12:47:00Z');
 const mkTurn = (iso, tot, last, r5h, r7d, planType) => JSON.stringify({
  type: 'event_msg',
  timestamp: iso,
  payload: {
   type: 'token_count',
   info: {
    total_token_usage: { input_tokens: tot, cached_input_tokens: 0, output_tokens: 0, total_tokens: tot },
    last_token_usage: { input_tokens: last, cached_input_tokens: 0, output_tokens: 0, total_tokens: last }
   },
   rate_limits: {
    limit_id: 'codex',
    primary: r5h ? { used_percent: 25, window_minutes: 300, resets_at: r5h } : null,
    secondary: r7d ? { used_percent: 55, window_minutes: 10080, resets_at: r7d } : null,
    plan_type: planType
   }
  }
 });
 fs.writeFileSync(path.join(sessDir, 'rollout-a-normal.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-11-25T02:00:00Z', payload: { creator_account_id: uuidA } }),
  JSON.stringify({ type: 'turn_context', timestamp: '2026-11-25T02:00:01Z', payload: { model: 'gpt-6-astra' } }),
  mkTurn('2026-11-25T02:10:00Z', 4000, 4000, ts('2026-11-25T07:00:00Z'), resetA, 'pro')
 ].join('\n') + '\n');
 fs.writeFileSync(path.join(sessDir, 'rollout-b-new.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-11-26T04:00:00Z', payload: { creator_account_id: uuidB } }),
  JSON.stringify({ type: 'turn_context', timestamp: '2026-11-26T04:00:01Z', payload: { model: 'gpt-6-astra' } }),
  mkTurn('2026-11-26T04:05:00Z', 8000, 8000, ts('2026-11-26T09:00:00Z'), resetB1, 'plus')
 ].join('\n') + '\n');
 fs.writeFileSync(path.join(sessDir, 'rollout-a-resumed-by-b.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-11-24T03:00:00Z', payload: { creator_account_id: uuidA } }),
  JSON.stringify({ type: 'turn_context', timestamp: '2026-11-24T03:00:01Z', payload: { model: 'gpt-6-astra' } }),
  mkTurn('2026-11-24T03:10:00Z', 10000, 10000, ts('2026-11-24T08:00:00Z'), resetA, 'pro'),
  mkTurn('2026-11-25T04:10:00Z', 15000, 5000, ts('2026-11-25T09:00:00Z'), resetA, 'pro'),
  mkTurn('2026-11-28T05:00:00Z', 27000, 12000, ts('2026-11-28T10:00:00Z'), resetB1 + 30, 'plus'),
  mkTurn('2026-11-30T03:00:00Z', 33000, 6000, ts('2026-11-30T08:00:00Z'), resetB1, 'plus'),
  mkTurn('2026-12-01T06:00:00Z', 42000, 9000, ts('2026-12-01T11:00:00Z'), resetB2, 'plus')
 ].join('\n') + '\n');
 const resetC1 = ts('2026-11-29T06:00:00Z');
 const resetC2 = ts('2026-12-06T06:00:00Z');
 fs.writeFileSync(path.join(sessDir, 'rollout-c-upgrade.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-11-24T01:00:00Z', payload: { creator_account_id: uuidC } }),
  mkTurn('2026-11-24T01:05:00Z', 2000, 2000, ts('2026-11-24T06:00:00Z'), resetC1, 'plus'),
  mkTurn('2026-12-02T02:00:00Z', 5000, 3000, ts('2026-12-02T07:00:00Z'), resetC2, 'pro')
 ].join('\n') + '\n');
 fs.writeFileSync(path.join(sessDir, 'rollout-c-new-pro.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-12-01T10:00:00Z', payload: { creator_account_id: uuidC } }),
  mkTurn('2026-12-01T10:05:00Z', 1000, 1000, ts('2026-12-01T15:00:00Z'), resetC2, 'pro')
 ].join('\n') + '\n');
 const env = makeIsolatedEnv(home);
 const daily = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: nowSec * 1000, timeZone: 'Asia/Shanghai' });
 const scanned = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: nowSec * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(daily.accounts[keyA].plan, 'Pro');
 assert.equal(daily.accounts[keyA].lastSeen, '2026-11-25T04:10:00.000Z');
 assert.equal(daily.dailyByDate.get('2026-11-24')[keyA].tokens, 10000);
 assert.equal(daily.dailyByDate.get('2026-11-25')[keyA].tokens, 9000);
 assert.equal(Object.hasOwn(daily.dailyByDate.get('2026-11-28'), keyA), false);
 assert.equal(Object.hasOwn(daily.dailyByDate.get('2026-11-30'), keyA), false);
 assert.equal(Object.hasOwn(daily.dailyByDate.get('2026-12-01'), keyA), false);
 assert.equal(daily.accounts[keyB].plan, 'Plus');
 assert.equal(daily.accounts[keyB].lastSeen, '2026-12-01T06:00:00.000Z');
 assert.equal(daily.dailyByDate.get('2026-11-26')[keyB].tokens, 8000);
 assert.equal(daily.dailyByDate.get('2026-11-28')[keyB].tokens, 12000);
 assert.equal(daily.dailyByDate.get('2026-11-30')[keyB].tokens, 6000);
 assert.equal(daily.dailyByDate.get('2026-12-01')[keyB].tokens, 9000);
 assert.equal(daily.dailyByDate.get('2026-12-02')[keyC].tokens, 3000);
 assert.equal(daily.accounts[keyC].plan, 'Pro');
 assert.equal(scanned.accounts[keyA].plan, 'Pro');
 assert.equal(scanned.accounts[keyB].plan, 'Plus');
 const a7d = scanned.windows.filter((w) => w.accountKey === keyA && w.kind === '7d');
 const a5h = scanned.windows.filter((w) => w.accountKey === keyA && w.kind === '5h');
 assert.equal(a7d.length, 1);
 assert.equal(a7d[0].resetSec, resetA);
 assert.equal(a7d[0].tokens, 19000);
 assert.equal(a5h.every((w) => w.observedAtSec <= ts('2026-11-25T12:00:00Z')), true);
 const b7d = scanned.windows.filter((w) => w.accountKey === keyB && w.kind === '7d').sort((x, y) => x.resetSec - y.resetSec);
 const b5h = scanned.windows.filter((w) => w.accountKey === keyB && w.kind === '5h');
 assert.equal(b7d.length, 2);
 assert.equal(Math.abs(b7d[0].resetSec - resetB1) <= 900, true);
 assert.equal(b7d[0].tokens, 26000);
 assert.equal(b7d[1].resetSec, resetB2);
 assert.equal(b7d[1].tokens, 9000);
 assert.equal(b5h.length, 4);
 const diskCache = JSON.parse(fs.readFileSync(path.join(stateDir, 'quota-codex-cache.json'), 'utf8'));
 assert.equal(diskCache.knownAccounts[keyA].plan, 'Pro');
 assert.equal(diskCache.knownAccounts[keyB].plan, 'Plus');
 const uuidD = 'dddddddd-4444-4444-8444-444444444444';
 const uuidE = 'eeeeeeee-5555-4555-8555-555555555555';
 const keyD = qw.codexAccountKey(uuidD);
 const keyE = qw.codexAccountKey(uuidE);
 const resetD = ts('2026-12-07T01:00:00Z');
 const resetE = ts('2026-12-11T18:00:00Z');
 fs.writeFileSync(path.join(sessDir, 'rollout-e-sameplan.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-12-05T06:00:00Z', payload: { creator_account_id: uuidE } }),
  mkTurn('2026-12-05T06:05:00Z', 3000, 3000, ts('2026-12-05T11:00:00Z'), resetE, 'plus')
 ].join('\n') + '\n');
 fs.writeFileSync(path.join(sessDir, 'rollout-d-sameplan.jsonl'), [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-12-03T06:00:00Z', payload: { creator_account_id: uuidD } }),
  mkTurn('2026-12-03T06:05:00Z', 2000, 2000, ts('2026-12-03T11:00:00Z'), resetD, 'plus'),
  mkTurn('2026-12-06T07:00:00Z', 7000, 5000, ts('2026-12-06T12:00:00Z'), resetE, 'plus')
 ].join('\n') + '\n');
 const dailySame = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: (nowSec + 60) * 1000, timeZone: 'Asia/Shanghai' });
 const winSame = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: (nowSec + 60) * 1000, timeZone: 'Asia/Shanghai' });
 assert.equal(dailySame.dailyByDate.get('2026-12-06')[keyE].tokens, 5000);
 assert.equal(Object.hasOwn(dailySame.dailyByDate.get('2026-12-06'), keyD), false);
 assert.equal(winSame.windows.filter((w) => w.accountKey === keyE && w.kind === '5h').length, 2);
 assert.equal(winSame.windows.find((w) => w.accountKey === keyE && w.kind === '7d').tokens, 8000);
});

test('Bug 3: AGY OAuth/RPC accountPlan persists with planUpdatedAt and flows to agyAccounts even when all windows have resetTime: null (0 windows)', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-bug3-agy-plan-')));
 const stateDir = path.join(home, 'state');
 const oauthDir = path.join(home, '.gemini', 'antigravity-cli');
 fs.mkdirSync(oauthDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });
 const oauthEmail = 'pro.zero.windows@gmail.com';
 const rpcEmail = 'free.empty.pools@gmail.com';
 const oauthKey = qw.agyAccountKey(oauthEmail);
 const rpcKey = qw.agyAccountKey(rpcEmail);
 fs.writeFileSync(path.join(oauthDir, 'antigravity-oauth-token'), JSON.stringify({
  token: { access_token: 'tok-a', refresh_token: 'tok-r', expiry: '2026-12-20T00:00:00Z' },
  id_token_email: oauthEmail
 }));
 const env = makeIsolatedEnv(home);
 const t1Sec = Math.floor(Date.UTC(2026, 11, 14, 10, 0, 0) / 1000);
 const t1Iso = new Date(t1Sec * 1000).toISOString();
 let currentOauthPlan = 'Pro';
 const mockOauthMod = {
  _officialOAuthClient: () => ({ clientId: 'cid', clientSecret: 'csec' }),
  async fetchRemoteSnapshot(account) {
   return {
    accountEmail: account.accountEmail,
    accountPlan: currentOauthPlan,
    windows: [
     { kind: 'session', name: 'Gemini 5-hour', remainingFraction: 1.0, resetTime: null },
     { kind: 'weekly', name: 'Claude/GPT weekly', remainingFraction: 1.0, resetTime: null }
    ]
   };
  }
 };
 const mockProbeMod = {
  async probe() {
   return {
    accountEmail: rpcEmail,
    accountPlan: 'Free',
    windows: [],
    pools: []
   };
  }
 };
 const res1 = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  nowMs: t1Sec * 1000,
  oauthMod: mockOauthMod,
  probeMod: mockProbeMod
 });
 assert.equal(res1.windows.length, 0, 'null resetTime yields 0 extractable windows');
 assert.equal(res1.accounts[oauthKey].plan, 'Pro');
 assert.equal(res1.accounts[oauthKey].planUpdatedAt, t1Iso);
 assert.equal(res1.accounts[rpcKey].plan, 'Free');
 assert.equal(res1.accounts[rpcKey].planUpdatedAt, t1Iso);
 const stateFile = path.join(stateDir, 'quota-windows-state.json');
 const persisted1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
 assert.equal(persisted1.accounts[oauthKey].plan, 'Pro');
 assert.equal(persisted1.accounts[oauthKey].planSec, t1Sec);
 assert.equal(persisted1.accounts[rpcKey].plan, 'Free');
 assert.equal(persisted1.accounts[rpcKey].planSec, t1Sec);
 const knownPlans1 = qw.getKnownAgyPlans(stateDir);
 assert.deepEqual(knownPlans1, {
  [oauthKey]: { plan: 'Pro', planUpdatedAt: t1Iso },
  [rpcKey]: { plan: 'Free', planUpdatedAt: t1Iso }
 });
 const ackedDays = new Map();
 let ackedAcctKey = '';
 const enriched1 = agy.enrichIngestPayload({ deviceId: 'dev-bug3', history: { daily: [] } }, {
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  agyPlans: knownPlans1,
  collectDayHashes: ackedDays,
  onAccountsKey: (k) => { ackedAcctKey = k; }
 });
 assert.ok(enriched1.agyAccounts);
 assert.equal(enriched1.agyAccounts.accounts[oauthKey].plan, 'Pro');
 assert.equal(enriched1.agyAccounts.accounts[oauthKey].planUpdatedAt, t1Iso);
 assert.equal(enriched1.agyAccounts.accounts[rpcKey].plan, 'Free');
 assert.equal(enriched1.agyAccounts.accounts[rpcKey].planUpdatedAt, t1Iso);
 const pinnedSec = t1Sec - 120;
 fs.utimesSync(stateFile, pinnedSec, pinnedSec);
 const mtimeBefore = fs.statSync(stateFile).mtimeMs;
 await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  nowMs: (t1Sec + 300) * 1000,
  oauthMod: mockOauthMod,
  probeMod: mockProbeMod
 });
 assert.equal(fs.statSync(stateFile).mtimeMs, mtimeBefore, 'steady unchanged AGY plan must not rewrite state file');
 const idleEnriched = agy.enrichIngestPayload({ deviceId: 'dev-bug3', history: { daily: [] } }, {
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  agyPlans: qw.getKnownAgyPlans(stateDir),
  ackedDayHashes: ackedDays,
  ackedAccountsKey: ackedAcctKey
 });
 assert.equal(Object.hasOwn(idleEnriched, 'agyAccounts'), false, 'unchanged planUpdatedAt preserves idle delta');
 const t2Sec = t1Sec + 7200;
 const t2Iso = new Date(t2Sec * 1000).toISOString();
 currentOauthPlan = 'Free';
 await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  nowMs: t2Sec * 1000,
  oauthMod: mockOauthMod,
  probeMod: mockProbeMod
 });
 const knownPlans2 = qw.getKnownAgyPlans(stateDir);
 assert.deepEqual(knownPlans2[oauthKey], { plan: 'Free', planUpdatedAt: t2Iso });
 const deltaEnriched = agy.enrichIngestPayload({ deviceId: 'dev-bug3', history: { daily: [] } }, {
  homeDir: home,
  stateDir,
  env,
  platform: 'linux',
  agyPlans: knownPlans2,
  ackedDayHashes: ackedDays,
  ackedAccountsKey: ackedAcctKey
 });
 assert.ok(deltaEnriched.agyAccounts);
 assert.equal(deltaEnriched.agyAccounts.accounts[oauthKey].plan, 'Free');
 assert.equal(deltaEnriched.agyAccounts.accounts[oauthKey].planUpdatedAt, t2Iso);
});

test('AGY Ultra 5x/20x tierId detection, anti-downgrade, and Codex Pro Max formatting', async () => {
 assert.equal(qw.formatCodexPlan('prolite'), 'Pro Lite');
 assert.equal(qw.formatCodexPlan('pro'), 'Pro');
 assert.equal(qw.formatCodexPlan('promax'), 'Pro Max');
 assert.equal(qw.formatCodexPlan('pro_max'), 'Pro Max');
 assert.equal(qw.formatCodexPlan('go'), 'Go');
 assert.equal(qw.refineAgyPlanFromTier('g1-ultra-lite-tier', 'Google AI Ultra'), 'Google AI Ultra 5x');
 assert.equal(qw.refineAgyPlanFromTier('g1-ultra-tier', 'Google AI Ultra'), 'Google AI Ultra 20x');
 assert.equal(qw.refineAgyPlanFromTier('g1-pro-tier', ''), 'Google AI Pro');
 assert.equal(qw.refineAgyPlanFromTier('g1-plus-tier', ''), 'Google AI Plus');
 assert.equal(qw.refineAgyPlanFromTier('', 'Google AI Ultra', { planDisplayName: 'Google AI Ultra (5x)' }), 'Google AI Ultra 5x');
 assert.equal(qw.refineAgyPlanFromTier('', 'Google AI Ultra'), 'Google AI Ultra');
 const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-ultra-'));
 try {
  const home = path.join(tmp, 'h');
  const stateDir = path.join(tmp, 's');
  const env = { HOME: home, USERPROFILE: home };
  const oEmail = 'ultra-oauth@example.com';
  const rEmail = 'ultra-rpc@example.com';
  const oKey = qw.agyAccountKey(oEmail);
  const rKey = qw.agyAccountKey(rEmail);
  const oFile = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(oFile), { recursive: true });
  fs.writeFileSync(oFile, JSON.stringify({ id_token_email: oEmail, token: { access_token: 't', refresh_token: 'r' } }));
  const t0 = 1797600000;
  const resetIso = new Date((t0 + 259200) * 1000).toISOString();
  const mkWin = (rem) => [{ kind: 'weekly', name: 'Gemini Models', remainingFraction: rem, resetTime: resetIso }];
  const oauthMod = {
   _officialOAuthClient: () => ({ clientId: 'c', clientSecret: 's' }),
   fetchRemoteSnapshot: async (a, d) => {
    await d.fetch('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', { method: 'POST' });
    return { accountEmail: a.accountEmail, accountPlan: 'Google AI Ultra', windows: mkWin(0.7) };
   }
  };
  const emptyFetch = async () => ({ ok: true, clone: () => ({ json: async () => ({}) }) });
  const tierFetch = async (u) => ({
   ok: true,
   clone: () => ({ json: async () => (u.includes(':loadCodeAssist') ? { paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } : {}) })
  });
  const plainProbe = { probe: async () => ({ accountEmail: rEmail, accountPlan: 'Google AI Ultra', windows: mkWin(0.8) }) };
  const tierProbe = {
   callLs: async (a) => (a.method === 'GetUserStatus' ? { userStatus: { userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' } } } : {}),
   probe: async (o) => { if (o.callLs) await o.callLs({ method: 'GetUserStatus' }); return { accountEmail: rEmail, accountPlan: 'Google AI Ultra', windows: mkWin(0.8) }; }
  };
  await qw.collectAgyQuotaWindows({ homeDir: home, stateDir, env, platform: 'linux', nowMs: t0 * 1000, fetchFn: emptyFetch, oauthMod, probeMod: plainProbe });
  assert.equal(qw.getKnownAgyPlans(stateDir)[oKey].plan, 'Google AI Ultra');
  const r1 = await qw.collectAgyQuotaWindows({ homeDir: home, stateDir, env, platform: 'linux', nowMs: (t0 + 300) * 1000, fetchFn: tierFetch, oauthMod, probeMod: tierProbe });
  assert.equal(r1.accounts[oKey].plan, 'Google AI Ultra 20x');
  assert.equal(r1.accounts[rKey].plan, 'Google AI Ultra 5x');
  assert.equal(r1.windows.find((w) => w.accountKey === oKey).plan, 'Google AI Ultra 20x');
  assert.equal(r1.windows.find((w) => w.accountKey === rKey).plan, 'Google AI Ultra 5x');
  const r2 = await qw.collectAgyQuotaWindows({ homeDir: home, stateDir, env, platform: 'linux', nowMs: (t0 + 600) * 1000, fetchFn: emptyFetch, oauthMod, probeMod: plainProbe });
  assert.equal(r2.accounts[oKey].plan, 'Google AI Ultra 20x');
  assert.equal(r2.accounts[rKey].plan, 'Google AI Ultra 5x');
  assert.equal(r2.windows.find((w) => w.accountKey === oKey).plan, 'Google AI Ultra 20x');
 } finally {
  fs.rmSync(tmp, { recursive: true, force: true });
 }
});

test('proxy-aware fetch, POSIX UID ps filter, non-silent warnings, and CLI-only fallback', async () => {
 const http = require('node:http');
 const zlib = require('node:zlib');
 const rp = qw._resolveProxyUrl;
 assert.equal(rp('https://cloudcode-pa.googleapis.com/v1', { HTTPS_PROXY: 'http://127.0.0.1:7860' })?.href, 'http://127.0.0.1:7860/');
 assert.equal(rp('https://cloudcode-pa.googleapis.com/v1', { HTTPS_PROXY: '127.0.0.1:7860' })?.href, 'http://127.0.0.1:7860/');
 assert.equal(rp('http://127.0.0.1:9999/test', { HTTP_PROXY: 'http://127.0.0.1:7860' }), null);
 assert.equal(rp('https://localhost:443/test', { HTTPS_PROXY: 'http://127.0.0.1:7860' }), null);
 assert.equal(rp('https://[::1]:443/test', { HTTPS_PROXY: 'http://127.0.0.1:7860' }), null);
 assert.equal(rp('https://cloudcode-pa.googleapis.com/v1', { HTTPS_PROXY: 'http://127.0.0.1:7860', NO_PROXY: '.googleapis.com' }), null);
 assert.equal(rp('https://api.example:8443/v1', { HTTPS_PROXY: 'http://127.0.0.1:7860', NO_PROXY: 'api.example:8443' }), null);
 assert.equal(rp('https://api.example:443/v1', { HTTPS_PROXY: 'http://127.0.0.1:7860', NO_PROXY: 'api.example:8443' })?.href, 'http://127.0.0.1:7860/');
 assert.equal(rp('https://cloudcode-pa.googleapis.com/v1', { HTTPS_PROXY: 'socks5://127.0.0.1:7891' }), null);
 const spawned = [];
 const uidSpawn = qw._createPosixUidSpawn(1042, (cmd, args) => { spawned.push([cmd, args]); return 'ok'; });
 assert.equal(uidSpawn('ps', ['-ax', '-o', 'pid=,command=']), 'ok');
 assert.equal(uidSpawn('lsof', ['-nP', '-iTCP']), 'ok');
 assert.deepEqual(spawned, [['ps', ['-x', '-U', '1042', '-o', 'pid=,command=']], ['lsof', ['-nP', '-iTCP']]]);
 let seenAuth = '', seenUrl = '', seenBody = '', connectAuth = '', seenHello = null;
 const codecs = { gzip: zlib.gzipSync, deflate: zlib.deflateSync, br: zlib.brotliCompressSync };
 const proxySrv = http.createServer((req, res) => {
  seenAuth = req.headers['proxy-authorization'] || '';
  seenUrl = req.url || '';
  if (seenUrl.includes('/hang')) return;
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
   seenBody = Buffer.concat(chunks).toString('utf8');
   const raw = JSON.stringify({ ok: true, url: seenUrl });
   const enc = Object.keys(codecs).find((k) => seenUrl.endsWith('/' + k));
   res.writeHead(200, enc ? { 'content-type': 'application/json', 'content-encoding': enc } : { 'content-type': 'application/json' });
   res.end(enc ? codecs[enc](raw) : raw);
  });
 });
 proxySrv.on('connect', (req, sock) => {
  connectAuth = req.headers['proxy-authorization'] || '';
  if (req.url === 'reject407.invalid:443') return sock.end('HTTP/1.1 407 Proxy Auth Required\r\n\r\n');
  if (req.url === 'head.invalid:443') return sock.end('HTTP/1.1 200 Connection Established\r\n\r\nNOT_TLS_HEAD');
  sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  sock.once('data', (c) => { seenHello = c; sock.destroy(); });
 });
 await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
 const port = proxySrv.address().port;
 try {
  let baseCalls = 0;
  const expectedAuth = 'Basic ' + Buffer.from('u:p').toString('base64');
  const pUrl = `http://u:p@127.0.0.1:${port}`;
  const pFetch = qw._createProxyAwareFetch({ HTTP_PROXY: pUrl, HTTPS_PROXY: pUrl, NO_PROXY: 'bypass.example' }, async () => {
   baseCalls += 1;
   return new Response('direct', { status: 200 });
  });
  const res1 = await pFetch('http://api.example/v1', { method: 'POST', headers: { 'x-test': '1' }, body: '{"a":1}' });
  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), { ok: true, url: 'http://api.example/v1' });
  assert.equal(seenUrl, 'http://api.example/v1');
  assert.equal(seenBody, '{"a":1}');
  assert.equal(seenAuth, expectedAuth);
  assert.equal(baseCalls, 0);
  for (const enc of ['gzip', 'deflate', 'br']) {
   const zr = await pFetch(`http://api.example/${enc}`);
   assert.equal(zr.headers.get('content-encoding'), null);
   assert.deepEqual(await zr.json(), { ok: true, url: `http://api.example/${enc}` });
  }
  assert.equal(await (await pFetch('http://bypass.example/v1')).text(), 'direct');
  assert.equal(baseCalls, 1);
  const ac = new AbortController();
  ac.abort(new Error('pre-aborted'));
  await assert.rejects(() => pFetch('http://api.example/v1', { signal: ac.signal }), /pre-aborted/);
  await assert.rejects(() => pFetch('http://api.example/hang', { signal: AbortSignal.timeout(40) }), /abort|timeout/i);
  await assert.rejects(() => pFetch('https://reject407.invalid/v1'), /Proxy CONNECT failed: HTTP 407/);
  await assert.rejects(() => pFetch('https://head.invalid/v1'), /packet length too long|wrong version|SSL|TLS/i);
  await assert.rejects(() => pFetch('https://tunnel.invalid/v1'), /socket|ECONNRESET|disconnected|closed/i);
  assert.equal(connectAuth, expectedAuth);
  assert.ok(Buffer.isBuffer(seenHello) && seenHello[0] === 0x16 && seenHello.includes(Buffer.from('tunnel.invalid')));
 } finally { proxySrv.close(); }
 const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-warn-'));
 try {
  const home = path.join(tmp, 'h');
  const secretEmail = 'private.user@example.com';
  const acctKey = qw.agyAccountKey(secretEmail);
  const oFile = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(oFile), { recursive: true });
  fs.writeFileSync(oFile, JSON.stringify({ id_token_email: secretEmail, token: { access_token: 't', refresh_token: 'r' } }));
  const t0 = 1797600000;
  const resetIso = new Date((t0 + 259200) * 1000).toISOString();
  const warnings = [];
  const res = await qw.collectAgyQuotaWindows({
   homeDir: home, stateDir: path.join(tmp, 's'), platform: 'linux', nowMs: t0 * 1000,
   env: { HOME: home, USERPROFILE: home, TOKEN_MONITOR_QUOTA_CLI_FALLBACK: '1' },
   warn: (m) => warnings.push(m),
   oauthMod: { _officialOAuthClient: () => ({ clientId: 'c', clientSecret: 's' }), fetchRemoteSnapshot: async () => { throw new Error('The operation was aborted due to timeout'); } },
   probeMod: { probe: async () => { throw Object.assign(new Error('not running'), { status: 'notConfigured' }); } },
   cliQuotaMod: { readAntigravityCliQuota: async () => ({ accountPlan: 'Google AI Ultra', windows: [{ kind: 'weekly', name: 'Gemini Models', remainingFraction: 0.4, resetTime: resetIso }] }) }
  });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(acctKey) && warnings[0].includes('HTTPS_PROXY') && !warnings[0].includes(secretEmail));
  assert.equal(res.windows.length, 1);
  assert.equal(res.windows[0].source, 'cli');
  assert.equal(res.windows[0].accountKey, acctKey);
  const rpcWarnings = [];
  await qw.collectAgyQuotaWindows({
   homeDir: home, stateDir: path.join(tmp, 's2'), platform: 'linux', nowMs: (t0 + 120) * 1000,
   env: { HOME: home, USERPROFILE: home },
   warn: (m) => rpcWarnings.push(m),
   oauthMod: { _officialOAuthClient: () => ({ clientId: 'c', clientSecret: 's' }), fetchRemoteSnapshot: async () => ({ accountEmail: secretEmail, accountPlan: 'Pro', windows: [] }) },
   probeMod: { probe: async () => { throw Object.assign(new Error('Antigravity LS missing --csrf_token'), { status: 'unavailable' }); } }
  });
  assert.equal(rpcWarnings.length, 1);
  assert.ok(rpcWarnings[0].includes('agy rpc probe failed (local)') && rpcWarnings[0].includes('Antigravity LS missing --csrf_token') && !rpcWarnings[0].includes('HTTPS_PROXY'));
 } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('3-tier resilient proxy fallback, cross-platform auto-discovery, and route cache', async () => {
 const disc = qw._discoverAutoProxyUrls;
 const winOut = '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7891\r\n';
 assert.deepEqual(disc({ platform: 'win32', env: {}, execFileSyncFn: () => winOut }).map((u) => u.href), ['http://127.0.0.1:7897/', 'http://127.0.0.1:7890/']);
 assert.deepEqual(disc({ platform: 'win32', env: {}, execFileSyncFn: () => 'ProxyEnable REG_DWORD 0x0\nProxyServer REG_SZ 127.0.0.1:7890' }), []);
 const macOut = '<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7891\n  HTTPSProxy : 127.0.0.1\n}';
 assert.deepEqual(disc({ platform: 'darwin', env: {}, execFileSyncFn: () => macOut }).map((u) => u.href), ['http://127.0.0.1:7891/', 'http://127.0.0.1:7890/']);
 assert.deepEqual(disc({ platform: 'darwin', env: { TOKEN_MONITOR_AUTO_PROXY: '0' }, execFileSyncFn: () => macOut }), []);
 const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qw-auto-'));
 try {
  fs.mkdirSync(path.join(tmp, '.config', 'environment.d'), { recursive: true });
  fs.mkdirSync(path.join(tmp, '.config', 'mihomo'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.config', 'environment.d', '99-proxy.conf'), 'HTTPS_PROXY=http://127.0.0.1:7860\n');
  fs.writeFileSync(path.join(tmp, '.bashrc'), '# export HTTPS_PROXY=http://127.0.0.1:9999\nexport FOO_HTTPS_PROXY=http://127.0.0.1:1111\nexport HTTPS_PROXY=$DYNAMIC\nexport HTTPS_PROXY=socks5://127.0.0.1:7891\nMIXED_PORT=7899 # inline\nproxy_on() { export HTTPS_PROXY="http://127.0.0.1:$MIXED_PORT"; }\nsource ~/.my_proxy\n');
  fs.writeFileSync(path.join(tmp, '.my_proxy'), 'export HTTPS_PROXY="http://127.0.0.1:${CUSTOM_PORT:-7892}"\n');
  fs.writeFileSync(path.join(tmp, '.config', 'mihomo', 'config.yaml'), 'port: 7890\nmixed-port: 7897\n');
  assert.deepEqual(disc({ platform: 'linux', homeDir: tmp, includeSystemEtc: false, env: { SHELL: '/bin/bash' } }).map((u) => u.href), ['http://127.0.0.1:7860/', 'http://127.0.0.1:7899/', 'http://127.0.0.1:7892/', 'http://127.0.0.1:7897/']);
 } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

 const cache = new Map();
 let envOk = false, directOk = true, envHits = 0, directHits = 0, discHits = 0;
 const f1 = qw._createResilientProxyFetch(
  { HTTPS_PROXY: 'http://127.0.0.1:19999', NO_PROXY: 'skip.local' },
  async () => { directHits += 1; if (!directOk) throw new Error('direct down'); return new Response('dir', { status: 200 }); },
  { routeCache: cache, attemptTimeoutMs: 60, discoverFn: () => { discHits += 1; return []; }, proxyFetchFn: async () => { envHits += 1; if (!envOk) throw new Error('ECONNREFUSED'); return new Response('env', { status: 200 }); } }
 );
 assert.equal(await (await f1('https://cloudcode-pa.googleapis.com/v1')).text(), 'dir');
 assert.equal(envHits, 1); assert.equal(directHits, 1); assert.equal(discHits, 0);
 assert.equal(await (await f1('https://cloudcode-pa.googleapis.com/v1')).text(), 'dir');
 assert.equal(envHits, 1); assert.equal(directHits, 2);
 directOk = false; envOk = true;
 assert.equal(await (await f1('https://cloudcode-pa.googleapis.com/v1')).text(), 'env');
 assert.equal(envHits, 2); assert.equal(directHits, 3);
 assert.equal(await (await f1('https://cloudcode-pa.googleapis.com/v1')).text(), 'env');
 assert.equal(envHits, 3); assert.equal(directHits, 3);
 await assert.rejects(() => f1('https://skip.local/v1'), /direct down/);
 assert.equal(envHits, 3); assert.equal(directHits, 4);

 const cache2 = new Map();
 let d2 = 0, p2 = 0, disc2 = 0;
 const f2 = qw._createResilientProxyFetch(
  {},
  async (_u, init) => { d2 += 1; return new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('timeout')), { once: true })); },
  { routeCache: cache2, attemptTimeoutMs: 40, discoverFn: () => { disc2 += 1; return [new URL('http://127.0.0.1:7860')]; }, proxyFetchFn: async (_u, _i, pu) => { p2 += 1; return new Response(pu.href, { status: 401 }); } }
 );
 const r2a = await f2('https://cloudcode-pa.googleapis.com/v1', { signal: AbortSignal.timeout(5000) });
 assert.equal(r2a.status, 401);
 assert.equal(await r2a.text(), 'http://127.0.0.1:7860/');
 assert.equal(d2, 1); assert.equal(p2, 1); assert.equal(disc2, 1);
 const r2b = await f2('https://cloudcode-pa.googleapis.com/v1', { signal: AbortSignal.timeout(5000) });
 assert.equal(r2b.status, 401);
 assert.equal(d2, 1); assert.equal(p2, 2); assert.equal(disc2, 1);
 const ac = new AbortController();
 let d3 = 0, disc3 = 0;
 const f3 = qw._createResilientProxyFetch(
  {},
  async (_u, init) => { d3 += 1; return new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true })); },
  { routeCache: new Map(), attemptTimeoutMs: 2000, discoverFn: () => { disc3 += 1; return [new URL('http://127.0.0.1:7860')]; } }
 );
 setTimeout(() => ac.abort(new Error('outer-abort')), 15);
 await assert.rejects(() => f3('https://cloudcode-pa.googleapis.com/v1', { signal: ac.signal }), /abort/i);
 assert.equal(d3, 1); assert.equal(disc3, 0);
});

test('mid-cycle quota reset: predicate, segment-aware normalizePoints, and hashWindowEntry invalidation', () => {
 assert.equal(qw.MID_CYCLE_DROP_MIN_TENTHS, 50);
 assert.equal(qw.MID_CYCLE_ZERO_DROP_MIN_PREV, 20);
 assert.equal(qw.isMidCycleQuotaDrop(561, 0), true);
 assert.equal(qw.isMidCycleQuotaDrop(808, 120), true);
 assert.equal(qw.isMidCycleQuotaDrop(35, 0), true);
 assert.equal(qw.isMidCycleQuotaDrop(20, 0), true);
 assert.equal(qw.isMidCycleQuotaDrop(561, 511), true);
 assert.equal(qw.isMidCycleQuotaDrop(19, 0), false);
 assert.equal(qw.isMidCycleQuotaDrop(561, 558), false);
 assert.equal(qw.isMidCycleQuotaDrop(561, 512), false);
 assert.equal(qw.isMidCycleQuotaDrop(500, 500), false);
 assert.equal(qw.isMidCycleQuotaDrop(500, 550), false);
 assert.equal(qw.isMidCycleQuotaDrop(NaN, 0), false);
 assert.equal(qw.isMidCycleQuotaDrop(500, null), false);

 const rawDrop = [[60, 200], [120, 561], [180, 561], [240, 0], [300, 150], [360, 145], [420, 300]];
 const monoOnly = qw.normalizePoints(rawDrop, 10080, 36);
 assert.equal(monoOnly.at(-1)[1], 561, 'null refillDtMin keeps legacy monotonic envelope');
 const split = qw.normalizePoints(rawDrop, 10080, 36, 240);
 assert.deepEqual(split, [[60, 200], [120, 561], [180, 561], [240, 0], [300, 150], [360, 150], [420, 300]]);

 const denseSplit = [];
 for (let m = 0; m < 5040; m += 120) denseSplit.push([m, Math.min(808, Math.round((m / 5000) * 808))]);
 denseSplit.push([5000, 808]);
 for (let m = 5040; m <= 9960; m += 120) denseSplit.push([m, Math.round(((m - 5040) / 4920) * 320)]);
 const thinned = qw.normalizePoints(denseSplit, 10080, 36, 5040);
 assert.ok(thinned.length <= 36, `expected <= 36 pts, got ${thinned.length}`);
 assert.deepEqual(thinned[0], [0, 0]);
 assert.deepEqual(thinned.at(-1), [9960, 320]);
 const preIdx = thinned.findIndex(([dt, u]) => dt === 5000 && u === 808);
 const postIdx = thinned.findIndex(([dt, u]) => dt === 5040 && u === 0);
 assert.ok(preIdx >= 0 && postIdx === preIdx + 1, `drop corner must survive thinning: ${JSON.stringify(thinned)}`);

 const baseWin = {
  provider: 'antigravity', accountKey: qw.agyAccountKey('hash.check@example.com'),
  pool: 'gemini', poolLabel: 'Gemini', kind: '7d', windowMin: 10080,
  startSec: 1797000000, resetSec: 1797604800, plan: 'Google AI Ultra',
  source: 'oauth', observedAtSec: 1797300000, pts: [[500, 0]], tokens: 0, cost: 0, messages: 0
 };
 assert.equal(qw.hashWindowEntry(baseWin, 'ha***ck@example.com'), qw.hashWindowEntry({ ...baseWin, refillAtSec: 0 }, 'ha***ck@example.com'));
 assert.notEqual(
  qw.hashWindowEntry(baseWin, 'ha***ck@example.com'),
  qw.hashWindowEntry({ ...baseWin, refillAtSec: 1797300000 }, 'ha***ck@example.com')
 );
});

test('AGY mid-cycle quota reset: 561->0, 808->120, 35->0, post-reset climb, 2nd reset, jitter/stale/RPC<5m/log429 guards, and disk round-trip', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-agy-refill-')));
 const stateDir = path.join(home, 'state');
 const oauthDir = path.join(home, '.gemini', 'antigravity-cli');
 const logDir = path.join(oauthDir, 'log');
 fs.mkdirSync(logDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });

 const email = 'reset.user@gmail.com';
 const acctKey = qw.agyAccountKey(email);
 fs.writeFileSync(path.join(oauthDir, 'antigravity-oauth-token'), JSON.stringify({
  token: { access_token: 'tok-a', refresh_token: 'tok-r', expiry: '2026-12-30T00:00:00Z' },
  id_token_email: email
 }));

 const env = makeIsolatedEnv(home);
 const reset7dSec = Math.floor(Date.UTC(2026, 11, 29, 0, 0, 0) / 1000);
 const start7dSec = reset7dSec - 10080 * 60;
 const t1 = start7dSec + 60 * 60;
 const t2 = start7dSec + 120 * 60;
 const t3 = start7dSec + 180 * 60;
 const t4 = start7dSec + 240 * 60;
 const t5 = start7dSec + 300 * 60;
 const t6 = start7dSec + 360 * 60;
 const t7 = start7dSec + 420 * 60;
 const t8 = start7dSec + 480 * 60;
 const resetIso = new Date(reset7dSec * 1000).toISOString();

 let remGem = 1 - 0.561;
 let remClaude = 1 - 0.808;
 let remArgon = 1 - 0.035;
 let oauthEnabled = true;
 let rpcSnap = null;
 const oauthMod = {
  _officialOAuthClient: () => ({ clientId: 'cid', clientSecret: 'csec' }),
  async fetchRemoteSnapshot(account) {
   if (!oauthEnabled) throw new Error('offline');
   return {
    accountEmail: account.accountEmail,
    accountPlan: 'Google AI Ultra 20x',
    windows: [
     { kind: 'weekly', name: 'Gemini weekly', remainingFraction: remGem, resetTime: resetIso },
     { kind: 'weekly', name: 'Claude/GPT weekly', remainingFraction: remClaude, resetTime: resetIso },
     { kind: 'weekly', name: 'Gemini 4 Argon weekly', remainingFraction: remArgon, resetTime: resetIso }
    ]
   };
  }
 };
 const probeMod = { async probe() { return rpcSnap; } };
 const runTick = (sec, acked, collect) => qw.collectQuotaWindowsPayload({
  homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai',
  nowMs: sec * 1000, oauthMod, probeMod, quiet: true,
  ackedWindowHashes: acked, collectWindowHashes: collect
 });

 const h1 = new Map();
 const p1 = await runTick(t1, null, h1);
 const findPool = (p, pool) => p.windows.find((w) => w.accountKey === acctKey && w.pool === pool && w.kind === '7d');
 assert.equal(findPool(p1, 'gemini').pts.at(-1)[1], 561);
 assert.equal(Object.hasOwn(findPool(p1, 'gemini'), 'refillAtSec'), false);
 assert.equal(findPool(p1, 'claude_gpt').pts.at(-1)[1], 808);
 assert.equal(findPool(p1, 'gemini_argon').pts.at(-1)[1], 35);

 // Small jitter (561 -> 558) must NOT trigger mid-cycle reset and must preserve idle heartbeat
 remGem = 1 - 0.558;
 assert.equal(await runTick(t2, h1, new Map()), null);

 // Stale older-timestamp OAuth (same minute, 20s older: t1 - 20) dropping to 0% must be ignored
 remGem = 1.0;
 assert.equal(await runTick(t1 - 20, h1, new Map()), null);

 // Lower-prio RPC within 5 minutes (t1 + 120) dropping to 0% must be ignored
 oauthEnabled = false;
 rpcSnap = {
  accountEmail: email, accountPlan: 'Google AI Ultra 20x',
  windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 1.0, resetTime: resetIso }]
 };
 assert.equal(await runTick(t1 + 120, h1, new Map()), null);

 // Genuine Christmas mid-cycle resets via OAuth: 561->0, 808->120, 35->0
 oauthEnabled = true;
 rpcSnap = null;
 remGem = 1.0;
 remClaude = 1 - 0.120;
 remArgon = 1.0;
 const h3 = new Map(h1);
 const p3 = await runTick(t3, h1, h3);
 assert.ok(p3, 'mid-cycle reset must invalidate ackedWindowHashes and emit delta immediately');
 const gem3 = findPool(p3, 'gemini');
 const cl3 = findPool(p3, 'claude_gpt');
 const arg3 = findPool(p3, 'gemini_argon');
 assert.equal(gem3.refillAtSec, t3);
 assert.equal(gem3.observedAtSec, t3);
 assert.deepEqual(gem3.pts, [[60, 561], [120, 561], [180, 0]], 'pendingFlatDtMin flushed before sharp drop');
 assert.equal(cl3.refillAtSec, t3);
 assert.equal(cl3.pts.at(-1)[1], 120);
 assert.equal(arg3.refillAtSec, t3);
 assert.equal(arg3.pts.at(-1)[1], 0);

 // Idle tick at 0% after refill preserves heartbeat
 assert.equal(await runTick(t3 + 1800, h3, new Map()), null);

 // Post-reset monotonic climb: 0 -> 150 -> 300 without jumping back to 561
 remGem = 1 - 0.150;
 const h4 = new Map(h3);
 const p4 = await runTick(t4, h3, h4);
 const gem4 = findPool(p4, 'gemini');
 assert.equal(gem4.refillAtSec, t3);
 assert.deepEqual(gem4.pts, [[60, 561], [120, 561], [180, 0], [210, 0], [240, 150]]);

 remGem = 1 - 0.300;
 const h5 = new Map(h4);
 const p5 = await runTick(t5, h4, h5);
 const gem5 = findPool(p5, 'gemini');
 assert.equal(gem5.refillAtSec, t3);
 assert.deepEqual(gem5.pts, [[60, 561], [120, 561], [180, 0], [210, 0], [240, 150], [300, 300]]);

 // Disk state round-trip preserves refillAtSec and post-reset segment
 qw.resetMemoryCaches(stateDir);
 const reloaded = await qw.collectAgyQuotaWindows({
  homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai',
  nowMs: t5 * 1000, skipLiveProbes: true
 });
 const reloadedGem = findPool(reloaded, 'gemini');
 assert.equal(reloadedGem.refillAtSec, t3);
 assert.deepEqual(reloadedGem.pts, [[60, 561], [120, 561], [180, 0], [210, 0], [240, 150], [300, 300]]);

 // 2nd reset in same window (300 -> 0) via >=5m RPC advances refillAtSec
 oauthEnabled = false;
 rpcSnap = {
  accountEmail: email, accountPlan: 'Google AI Ultra 20x',
  windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 1.0, resetTime: resetIso }]
 };
 const h6 = new Map(h5);
 const p6 = await runTick(t6, h5, h6);
 const gem6 = findPool(p6, 'gemini');
 assert.equal(gem6.refillAtSec, t6);
 assert.equal(gem6.observedAtSec, t6);
 assert.equal(gem6.pts.at(-1)[1], 0);

 // Same-minute follow-up reset after climbing to 200 (200 -> 0 within 25s) must not poison post
 oauthEnabled = true;
 rpcSnap = null;
 remGem = 1 - 0.200;
 await runTick(t7, null, new Map());
 remGem = 1.0;
 const p7b = await runTick(t7 + 25, null, new Map());
 const gem7b = findPool(p7b, 'gemini');
 assert.equal(gem7b.refillAtSec, t7 + 25);
 assert.equal(gem7b.pts.at(-1)[1], 0);

 // log429 from pre-refill time never triggers reset and stays in pre segment without poisoning post
 const preLogDate = new Date((start7dSec + 90 * 60) * 1000);
 const pad = (n) => String(n).padStart(2, '0');
 const yr = preLogDate.getFullYear(), mo = pad(preLogDate.getMonth() + 1), da = pad(preLogDate.getDate());
 const hh = pad(preLogDate.getHours()), mm = pad(preLogDate.getMinutes()), ss = pad(preLogDate.getSeconds());
 const remDurSec = reset7dSec - Math.floor(preLogDate.getTime() / 1000);
 const remH = Math.floor(remDurSec / 3600), remM = Math.floor((remDurSec % 3600) / 60), remS = remDurSec % 60;
 fs.writeFileSync(path.join(logDir, `cli-${yr}${mo}${da}_${hh}${mm}${ss}.log`), [
  `I${mo}${da} ${hh}:${mm}:${ss}.000 1 auth.go:1] applyAuthResult: email=${email}`,
  `E${mo}${da} ${hh}:${mm}:${ss}.100 1 err.go:1] transport error (ResourceExhausted, HTTP 429): Gemini model quota reached. Resets in ${remH}h${remM}m${remS}s.`
 ].join('\n'));
 const afterLog = await qw.collectAgyQuotaWindows({
  homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai',
  nowMs: t8 * 1000, skipLiveProbes: true
 });
 const gemAfterLog = findPool(afterLog, 'gemini');
 assert.equal(gemAfterLog.refillAtSec, t7 + 25);
 assert.equal(gemAfterLog.pts.at(-1)[1], 0, 'pre-refill log429 must never poison post-refill 0%');
});

test('Codex mid-cycle quota reset: intra-file incremental resume, cache round-trip, and cross-file fresh session', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-codex-refill-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '12');
 fs.mkdirSync(sessDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });

 const uuid1 = 'aaaaaaaa-1111-4111-8111-111111111111';
 const uuid2 = 'bbbbbbbb-2222-4222-8222-222222222222';
 const key1 = qw.codexAccountKey(uuid1);
 const key2 = qw.codexAccountKey(uuid2);
 const reset7d = Math.floor(Date.UTC(2026, 11, 29, 0, 0, 0) / 1000);
 const start7d = reset7d - 10080 * 60;
 const t1 = start7d + 60 * 60;
 const t2 = start7d + 120 * 60;
 const t3 = start7d + 180 * 60;
 const t4 = start7d + 240 * 60;
 const t5 = start7d + 300 * 60;
 const mkLine = (sec, tot, last, usedPct, rSec = reset7d) => JSON.stringify({
  type: 'event_msg',
  timestamp: new Date(sec * 1000).toISOString(),
  payload: {
   type: 'token_count',
   info: {
    total_token_usage: { input_tokens: tot, output_tokens: 100, total_tokens: tot + 100 },
    last_token_usage: { input_tokens: last, output_tokens: 100, total_tokens: last + 100 }
   },
   rate_limits: {
    limit_id: 'codex', limit_name: null,
    primary: { used_percent: usedPct, window_minutes: 10080, resets_at: rSec },
    secondary: null, plan_type: 'pro'
   }
  }
 });

 // Account 1: intra-file mid-cycle reset across byteOffset resume + cache reload
 const f1 = path.join(sessDir, 'rollout-intra.jsonl');
 fs.writeFileSync(f1, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date((t1 - 60) * 1000).toISOString(), payload: { creator_account_id: uuid1 } }),
  mkLine(t1, 10000, 10000, 62)
 ].join('\n') + '\n');
 const env = makeIsolatedEnv(home);
 const r1 = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: t1 * 1000, timeZone: 'Asia/Shanghai' });
 const w1 = r1.windows.find((w) => w.accountKey === key1 && w.kind === '7d');
 assert.equal(w1.pts.at(-1)[1], 620);
 assert.equal(Object.hasOwn(w1, 'refillAtSec'), false);

 // Append mid-cycle drop 62% -> 0%, then climb 0% -> 18%, then small jitter 18% -> 15%
 fs.appendFileSync(f1, [mkLine(t2, 12000, 2000, 0), mkLine(t3, 15000, 3000, 18), mkLine(t4, 16000, 1000, 15)].join('\n') + '\n');
 const m2 = (Date.now() + 5000) / 1000;
 fs.utimesSync(f1, m2, m2);
 const r2 = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: t4 * 1000, timeZone: 'Asia/Shanghai' });
 const w2 = r2.windows.find((w) => w.accountKey === key1 && w.kind === '7d');
 assert.equal(w2.refillAtSec, t2);
 assert.deepEqual(w2.pts, [[60, 620], [120, 0], [180, 180], [240, 180]]);

 // Cache reload preserves refillAtSec and allows 2nd reset (18% -> 0%)
 qw.resetMemoryCaches(stateDir);
 const rReload = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: t4 * 1000, timeZone: 'Asia/Shanghai' });
 const wReload = rReload.windows.find((w) => w.accountKey === key1 && w.kind === '7d');
 assert.equal(wReload.refillAtSec, t2);
 assert.deepEqual(wReload.pts, [[60, 620], [120, 0], [180, 180], [240, 180]]);

 fs.appendFileSync(f1, mkLine(t5, 18000, 2000, 0) + '\n');
 const m3 = (Date.now() + 10000) / 1000;
 fs.utimesSync(f1, m3, m3);
 const r3 = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: t5 * 1000, timeZone: 'Asia/Shanghai' });
 const w3 = r3.windows.find((w) => w.accountKey === key1 && w.kind === '7d');
 assert.equal(w3.refillAtSec, t5);
 assert.equal(w3.pts.at(-1)[1], 0);

 // Account 2: cross-file fresh session created strictly after pre-reset session ended
 const f2a = path.join(sessDir, 'rollout-cross-a.jsonl');
 const f2b = path.join(sessDir, 'rollout-cross-b.jsonl');
 fs.writeFileSync(f2a, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date((t1 - 60) * 1000).toISOString(), payload: { creator_account_id: uuid2 } }),
  mkLine(t1, 10000, 10000, 75)
 ].join('\n') + '\n');
 fs.writeFileSync(f2b, [
  JSON.stringify({ type: 'session_meta', timestamp: new Date((t2 - 60) * 1000).toISOString(), payload: { creator_account_id: uuid2 } }),
  mkLine(t2, 5000, 5000, 0, reset7d + 25),
  mkLine(t3, 8000, 3000, 14, reset7d + 25)
 ].join('\n') + '\n');
 const payload = await qw.collectQuotaWindowsPayload({
  homeDir: home, codexHome, stateDir, env, nowMs: t5 * 1000, timeZone: 'Asia/Shanghai', skipLiveProbes: true
 });
 const wCross = payload.windows.find((w) => w.accountKey === key2 && w.kind === '7d');
 assert.ok(wCross);
 assert.equal(wCross.refillAtSec, t2);
 assert.deepEqual(wCross.pts, [[60, 750], [120, 0], [180, 140]]);
});

test('AGY Desktop Hub direct RPC fallback recovers from legacy missing --csrf_token (with & without _quotaSummaryWindows, plus GetUserStatus clientModelConfigs fallback), records daemon-hub identity, and suppresses warning', async (t) => {
 const http = require('node:http');
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-desktop-hub-')));
 const daemonDir = path.join(home, '.gemini', 'antigravity', 'daemon');
 const appStorage = path.join(home, '.config', 'Antigravity', 'app_storage.json');
 const ideCacheDir = path.join(home, '.config', 'tokscale', 'antigravity-cache', 'sessions');
 fs.mkdirSync(daemonDir, { recursive: true });
 fs.mkdirSync(path.dirname(appStorage), { recursive: true });
 fs.mkdirSync(ideCacheDir, { recursive: true });
 t.after(() => fs.rmSync(home, { recursive: true, force: true }));

 const staleEmail = 'stale.onboarding@example.com';
 const liveEmail = 'live.desktop242@example.org';
 const staleKey = qw.agyAccountKey(staleEmail);
 const liveKey = qw.agyAccountKey(liveEmail);
 const csrfToken = '12345678-9abc-4def-8012-3456789abcde';

 const nowSec = Math.floor(Date.UTC(2026, 11, 25, 10, 0, 0) / 1000);
 const reset5hIso = new Date((nowSec + 3 * 3600) * 1000).toISOString();
 const reset7dIso = new Date((nowSec + 5 * 86400) * 1000).toISOString();
 const tOldSec = Math.floor(Date.UTC(2026, 11, 19, 8, 0, 0) / 1000);

 fs.writeFileSync(appStorage, JSON.stringify({ 'agy.onboarding.lastLoginUsername': staleEmail }));
 fs.utimesSync(appStorage, tOldSec, tOldSec);
 fs.writeFileSync(path.join(ideCacheDir, '91919191-9191-4919-8919-919191919191-hub.jsonl'), [
  JSON.stringify({
   responseId: 'hub-fallback-gen-1',
   modelId: 'gemini-4-neon',
   input: 8000,
   output: 2000,
   cacheRead: 5000,
   cacheWrite: 0,
   timestamp: new Date((nowSec - 60) * 1000).toISOString()
  })
 ].join('\n'));

 let mode = 'summary-ultra5x';
 const seenCalls = [];
 const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
   const method = String(req.url || '').split('/').pop();
   const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
   seenCalls.push({ method, csrf: req.headers['x-codeium-csrf-token'], proto: req.headers['connect-protocol-version'], body });
   if (req.headers['x-codeium-csrf-token'] !== csrfToken) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'invalid csrf' }));
    return;
   }
   if (method === 'RetrieveUserQuotaSummary') {
    if (mode === 'models-only') {
     res.writeHead(404, { 'content-type': 'application/json' });
     res.end(JSON.stringify({ message: 'unimplemented' }));
     return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
     response: {
      groups: [
       {
        displayName: 'Gemini Models',
        buckets: [
         { bucketId: 'gemini-5h', displayName: 'Five Hour Limit', remainingFraction: 0.72, resetTime: reset5hIso },
         { bucketId: 'gemini-weekly', displayName: 'Weekly Limit', remaining: { remainingFraction: 0.45 }, resetTime: reset7dIso }
        ]
       },
       {
        displayName: 'Claude and GPT',
        buckets: [
         { window: 'session', remaining: { case: 'remainingFraction', value: 0.60 }, resetTime: reset5hIso },
         { window: 'weekly', remainingFraction: 0.25, resetTime: reset7dIso }
        ]
       }
      ]
     }
    }));
    return;
   }
   if (method === 'GetUserStatus') {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'summary-ultra20x') {
     res.end(JSON.stringify({
      userStatus: {
       email: liveEmail,
       userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' }
      }
     }));
     return;
    }
    if (mode === 'models-only') {
     res.end(JSON.stringify({
      userStatus: {
       email: liveEmail,
       userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
       cascadeModelConfigData: {
        clientModelConfigs: [
         { label: 'Gemini 2.5 Pro', modelOrAlias: { model: 'gemini-2.5-pro' }, quotaInfo: { remainingFraction: 0.80, resetTime: reset5hIso } },
         { label: 'Gemini 2.5 Pro High', modelOrAlias: { model: 'gemini-2.5-pro-high' }, quotaInfo: { remainingFraction: 0.65, resetTime: reset5hIso } },
         { label: 'Gemini 2.5 Flash', modelOrAlias: { model: 'gemini-2.5-flash' }, quotaInfo: { remainingFraction: 0.90, resetTime: reset5hIso } },
         { label: 'Claude Sonnet 4.5', modelOrAlias: { model: 'claude-sonnet-4-5' }, quotaInfo: { remainingFraction: 0.30, resetTime: reset7dIso } },
         { label: 'Gemini 4 Argon', modelOrAlias: { model: 'gemini-4-argon' }, quotaInfo: { remainingFraction: 0.50, resetTime: reset7dIso } }
        ]
       }
      }
     }));
     return;
    }
    res.end(JSON.stringify({
     userStatus: {
      email: liveEmail,
      userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
      planStatus: { planInfo: { planDisplayName: 'Google AI Ultra (5x)' } }
     }
    }));
    return;
   }
   res.writeHead(404);
   res.end();
  });
 });
 await new Promise((r) => srv.listen(0, '127.0.0.1', r));
 t.after(() => srv.close());
 const port = srv.address().port;
 fs.writeFileSync(path.join(daemonDir, `hub_${port}.json`), JSON.stringify({
  pid: process.pid,
  httpPort: port,
  httpsPort: 0,
  lsVersion: '2.42.0',
  csrfToken
 }));
 const env = makeIsolatedEnv(home);

 // 1) Legacy token-monitor WITHOUT _quotaSummaryWindows throws Antigravity LS missing --csrf_token
 const stateA = path.join(home, 'state-a');
 t.after(() => { qw.resetMemoryCaches(stateA); agy.resetMemoryCaches(stateA); });
 const warningsA = [];
 const resA = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir: stateA,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  warn: (m) => warningsA.push(m),
  probeMod: {
   async probe() {
    throw Object.assign(new Error('Antigravity LS missing --csrf_token'), { status: 'unavailable' });
   }
  }
 });
 assert.equal(warningsA.length, 0, 'noisy missing --csrf_token warning must be suppressed when Desktop Hub fallback succeeds');
 assert.equal(resA.accounts[liveKey].plan, 'Google AI Ultra 5x');
 assert.equal(resA.accounts[liveKey].hint, 'li***42@example.org');
 const gem5hA = resA.windows.find((w) => w.accountKey === liveKey && w.pool === 'gemini' && w.kind === '5h');
 const gem7dA = resA.windows.find((w) => w.accountKey === liveKey && w.pool === 'gemini' && w.kind === '7d');
 const cl5hA = resA.windows.find((w) => w.accountKey === liveKey && w.pool === 'claude_gpt' && w.kind === '5h');
 const cl7dA = resA.windows.find((w) => w.accountKey === liveKey && w.pool === 'claude_gpt' && w.kind === '7d');
 assert.ok(gem5hA && gem7dA && cl5hA && cl7dA, 'must extract full 5h + 7d windows without probeMod._quotaSummaryWindows');
 assert.equal(gem5hA.pts[0][1], 280);
 assert.equal(gem7dA.pts[0][1], 550);
 assert.equal(cl5hA.pts[0][1], 400);
 assert.equal(cl7dA.pts[0][1], 750);
 assert.equal(gem5hA.source, 'rpc');
 assert.equal(gem5hA.tokens, 15000, 'recordObservedIdeAccount before attribution must attribute recent IDE tokens to liveKey');

 const tlA = JSON.parse(fs.readFileSync(path.join(stateA, 'agy-auth-timeline.json'), 'utf8'));
 assert.equal(tlA.sources['rpc:antigravity'].accountKey, liveKey);
 assert.equal(tlA.events.at(-1).source, 'daemon-hub');
 assert.equal(tlA.events.at(-1).accountKey, liveKey);

 // Enriching ingest payload immediately after quota probe must attribute to liveKey and never leak email/csrfToken.
 const enriched = agy.enrichIngestPayload({ deviceId: 'zms-test', history: { daily: [] } }, {
  homeDir: home,
  stateDir: stateA,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: (nowSec + 10) * 1000,
  agyPlans: qw.getKnownAgyPlans(stateA)
 });
 const rawOut = JSON.stringify({ resA, enriched });
 assert.equal(rawOut.includes(liveEmail), false);
 assert.equal(rawOut.includes(staleEmail), false);
 assert.equal(rawOut.includes(csrfToken), false);
 assert.equal(enriched.agyAccounts.daily[0].accounts[liveKey].tokens, 15000);
 assert.equal(Object.hasOwn(enriched.agyAccounts.daily[0].accounts, staleKey), false);
 assert.equal(enriched.agyAccounts.accounts[liveKey].plan, 'Google AI Ultra 5x');

 // 2) probeMod WITH _quotaSummaryWindows throwing missing --csrf_token uses _quotaSummaryWindows + refines Ultra 20x
 mode = 'summary-ultra20x';
 const stateB = path.join(home, 'state-b');
 t.after(() => { qw.resetMemoryCaches(stateB); agy.resetMemoryCaches(stateB); });
 let customParserCalls = 0;
 const warningsB = [];
 const resB = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir: stateB,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  warn: (m) => warningsB.push(m),
  probeMod: {
   async probe() {
    throw Object.assign(new Error('Antigravity LS missing --csrf_token'), { status: 'unavailable' });
   },
   _quotaSummaryWindows(payload) {
    customParserCalls += 1;
    return qw._parseQuotaSummaryWindowsFallback(payload);
   }
  }
 });
 assert.equal(warningsB.length, 0);
 assert.equal(customParserCalls, 1);
 assert.equal(resB.accounts[liveKey].plan, 'Google AI Ultra 20x');
 assert.equal(resB.windows.filter((w) => w.accountKey === liveKey).length, 4);

 // 3) RetrieveUserQuotaSummary returns 404 -> GetUserStatus cascadeModelConfigData.clientModelConfigs fallback + unusable empty probeMod snap
 mode = 'models-only';
 const stateC = path.join(home, 'state-c');
 t.after(() => { qw.resetMemoryCaches(stateC); agy.resetMemoryCaches(stateC); });
 const warningsC = [];
 const resC = await qw.collectAgyQuotaWindows({
  homeDir: home,
  stateDir: stateC,
  env,
  platform: 'linux',
  timeZone: 'Asia/Shanghai',
  nowMs: nowSec * 1000,
  warn: (m) => warningsC.push(m),
  probeMod: {
   async probe() { return { accountEmail: '', accountPlan: '', windows: [] }; }
  }
 });
 assert.equal(warningsC.length, 0);
 assert.equal(resC.accounts[liveKey].plan, 'Google AI Pro');
 const pro5h = resC.windows.find((w) => w.accountKey === liveKey && w.pool === 'gemini_pro' && w.kind === '5h');
 const flash5h = resC.windows.find((w) => w.accountKey === liveKey && w.pool === 'gemini_flash' && w.kind === '5h');
 const cl7dC = resC.windows.find((w) => w.accountKey === liveKey && w.pool === 'claude_gpt' && w.kind === '7d');
 const arg7dC = resC.windows.find((w) => w.accountKey === liveKey && w.pool === 'gemini_argon' && w.kind === '7d');
 assert.ok(pro5h && flash5h && cl7dC && arg7dC);
 assert.equal(pro5h.pts[0][1], 350, 'lowest remainingFraction (0.65 -> 35% used) must win in Gemini Pro pool');
 assert.equal(flash5h.pts[0][1], 100);
 assert.equal(cl7dC.pts[0][1], 700);
 assert.equal(arg7dC.pts[0][1], 500);

 // Verify RPC call contracts
 assert.ok(seenCalls.some((c) => c.method === 'RetrieveUserQuotaSummary' && c.body?.forceRefresh === true && c.proto === '1'));
 assert.ok(seenCalls.some((c) => c.method === 'GetUserStatus' && c.body?.metadata?.ideName === 'antigravity' && c.proto === '1'));
});

test('Codex scanner supports .jsonl.zst and archived_sessions, deduplicates copies, handles rotation/O(1) skip/v4 upgrade, and tolerates missing zstd', (t) => {
 const zlib = require('node:zlib');
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-codex-zst-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '12');
 const archDir = path.join(codexHome, 'archived_sessions');
 fs.mkdirSync(sessDir, { recursive: true });
 fs.mkdirSync(archDir, { recursive: true });
 fs.mkdirSync(stateDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });

 const uuid = 'f1f2f3f4-1111-4222-8333-abcdef012345';
 const acctKey = qw.codexAccountKey(uuid);
 const legacyKey = qw.codexAccountKey('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
 const nowSec = Math.floor(Date.UTC(2026, 11, 30, 10, 0, 0) / 1000);
 const nowMs = nowSec * 1000;
 const reset7d = nowSec + 5 * 86400;

 // Seed a v3 disk cache with a preserved knownAccounts entry + stale file entry
 const cachePath = path.join(stateDir, 'quota-codex-cache.json');
 fs.writeFileSync(cachePath, JSON.stringify({
  version: 3,
  knownAccounts: { [legacyKey]: { hint: 'le***cy@example.com', plan: 'Pro', planSec: nowSec - 86400 } },
  files: { '/stale/v3-file.jsonl': { mtimeMs: 1, size: 1 } }
 }));

 const mkLines = (iso, model, inTok, outTok, rl = null) => [
  JSON.stringify({ type: 'session_meta', timestamp: iso, payload: { creator_account_id: uuid } }),
  JSON.stringify({ type: 'turn_context', timestamp: iso, payload: { model } }),
  JSON.stringify({
   type: 'event_msg',
   timestamp: iso,
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: inTok, cached_input_tokens: 0, output_tokens: outTok, total_tokens: inTok + outTok },
     last_token_usage: { input_tokens: inTok, cached_input_tokens: 0, output_tokens: outTok, total_tokens: inTok + outTok }
    },
    rate_limits: rl
   }
  })
 ].join('\n') + '\n';

 const rlProLite7d = {
  limit_id: 'codex',
  limit_name: null,
  primary: { used_percent: 41, window_minutes: 10080, resets_at: reset7d },
  secondary: null,
  plan_type: 'prolite'
 };

 // 1) Active uncompressed rollout in sessions/ (2026-12-28: 10,000 tokens)
 const activeFile = path.join(sessDir, 'rollout-2026-12-28T10-00-00-0001.jsonl');
 fs.writeFileSync(activeFile, mkLines('2026-12-28T02:00:00Z', 'gpt-6.2-sol', 9000, 1000));

 // 3) Archived .jsonl in archived_sessions/ (2026-12-18: 12,000 tokens)
 const archJsonl = path.join(archDir, 'rollout-2026-12-18T10-00-00-0003.jsonl');
 fs.writeFileSync(archJsonl, mkLines('2026-12-18T02:00:00Z', 'gpt-6.2-sol', 10000, 2000));

 // Duplicate copy base .jsonl in sessions/ (used for both zstd-capable and zstd-missing fallback checks)
 const dupContent = mkLines('2026-12-21T02:00:00Z', 'gpt-6.2-sol', 7000, 1000);
 const dupSessJsonl = path.join(sessDir, 'rollout-2026-12-21T10-00-00-0005.jsonl');
 const dupSessZst = path.join(sessDir, 'rollout-2026-12-21T10-00-00-0005.jsonl.zst');
 fs.writeFileSync(dupSessJsonl, dupContent);
 const tSame = (nowSec - 100);
 fs.utimesSync(dupSessJsonl, tSame, tSame);

 const env = makeIsolatedEnv(home);
 const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';

 if (!hasZstd) {
  // Node 22.0-22.14 without built-in zstd: verify .jsonl + archived_sessions + v3->v4 migration + no-crash .zst skip
  fs.writeFileSync(dupSessZst, Buffer.from('placeholder-zst-without-native-zstd'));
  fs.utimesSync(dupSessZst, nowSec + 50, nowSec + 50);
  const dailyFallback = qw.collectCodexAccountDaily({
   homeDir: home, codexHome, stateDir, env, nowMs, timeZone: 'Asia/Shanghai'
  });
  assert.equal(dailyFallback.dailyByDate.get('2026-12-28')[acctKey].tokens, 10000);
  assert.equal(dailyFallback.dailyByDate.get('2026-12-18')[acctKey].tokens, 12000);
  assert.equal(dailyFallback.dailyByDate.get('2026-12-21')[acctKey].tokens, 8000, 'uncompressed .jsonl must still win when zstd is unavailable');
  const diskCacheFallback = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(diskCacheFallback.version, 4);
  assert.equal(diskCacheFallback.knownAccounts[legacyKey]?.hint, 'le***cy@example.com');
  return;
 }

 // 2) Compressed .jsonl.zst in sessions/ (2026-12-20: 25,000 tokens)
 const sessZst = path.join(sessDir, 'rollout-2026-12-20T10-00-00-0002.jsonl.zst');
 fs.writeFileSync(sessZst, zlib.zstdCompressSync(Buffer.from(mkLines('2026-12-20T02:00:00Z', 'gpt-6.2-sol', 20000, 5000))));

 // 4) Archived .jsonl.zst with Pro Lite 7d-only quota window (2026-12-29: 30,000 tokens)
 const archZst = path.join(archDir, 'rollout-2026-12-29T10-00-00-0004.jsonl.zst');
 fs.writeFileSync(archZst, zlib.zstdCompressSync(Buffer.from(mkLines('2026-12-29T02:00:00Z', 'gpt-6.2-sol', 25000, 5000, rlProLite7d))));

 // 5) Duplicate copies: same-dir .jsonl + .jsonl.zst AND sessions/ + archived_sessions/ (must NOT double-count!)
 const dupArchZst = path.join(archDir, 'rollout-2026-12-21T10-00-00-0005.jsonl.zst');
 fs.writeFileSync(dupSessZst, zlib.zstdCompressSync(Buffer.from(dupContent)));
 fs.writeFileSync(dupArchZst, zlib.zstdCompressSync(Buffer.from(dupContent)));
 fs.utimesSync(dupSessZst, tSame, tSame);
 fs.utimesSync(dupArchZst, tSame, tSame);

 // 6) Corrupt .jsonl.zst must be skipped without crashing and negative-cached in O(1) until modified
 const corruptZst = path.join(archDir, 'rollout-2026-12-19T10-00-00-corrupt.jsonl.zst');
 fs.writeFileSync(corruptZst, Buffer.from('not-valid-zstd-bytes'));

 let zstdCalls = 0;
 let lastMaxOutputLength = 0;
 const spyZstd = (buf, opts) => {
  zstdCalls += 1;
  if (opts && Number.isFinite(opts.maxOutputLength)) lastMaxOutputLength = opts.maxOutputLength;
  return zlib.zstdDecompressSync(buf, opts);
 };

 const daily1 = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir, env, nowMs, timeZone: 'Asia/Shanghai', zstdDecompressSync: spyZstd
 });
 assert.equal(daily1.dailyByDate.get('2026-12-28')[acctKey].tokens, 10000);
 assert.equal(daily1.dailyByDate.get('2026-12-20')[acctKey].tokens, 25000);
 assert.equal(daily1.dailyByDate.get('2026-12-18')[acctKey].tokens, 12000);
 assert.equal(daily1.dailyByDate.get('2026-12-29')[acctKey].tokens, 30000);
 assert.equal(daily1.dailyByDate.get('2026-12-21')[acctKey].tokens, 8000, 'duplicate .jsonl/.jsonl.zst across sessions & archived_sessions must count once');
 assert.equal(zstdCalls, 3, '2 valid unique .zst + 1 corrupt .zst attempted');
 assert.equal(lastMaxOutputLength, 160 * 1024 * 1024, 'zstdDecompressSync must receive maxOutputLength safety cap');

 // Verify v4 upgrade preserved legacy knownAccounts & stored byteOffset=0 for .zst (including negative-cached corrupt .zst)
 const diskCache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
 assert.equal(diskCache.version, 4);
 assert.equal(diskCache.knownAccounts[legacyKey]?.hint, 'le***cy@example.com');
 assert.equal(Object.hasOwn(diskCache.files, '/stale/v3-file.jsonl'), false);
 assert.equal(diskCache.files[sessZst].byteOffset, 0);
 assert.equal(Object.hasOwn(diskCache.files, corruptZst), true);

 // Verify Pro Lite 7d-only window from archived .jsonl.zst appears in scanCodexQuotaWindows
 const winRes = qw.scanCodexQuotaWindows({
  homeDir: home, codexHome, stateDir, env, nowMs, timeZone: 'Asia/Shanghai', zstdDecompressSync: spyZstd
 });
 const w7d = winRes.windows.find((w) => w.accountKey === acctKey && w.kind === '7d');
 assert.ok(w7d, '7d window inside archived .jsonl.zst must be discovered');
 assert.equal(w7d.plan, 'Pro Lite');
 assert.equal(w7d.pts.at(-1)[1], 410);
 assert.equal(w7d.tokens, 30000);

 // Unchanged .jsonl.zst files (INCLUDING corrupt .zst left on disk!) must be skipped in O(1)
 zstdCalls = 0;
 qw.resetMemoryCaches(stateDir);
 qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 1000, timeZone: 'Asia/Shanghai', zstdDecompressSync: spyZstd
 });
 assert.equal(zstdCalls, 0, 'unchanged valid + corrupt .jsonl.zst files must skip decompression in O(1)');

 // Repairing the previously corrupt .zst (new mtime/size) must automatically re-scan and recover its tokens
 fs.writeFileSync(corruptZst, zlib.zstdCompressSync(Buffer.from(
  mkLines('2026-12-19T02:00:00Z', 'gpt-6.2-sol', 5000, 1000)
 )));
 fs.utimesSync(corruptZst, nowSec + 2, nowSec + 2);
 const dailyRepaired = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 2000, timeZone: 'Asia/Shanghai', zstdDecompressSync: spyZstd
 });
 assert.equal(zstdCalls, 1, 'repaired .zst must re-scan once');
 assert.equal(dailyRepaired.dailyByDate.get('2026-12-19')[acctKey].tokens, 6000);
 zstdCalls = 0;

 // Oversized .jsonl.zst guards: compressed size cap skips BEFORE decompression, and maxOutputLength rejects zip-bombs cleanly
 const capState = path.join(home, 'state-zst-caps');
 t.after(() => qw.resetMemoryCaches(capState));
 const bigPayload = mkLines('2026-12-17T02:00:00Z', 'gpt-6.2-sol', 9000, 1000) + (' '.repeat(2000) + '\n').repeat(4);
 const bigZst = path.join(archDir, 'rollout-2026-12-17T10-00-00-oversized.jsonl.zst');
 const bigZstBytes = zlib.zstdCompressSync(Buffer.from(bigPayload));
 fs.writeFileSync(bigZst, bigZstBytes);
 let capZstdCalls = 0;
 const capSpyZstd = (buf, opts) => { capZstdCalls += 1; return zlib.zstdDecompressSync(buf, opts); };

 // 1) maxZstDecompressedBytes blocks decompressed bomb via native maxOutputLength while valid smaller files still scan
 const dailyDecCap = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir: capState, env, nowMs: nowMs + 3000, timeZone: 'Asia/Shanghai',
  zstdDecompressSync: capSpyZstd, maxZstDecompressedBytes: 2048
 });
 assert.equal(dailyDecCap.dailyByDate.get('2026-12-17'), undefined, 'decompressed-oversized .zst must be skipped safely');
 assert.equal(dailyDecCap.dailyByDate.get('2026-12-20')[acctKey].tokens, 25000, 'smaller valid .zst still scans');
 // Repeat tick skips oversized .zst in O(1) without re-attempting decompression
 capZstdCalls = 0;
 qw.resetMemoryCaches(capState);
 qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir: capState, env, nowMs: nowMs + 3500, timeZone: 'Asia/Shanghai',
  zstdDecompressSync: capSpyZstd, maxZstDecompressedBytes: 2048
 });
 assert.equal(capZstdCalls, 0, 'oversized .zst must be negative-cached in O(1) until changed');

 // 2) maxZstCompressedBytes rejects oversized compressed files BEFORE calling zstdDecompressSync
 const compCapState = path.join(home, 'state-zst-comp-cap');
 t.after(() => qw.resetMemoryCaches(compCapState));
 capZstdCalls = 0;
 const dailyCompCap = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir: compCapState, env, nowMs: nowMs + 3600, timeZone: 'Asia/Shanghai',
  zstdDecompressSync: capSpyZstd, maxZstCompressedBytes: 16
 });
 assert.equal(capZstdCalls, 0, 'compressed size cap must reject .zst BEFORE reading/decompressing');
 assert.equal(dailyCompCap.dailyByDate.get('2026-12-28')[acctKey].tokens, 10000, 'uncompressed .jsonl still scans under compressed cap');
 fs.unlinkSync(bigZst);

 // Modified .jsonl.zst re-reads cleanly from offset 0 without duplicating prior count
 fs.writeFileSync(sessZst, zlib.zstdCompressSync(Buffer.from(
  mkLines('2026-12-20T02:00:00Z', 'gpt-6.2-sol', 20000, 5000) +
  JSON.stringify({
   type: 'event_msg',
   timestamp: '2026-12-20T02:05:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 24000, cached_input_tokens: 0, output_tokens: 6000, total_tokens: 30000 },
     last_token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 1000, total_tokens: 5000 }
    }
   }
  }) + '\n'
 )));
 fs.utimesSync(sessZst, nowSec + 5, nowSec + 5);
 const dailyUpdatedZst = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 5000, timeZone: 'Asia/Shanghai', zstdDecompressSync: spyZstd
 });
 assert.equal(zstdCalls, 1);
 assert.equal(dailyUpdatedZst.dailyByDate.get('2026-12-20')[acctKey].tokens, 30000);

 // File moved/compressed from sessions/*.jsonl -> archived_sessions/*.jsonl.zst: zero double-counting & old cache key pruned
 const movedZst = path.join(archDir, 'rollout-2026-12-28T10-00-00-0001.jsonl.zst');
 fs.writeFileSync(movedZst, zlib.zstdCompressSync(fs.readFileSync(activeFile)));
 fs.unlinkSync(activeFile);
 const dailyMoved = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 10_000, timeZone: 'Asia/Shanghai', zstdDecompressSync: spyZstd
 });
 assert.equal(dailyMoved.dailyByDate.get('2026-12-28')[acctKey].tokens, 10000);
 const diskCacheAfterMove = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
 assert.equal(Object.hasOwn(diskCacheAfterMove.files, activeFile), false);
 assert.equal(Object.hasOwn(diskCacheAfterMove.files, movedZst), true);

 // Graceful fallback when zstdDecompressSync is unavailable (older Node): no crash, uncompressed .jsonl still wins even if .zst is newer
 const noZstState = path.join(home, 'state-no-zst');
 t.after(() => qw.resetMemoryCaches(noZstState));
 fs.utimesSync(dupSessZst, nowSec + 50, nowSec + 50);
 const dailyNoZst = qw.collectCodexAccountDaily({
  homeDir: home, codexHome, stateDir: noZstState, env, nowMs: nowMs + 60_000, timeZone: 'Asia/Shanghai', zstdDecompressSync: null
 });
 assert.equal(dailyNoZst.dailyByDate.get('2026-12-18')[acctKey].tokens, 12000);
 assert.equal(dailyNoZst.dailyByDate.get('2026-12-21')[acctKey].tokens, 8000, 'uncompressed .jsonl must still be read when zstd is unavailable');
 assert.equal(dailyNoZst.dailyByDate.get('2026-12-20'), undefined);
});

test('Codex parser handles continuation tc#1, token_usage_record + paired token_count, compaction zeros, parent jumps, duplicates, concurrent dips, and true resets', (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-codex-parity-')));
 const stateDir = path.join(home, 'state');
 const codexHome = path.join(home, '.codex');
 const sessDir = path.join(codexHome, 'sessions', '2026', '12');
 fs.mkdirSync(sessDir, { recursive: true });
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });

 const uuid = '12345678-aaaa-4bbb-8ccc-1234567890ab';
 const acctKey = qw.codexAccountKey(uuid);
 const nowSec = Math.floor(Date.UTC(2026, 11, 30, 10, 0, 0) / 1000);
 const nowMs = nowSec * 1000;
 const reset5h = nowSec + 3 * 3600;
 const rl5h = (pct) => ({
  limit_id: 'codex',
  limit_name: null,
  primary: { used_percent: pct, window_minutes: 300, resets_at: reset5h },
  secondary: null,
  plan_type: 'pro'
 });

 // Case 1: Continuation/split rollout where tc#1 carries 193M inherited total_token_usage + 121,598 last_token_usage,
 // followed by a compaction summary (input=0, output=0, total=10541), a parent rollup jump (diff=1,210,474 > last=199,138),
 // a duplicate identical token_count, an interleaved concurrent-writer dip (tot drops slightly without resetting to 0),
 // an interleaved partial advance (diff=5,641 < last=169,067), and a true session counter reset back to 0 (tot=last=12,000).
 const fCont = path.join(sessDir, 'rollout-2026-12-27T10-00-00-cont.jsonl');
 fs.writeFileSync(fCont, [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-12-27T02:00:00Z', payload: { creator_account_id: uuid } }),
  JSON.stringify({ type: 'turn_context', timestamp: '2026-12-27T02:00:01Z', payload: { model: 'gpt-6.2-sol' } }),
  // tc#1: inherited cumulative 193,564,165, actual turn = 121,598
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:01:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 192946090, cached_input_tokens: 190249472, output_tokens: 618075, total_tokens: 193564165 },
     last_token_usage: { input_tokens: 121452, cached_input_tokens: 12800, output_tokens: 146, total_tokens: 121598 }
    }
   }
  }),
  // Exact duplicate snapshot -> 0
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:01:01Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 192946090, cached_input_tokens: 190249472, output_tokens: 618075, total_tokens: 193564165 },
     last_token_usage: { input_tokens: 121452, cached_input_tokens: 12800, output_tokens: 146, total_tokens: 121598 }
    }
   }
  }),
  // Compaction summary: last has input=0, output=0, total=10541 even though tot jumped by +1,879,440 -> 0
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:02:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 194825000, cached_input_tokens: 191000000, output_tokens: 618605, total_tokens: 195443605 },
     last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 10541 }
    }
   }
  }),
  // Parent rollup jump: diff=1,210,474 > last=199,138 -> counts last (199,138)
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:03:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 196034967, cached_input_tokens: 191100000, output_tokens: 619112, total_tokens: 196654079 },
     last_token_usage: { input_tokens: 198631, cached_input_tokens: 3968, output_tokens: 507, total_tokens: 199138 }
    }
   }
  }),
  // Interleaved concurrent-writer dip: tot drops by 89,275 (not reset to 0!) -> 0
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:04:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 195945700, cached_input_tokens: 191050000, output_tokens: 619104, total_tokens: 196564804 },
     last_token_usage: { input_tokens: 165000, cached_input_tokens: 100000, output_tokens: 1165, total_tokens: 166165 }
    }
   }
  }),
  // Interleaved partial advance above high-water mark: diff=5,641 < last=169,067 -> counts diff (5,641)
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:05:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 196040500, cached_input_tokens: 191102000, output_tokens: 619220, total_tokens: 196659720 },
     last_token_usage: { input_tokens: 168900, cached_input_tokens: 100000, output_tokens: 167, total_tokens: 169067 }
    }
   }
  }),
  // True counter reset back to 0: tot=12,000 == last=12,000 -> counts 12,000
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-27T02:06:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 11000, cached_input_tokens: 5000, output_tokens: 1000, total_tokens: 12000 },
     last_token_usage: { input_tokens: 11000, cached_input_tokens: 5000, output_tokens: 1000, total_tokens: 12000 }
    }
   }
  })
 ].join('\n') + '\n');

 // Case 2: Mixed file with leading unpaired token_count + token_usage_record (incl. duplicate response_id + extra compaction TUR)
 // + incremental resume split RIGHT between token_usage_record and its paired event_msg/token_count!
 const fTur = path.join(sessDir, 'rollout-2026-12-30T10-00-00-tur.jsonl');
 fs.writeFileSync(fTur, [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-12-30T02:00:00Z', payload: { creator_account_id: uuid } }),
  JSON.stringify({ type: 'turn_context', timestamp: '2026-12-30T02:00:01Z', payload: { model: 'gpt-6.2-sol' } }),
  // Leading unpaired TC (no TUR): inherited tot=1,282,018, last=62,620 -> counts 62,620
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-30T02:01:00Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 1280000, cached_input_tokens: 1000000, output_tokens: 2018, total_tokens: 1282018 },
     last_token_usage: { input_tokens: 62000, cached_input_tokens: 50000, output_tokens: 620, total_tokens: 62620 }
    },
    rate_limits: rl5h(10)
   }
  }),
  // Extra compaction TUR without its own TC increment -> counts 15,000
  JSON.stringify({
   type: 'token_usage_record', timestamp: '2026-12-30T02:02:00Z',
   payload: {
    response_id: 'resp_compact_1',
    usage: { input_tokens: 14500, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 500, total_tokens: 15000 }
   }
  }),
  // Duplicate response_id must be ignored -> 0
  JSON.stringify({
   type: 'token_usage_record', timestamp: '2026-12-30T02:02:01Z',
   payload: {
    response_id: 'resp_compact_1',
    usage: { input_tokens: 14500, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 500, total_tokens: 15000 }
   }
  }),
  // Main turn TUR (its paired TC will arrive on the NEXT incremental scan!) -> counts 64,164
  JSON.stringify({
   type: 'token_usage_record', timestamp: '2026-12-30T02:03:00Z',
   payload: {
    response_id: 'resp_turn_2',
    usage: { input_tokens: 64000, cached_input_tokens: 60000, cache_write_input_tokens: 0, output_tokens: 164, total_tokens: 64164 }
   }
  })
 ].join('\n') + '\n');

 const env = makeIsolatedEnv(home);
 const d1 = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs, timeZone: 'Asia/Shanghai' });
 // 121,598 + 199,138 + 5,641 + 12,000 = 338,377
 assert.equal(d1.dailyByDate.get('2026-12-27')[acctKey].tokens, 338377);
 // 62,620 + 15,000 + 64,164 = 141,784
 assert.equal(d1.dailyByDate.get('2026-12-30')[acctKey].tokens, 141784);

 // Now append the paired TC for resp_turn_2 (carrying rate_limits) + a duplicate resp_turn_2 across incremental resume!
 qw.resetMemoryCaches(stateDir);
 fs.appendFileSync(fTur, [
  JSON.stringify({
   type: 'event_msg', timestamp: '2026-12-30T02:03:00.050Z',
   payload: {
    type: 'token_count',
    info: {
     total_token_usage: { input_tokens: 1344000, cached_input_tokens: 1060000, output_tokens: 2182, total_tokens: 1346182 },
     last_token_usage: { input_tokens: 64000, cached_input_tokens: 60000, output_tokens: 164, total_tokens: 64164 }
    },
    rate_limits: rl5h(22)
   }
  }),
  JSON.stringify({
   type: 'token_usage_record', timestamp: '2026-12-30T02:03:01Z',
   payload: {
    response_id: 'resp_turn_2',
    usage: { input_tokens: 64000, cached_input_tokens: 60000, cache_write_input_tokens: 0, output_tokens: 164, total_tokens: 64164 }
   }
  })
 ].join('\n') + '\n');
 fs.utimesSync(fTur, nowSec + 10, nowSec + 10);

 const d2 = qw.collectCodexAccountDaily({ homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 10_000, timeZone: 'Asia/Shanghai' });
 assert.equal(d2.dailyByDate.get('2026-12-30')[acctKey].tokens, 141784, 'paired TC + duplicate TUR across incremental resume must not double-count');

 const w2 = qw.scanCodexQuotaWindows({ homeDir: home, codexHome, stateDir, env, nowMs: nowMs + 10_000, timeZone: 'Asia/Shanghai' });
 const win5h = w2.windows.find((w) => w.accountKey === acctKey && w.kind === '5h');
 assert.ok(win5h);
 assert.equal(win5h.tokens, 141784, 'quota window must credit leading TC + pending compaction TUR + paired turn TUR');
 assert.equal(win5h.pts.at(-1)[1], 220);
});

test('AGY flat idle and 100%-exhausted pools advance observedAtSec without flat point bloat, emit 4h freshness delta, and ignore log429 advancement', async (t) => {
 const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qw-agy-flat-obs-')));
 const stateDir = path.join(home, 'state');
 t.after(() => {
  qw.resetMemoryCaches(stateDir);
  agy.resetMemoryCaches(stateDir);
  fs.rmSync(home, { recursive: true, force: true });
 });

 const email = 'flat.pool@example.com';
 const acctKey = qw.agyAccountKey(email);
 const oauthDir = path.join(home, '.gemini', 'antigravity-cli');
 const logDir = path.join(oauthDir, 'log');
 fs.mkdirSync(logDir, { recursive: true });
 fs.writeFileSync(path.join(oauthDir, 'antigravity-oauth-token'), JSON.stringify({
  token: { access_token: 'tok-flat-test', refresh_token: 'ref-flat-test', expiry: '2026-12-26T00:00:00Z' },
  id_token_email: email
 }));

 const start7dSec = Math.floor(Date.UTC(2026, 11, 25, 0, 0, 0) / 1000);
 const reset7dSec = start7dSec + 7 * 86400;
 // Start at dt = 1h inside the 7d window (bucket 0 of 4h freshness window)
 const t0Sec = start7dSec + 3600;
 const env = makeIsolatedEnv(home);

 const mockOauthMod = {
  _officialOAuthClient: () => ({ clientId: 'cid', clientSecret: 'csec' }),
  async fetchRemoteSnapshot(account) {
   return {
    accountEmail: account.accountEmail,
    accountPlan: 'Google AI Ultra 20x',
    windows: [
     // Idle non-zero flat pool (u=27, rem=97.3%)
     { kind: 'weekly', name: 'Claude/GPT Weekly', remainingFraction: 0.973, resetTime: new Date(reset7dSec * 1000).toISOString() },
     // Exhausted 100% pool (u=1000, rem=0%)
     { kind: 'weekly', name: 'Gemini Weekly', remainingFraction: 0, resetTime: new Date(reset7dSec * 1000).toISOString() }
    ]
   };
  }
 };
 const nullProbeMod = { async probe() { return null; } };

 // Tick 1 (t0 = start + 1h): initial observation recorded
 const acked = new Map();
 const p1 = await qw.collectQuotaWindowsPayload({
  homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai',
  nowMs: t0Sec * 1000, oauthMod: mockOauthMod, probeMod: nullProbeMod, collectWindowHashes: acked
 });
 assert.ok(p1);
 const cl1 = p1.windows.find((w) => w.accountKey === acctKey && w.pool === 'claude_gpt' && w.kind === '7d');
 const gem1 = p1.windows.find((w) => w.accountKey === acctKey && w.pool === 'gemini' && w.kind === '7d');
 assert.equal(cl1.observedAtSec, t0Sec);
 assert.equal(gem1.observedAtSec, t0Sec);
 assert.deepEqual(cl1.pts, [[60, 27]]);
 assert.deepEqual(gem1.pts, [[60, 1000]]);

 // Tick 2 (t1 = start + 2h, still inside same 4h bucket): observedAtSec advances on disk, curve stays 1 point, delta returns null (idle heartbeat preserved)
 const t1Sec = t0Sec + 3600;
 const p2 = await qw.collectQuotaWindowsPayload({
  homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai',
  nowMs: t1Sec * 1000, oauthMod: mockOauthMod, probeMod: nullProbeMod, ackedWindowHashes: acked
 });
 assert.equal(p2, null, 'same 4h freshness bucket must preserve idle heartbeat');
 const stateAfterT1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'quota-windows-state.json'), 'utf8'));
 const clState1 = stateAfterT1.windows.find((w) => w.pool === 'claude_gpt' && w.kind === '7d');
 const gemState1 = stateAfterT1.windows.find((w) => w.pool === 'gemini' && w.kind === '7d');
 assert.equal(clState1.observedAtSec, t1Sec, 'flat idle pool must advance observedAtSec locally');
 assert.equal(gemState1.observedAtSec, t1Sec, '100%-exhausted pool must advance observedAtSec locally');
 assert.deepEqual(clState1.pts, [[60, 27]], 'no redundant flat curve points appended');
 assert.deepEqual(gemState1.pts, [[60, 1000]], 'no redundant exhausted curve points appended');
 assert.equal(clState1.pendingFlatDtMin, 120);

 // Tick 3 (t2 = start + 5h, crosses 4h freshness bucket): emits freshness delta with updated observedAtSec and still 1 point!
 const t2Sec = start7dSec + 5 * 3600;
 const acked3 = new Map(acked);
 const p3 = await qw.collectQuotaWindowsPayload({
  homeDir: home, stateDir, env, platform: 'linux', timeZone: 'Asia/Shanghai',
  nowMs: t2Sec * 1000, oauthMod: mockOauthMod, probeMod: nullProbeMod,
  ackedWindowHashes: acked, collectWindowHashes: acked3
 });
 assert.ok(p3, 'crossing 4h freshness bucket must emit delta so server last_observed_sec stays fresh');
 assert.equal(p3.windows.length, 2);
 const cl3 = p3.windows.find((w) => w.pool === 'claude_gpt' && w.kind === '7d');
 const gem3 = p3.windows.find((w) => w.pool === 'gemini' && w.kind === '7d');
 assert.equal(cl3.observedAtSec, t2Sec);
 assert.equal(gem3.observedAtSec, t2Sec);
 assert.deepEqual(cl3.pts, [[60, 27]]);
 assert.deepEqual(gem3.pts, [[60, 1000]]);

 // Tick 4 (t3 = start + 7h): a newer log429 anchor on the exhausted Gemini 7d pool must NOT falsely advance observedAtSec
 const t3Sec = start7dSec + 7 * 3600;
 const logTs = new Date(t3Sec * 1000);
 const pad2 = (n) => String(n).padStart(2, '0');
 const glogTs = `${pad2(logTs.getUTCMonth() + 1)}${pad2(logTs.getUTCDate())} ${pad2(logTs.getUTCHours())}:${pad2(logTs.getUTCMinutes())}:${pad2(logTs.getUTCSeconds())}.000`;
 const logFile = path.join(logDir, 'cli-20261225_070000.log');
 const remainH = Math.round((reset7dSec - t3Sec) / 3600);
 fs.writeFileSync(logFile, [
  `I${glogTs} 1 auth.go:1] applyAuthResult: email=${email}`,
  `E${glogTs} 1 err.go:1] transport error (ResourceExhausted, HTTP 429): Gemini model quota reached. Resets in ${remainH}h0m0s.`
 ].join('\n') + '\n');
 qw.resetMemoryCaches(stateDir);
 await qw.collectQuotaWindowsPayload({
  homeDir: home, stateDir, env: { ...env, TZ: 'UTC' }, platform: 'linux', timeZone: 'UTC',
  nowMs: t3Sec * 1000, skipLiveProbes: true
 });
 const stateAfterLog = JSON.parse(fs.readFileSync(path.join(stateDir, 'quota-windows-state.json'), 'utf8'));
 assert.equal(stateAfterLog.log429Cache[fs.realpathSync(logFile)]?.anchors?.length, 1, 'sanity check: log429 anchor was parsed');
 const gemAfterLog = stateAfterLog.windows.find((w) => w.pool === 'gemini' && w.kind === '7d');
 assert.equal(gemAfterLog.observedAtSec, t2Sec, 'log429 anchor must NOT falsely advance observedAtSec on an already-exhausted pool');
});
