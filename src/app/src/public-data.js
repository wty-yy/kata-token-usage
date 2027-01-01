'use strict';

const crypto = require('node:crypto');
const { isPeriodExpired } = require('../vendor/token-monitor/src/shared/usage');
const { staleAfterMsForSyncUpload } = require('../vendor/token-monitor/src/shared/syncUploadInterval');

const PERIODS = ['today', 'month', 'allTime'];
const COUNTERS = ['totalTokens', 'costUsd', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'unclassifiedTokens', 'unpricedTokens'];
const MAPS = ['clients', 'clientCosts', 'models', 'modelCosts', 'modelCacheReads', 'modelCacheWrites', 'modelOutputs', 'modelUnclassifiedTokens'];
const ACCOUNT_KEY_RE = /^(?:agy|codex)_[0-9a-f]{12}$/;
const QUOTA_ACCOUNT_KEY_RE = /^(?:agy|codex)_[0-9a-f]{12}$/;
const STORED_ACCOUNT_KEY_RE = /^(?:(?:agy|codex)_[0-9a-f]{12}|unattributed)$/;
const QUOTA_PROVIDERS = new Set(['antigravity', 'codex']);
const QUOTA_WINDOW_KINDS = new Set(['5h', '7d']);
const QUOTA_SOURCES = new Set(['oauth', 'rpc', 'cli', 'log429', 'codex_jsonl']);
const QUOTA_SOURCE_RANK = Object.freeze({
  log429: 1,
  cli: 2,
  codex_jsonl: 3,
  rpc: 4,
  oauth: 5
});
const QUOTA_POOL_RE = /^[a-z0-9_-]{1,32}$/;
const GROUP_ID_RE = /^[a-z0-9-]{1,40}$/;
const CLIENT_VERSION_RE = /^[0-9a-f]{16,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
const MASKED_EMAIL_FULL_RE = /^[a-z0-9._%+-]{0,2}\*{3}[a-z0-9._%+-]{0,2}@[a-z0-9.-]+\.[a-z]{2,}$/;
const MASKED_EMAIL_LEGACY_RE = /^[a-z0-9._%+-]{1,2}\*{3}[a-z0-9._%+-]{0,2}@[a-z0-9.-]*\*{3}$/;
const EXPIRED_PERIOD_INPUT = Object.freeze({ capabilities: { tokenComponents: true } });
const DEFAULT_STALE_AFTER_MS = 2 * 60 * 60 * 1000;
const MID_CYCLE_DROP_MIN_TENTHS = 50;
const MID_CYCLE_ZERO_DROP_MIN_PREV = 20;
const MONTH_FORMATTERS = new Map();

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function roundCost(value) {
  const n = number(value);
  return n === 0 ? 0 : Math.round(n * 10000) / 10000;
}

function providerForAccountKey(id) {
  return typeof id === 'string' && id.startsWith('codex_') ? 'codex' : 'antigravity';
}

function cleanLabel(value, maxLen = 80) {
  return Array.from(String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim()).slice(0, maxLen).join('');
}

function isGenericUltraPlan(raw) {
  return /^(?:google\s+ai\s+)?ultra$/i.test(String(raw || '').trim());
}

function isSpecificUltraPlan(raw) {
  return /^(?:google\s+ai\s+)?ultra[\s(_-]*(?:5x|x5|20x|x20|lite)\)?$/i.test(String(raw || '').trim());
}

function isUltraPlanDowngrade(existingPlan, incomingPlan) {
  return isSpecificUltraPlan(existingPlan) && isGenericUltraPlan(incomingPlan);
}

function isUltraPlanUpgrade(existingPlan, incomingPlan) {
  return isGenericUltraPlan(existingPlan) && isSpecificUltraPlan(incomingPlan);
}

function parseEpochSec(value) {
  if (typeof value !== 'string') return NaN;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !ISO_TS_RE.test(trimmed)) return NaN;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : NaN;
}

function isFullDomainMaskedHint(value) {
  if (typeof value !== 'string' || !value || value.length > 80) return false;
  if (!MASKED_EMAIL_FULL_RE.test(value)) return false;
  const domain = value.slice(value.indexOf('@') + 1);
  return !domain.startsWith('.') && !domain.includes('..');
}

function sanitizeMaskedEmailHint(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toLowerCase();
  if (!cleaned || cleaned.length > 80) return '';
  if (isFullDomainMaskedHint(cleaned)) return cleaned;
  if (MASKED_EMAIL_LEGACY_RE.test(cleaned)) return cleaned;
  return '';
}

function maskedHintLocalScores(hint) {
  const at = hint.indexOf('@');
  if (at <= 0) return [0, 0];
  const local = hint.slice(0, at);
  const stars = local.indexOf('***');
  if (stars < 0) return [0, 0];
  return [stars, local.length - 3];
}

function mergeMaskedEmailHint(incoming, existing) {
  const next = sanitizeMaskedEmailHint(incoming);
  const prev = sanitizeMaskedEmailHint(existing);
  if (!next) return prev;
  if (!prev) return next;
  const nextFull = isFullDomainMaskedHint(next);
  const prevFull = isFullDomainMaskedHint(prev);
  if (prevFull && !nextFull) return prev;
  if (nextFull && prevFull) {
    const [nextPre, nextTot] = maskedHintLocalScores(next);
    const [prevPre, prevTot] = maskedHintLocalScores(prev);
    if (prevPre > nextPre || (prevPre === nextPre && prevTot > nextTot)) return prev;
  }
  return next;
}

function sortAccountIdsByPriority(ids, configured = {}, privateMeta = {}) {
  const configuredOrder = new Map();
  let orderIdx = 0;
  for (const key of Object.keys(configured || {})) {
    if (!configuredOrder.has(key)) configuredOrder.set(key, orderIdx++);
  }
  return [...ids].sort((a, b) => {
    const oa = configuredOrder.get(a);
    const ob = configuredOrder.get(b);
    if (oa !== undefined && ob !== undefined) return oa - ob;
    if (oa !== undefined) return -1;
    if (ob !== undefined) return 1;
    const fa = privateMeta?.[a]?.firstSeen || '';
    const fb = privateMeta?.[b]?.firstSeen || '';
    if (fa && fb && fa !== fb) return fa.localeCompare(fb);
    if (fa && !fb) return -1;
    if (!fa && fb) return 1;
    return a.localeCompare(b);
  });
}

function numericMap(value) {
  const out = Object.create(null);
  if (!value || typeof value !== 'object') return out;
  for (const key of Object.keys(value)) {
    const count = value[key];
    if (typeof count === 'number' && Number.isFinite(count)) {
      out[key.slice(0, 160)] = Math.max(0, count);
    }
  }
  return out;
}

function publicPeriod(value = {}) {
  const out = {
    componentsAvailable: value.capabilities?.tokenComponents === true
  };
  for (const key of COUNTERS) out[key] = number(value[key]);
  for (const key of MAPS) out[key] = numericMap(value[key]);
  return out;
}

function publicDeviceId(userId, deviceId) {
  return crypto.createHash('sha256').update(`${userId}:${deviceId}`).digest('hex').slice(0, 16);
}

function nextDeviceExpiryAt(record, effectiveUpdatedAt, staleAfterMs = DEFAULT_STALE_AFTER_MS, now = Date.now()) {
  let next = Infinity;
  const lastSeenMs = Date.parse(effectiveUpdatedAt || 0);
  const deviceStaleAfterMs = staleAfterMsForSyncUpload(record?.syncUploadIntervalMs, staleAfterMs);
  if (Number.isFinite(lastSeenMs) && deviceStaleAfterMs > 0) {
    const staleAt = lastSeenMs + deviceStaleAfterMs + 1;
    if (staleAt > now && staleAt < next) next = staleAt;
  }
  for (const periodName of ['today', 'month']) {
    if (isPeriodExpired(record, periodName, now)) continue;
    const endsAt = record?.periodWindows?.[periodName]?.endsAt;
    if (endsAt) {
      const endMs = Date.parse(endsAt);
      if (Number.isFinite(endMs) && endMs > now && endMs < next) next = endMs;
      continue;
    }
    const nowDate = new Date(now);
    const boundary = periodName === 'today'
      ? Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() + 1)
      : Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1);
    if (boundary > now && boundary < next) next = boundary;
  }
  return next;
}

function combinePeriods(values) {
  const result = publicPeriod();
  result.componentsAvailable = values.every((value) => value.componentsAvailable);
  for (const value of values) {
    for (const key of COUNTERS) result[key] += number(value[key]);
    for (const key of MAPS) {
      const dst = result[key];
      const src = value[key];
      if (!src) continue;
      for (const label of Object.keys(src)) {
        dst[label] = (dst[label] || 0) + src[label];
      }
    }
  }
  return result;
}

function publicUser(user, hub, deviceName = () => '', deviceHistory = () => undefined, deviceAccountHistory = () => undefined, options = {}) {
  const now = options.now ?? Date.now();
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const heartbeats = options.heartbeats;
  const clientVersion = options.clientVersion;
  const onDeviceExpiry = typeof options.onDeviceExpiry === 'function' ? options.onDeviceExpiry : null;
  const records = hub.getDevices().sort((a, b) => String(a.deviceId || '').localeCompare(String(b.deviceId || '')));
  const devices = records.map((record, index) => {
    const hbAt = typeof heartbeats === 'function'
      ? heartbeats(record.deviceId)
      : heartbeats?.get?.(record.deviceId);
    const updatedAt = hbAt || record.receivedAt || record.updatedAt || null;
    const lastSeenMs = Date.parse(updatedAt || 0);
    const ageMs = now - lastSeenMs;
    const deviceStaleAfterMs = staleAfterMsForSyncUpload(record.syncUploadIntervalMs, staleAfterMs);
    const stale = Number.isFinite(ageMs) && deviceStaleAfterMs > 0 ? ageMs > deviceStaleAfterMs : false;
    if (onDeviceExpiry) onDeviceExpiry(nextDeviceExpiryAt(record, updatedAt, staleAfterMs, now));

    const periods = {};
    for (const period of PERIODS) {
      const expired = isPeriodExpired(record, period, now);
      const source = expired ? EXPIRED_PERIOD_INPUT : (record.periods?.[period] || record[period] || EXPIRED_PERIOD_INPUT);
      periods[period] = publicPeriod(source);
    }

    const acctHist = deviceAccountHistory(record.deviceId);
    const rawClientVersion = typeof clientVersion === 'function'
      ? clientVersion(record.deviceId)
      : clientVersion?.get?.(record.deviceId);
    const cleanClientVersion = typeof rawClientVersion === 'string' && CLIENT_VERSION_RE.test(rawClientVersion)
      ? rawClientVersion
      : '';
    let activeDays = 0;
    for (const day of record.history?.daily || []) {
      if (day.tokens > 0) activeDays += 1;
    }

    return {
      id: publicDeviceId(user.id, record.deviceId),
      name: user.devices?.[record.deviceId] || deviceName(record.deviceId) || `设备 ${String(index + 1).padStart(2, '0')}`,
      platform: String(record.platform || 'unknown').slice(0, 40),
      updatedAt,
      stale,
      historyAvailable: record?.historyAvailable === true,
      activeDays,
      ...(cleanClientVersion ? { clientVersion: cleanClientVersion } : {}),
      history: deviceHistory(record.deviceId),
      ...(acctHist && Object.keys(acctHist).length > 0 ? { accountHistory: acctHist } : {}),
      periods
    };
  });

  const userPeriods = {};
  for (const period of PERIODS) {
    userPeriods[period] = combinePeriods(devices.map((device) => device.periods[period]));
  }

  return {
    id: user.id,
    name: user.name,
    periods: userPeriods,
    devices
  };
}

function breakdownMap(value, tokenComponentsAvailable = false) {
  const out = Object.create(null);
  if (!value || typeof value !== 'object') return out;
  for (const name of Object.keys(value)) {
    const counters = value[name];
    out[name.slice(0, 160)] = {
      tokens: number(counters?.tokens),
      cost: number(counters?.cost),
      cacheReadTokens: number(counters?.cacheReadTokens),
      cacheWriteTokens: number(counters?.cacheWriteTokens),
      outputTokens: number(counters?.outputTokens),
      unclassifiedTokens: typeof counters?.unclassifiedTokens === 'number'
        ? number(counters.unclassifiedTokens)
        : tokenComponentsAvailable === true
          ? 0
          : Math.max(0, number(counters?.tokens) - number(counters?.cacheReadTokens) - number(counters?.cacheWriteTokens) - number(counters?.outputTokens))
    };
  }
  return out;
}

function historyRow(row, key = 'date') {
  const re = key === 'date' ? DATE_RE : MONTH_RE;
  if (!row || !re.test(row[key])) return null;
  const available = row.tokenComponentsAvailable === true;
  return {
    [key]: row[key],
    tokens: number(row.tokens),
    cost: number(row.cost),
    unpricedTokens: number(row.unpricedTokens),
    messages: number(row.messages),
    cacheReadTokens: number(row.cacheReadTokens),
    cacheWriteTokens: number(row.cacheWriteTokens),
    outputTokens: number(row.outputTokens),
    unclassifiedTokens: typeof row.unclassifiedTokens === 'number'
      ? number(row.unclassifiedTokens)
      : available
        ? 0
        : Math.max(0, number(row.tokens) - number(row.cacheReadTokens) - number(row.cacheWriteTokens) - number(row.outputTokens)),
    perClient: breakdownMap(row.perClient, available),
    perModel: breakdownMap(row.perModel, available)
  };
}

function accountHistoryRow(row, key = 'date') {
  const re = key === 'date' ? DATE_RE : MONTH_RE;
  if (!row || !re.test(row[key])) return null;
  return {
    [key]: row[key],
    tokens: number(row.tokens),
    cost: number(row.cost),
    messages: number(row.messages),
    cacheReadTokens: number(row.cacheReadTokens),
    cacheWriteTokens: number(row.cacheWriteTokens),
    outputTokens: number(row.outputTokens),
    unclassifiedTokens: typeof row.unclassifiedTokens === 'number' ? number(row.unclassifiedTokens) : 0,
    perModel: breakdownMap(row.perModel, true)
  };
}

function roundCostMap(map) {
  const out = Object.create(null);
  if (!map || typeof map !== 'object') return out;
  for (const key of Object.keys(map)) {
    out[key] = roundCost(map[key]);
  }
  return out;
}

function projectPeriod(period) {
  if (!period) return period;
  return {
    ...period,
    costUsd: roundCost(period.costUsd),
    clientCosts: roundCostMap(period.clientCosts),
    modelCosts: roundCostMap(period.modelCosts)
  };
}

function projectPeriodsMap(periods) {
  const out = {};
  for (const p of PERIODS) {
    if (periods?.[p]) out[p] = projectPeriod(periods[p]);
  }
  return out;
}

function projectBreakdownEntry(entry, omitZeroUnclassified) {
  const tokens = number(entry?.tokens);
  const out = { tokens };
  const cost = roundCost(entry?.cost);
  if (cost !== 0) out.cost = cost;
  const cr = number(entry?.cacheReadTokens);
  if (cr !== 0) out.cacheReadTokens = cr;
  const cw = number(entry?.cacheWriteTokens);
  if (cw !== 0) out.cacheWriteTokens = cw;
  const output = number(entry?.outputTokens);
  if (output !== 0) out.outputTokens = output;
  const uncl = typeof entry?.unclassifiedTokens === 'number' ? number(entry.unclassifiedTokens) : tokens;
  if (!omitZeroUnclassified || uncl !== 0) out.unclassifiedTokens = uncl;
  return out;
}

function projectBreakdownMap(map, omitZeroUnclassified) {
  const out = Object.create(null);
  if (!map || typeof map !== 'object') return out;
  for (const name of Object.keys(map)) {
    out[name] = projectBreakdownEntry(map[name], omitZeroUnclassified);
  }
  return out;
}

function projectHistoryRow(row, key, omitZeroUnclassified) {
  const tokens = number(row?.tokens);
  const out = { [key]: row[key], tokens };
  const cost = roundCost(row?.cost);
  if (cost !== 0) out.cost = cost;
  const unpriced = number(row?.unpricedTokens);
  if (unpriced !== 0) out.unpricedTokens = unpriced;
  const messages = number(row?.messages);
  if (messages !== 0) out.messages = messages;
  const cr = number(row?.cacheReadTokens);
  if (cr !== 0) out.cacheReadTokens = cr;
  const cw = number(row?.cacheWriteTokens);
  if (cw !== 0) out.cacheWriteTokens = cw;
  const output = number(row?.outputTokens);
  if (output !== 0) out.outputTokens = output;
  const uncl = typeof row?.unclassifiedTokens === 'number' ? number(row.unclassifiedTokens) : tokens;
  if (!omitZeroUnclassified || uncl !== 0) out.unclassifiedTokens = uncl;
  const perClient = projectBreakdownMap(row?.perClient, omitZeroUnclassified);
  if (!omitZeroUnclassified || Object.keys(perClient).length > 0) out.perClient = perClient;
  const perModel = projectBreakdownMap(row?.perModel, omitZeroUnclassified);
  if (!omitZeroUnclassified || Object.keys(perModel).length > 0) out.perModel = perModel;
  return out;
}

function projectAccountRow(row, key, omitZeroUnclassified) {
  const tokens = number(row?.tokens);
  const out = { [key]: row[key], tokens };
  const cost = roundCost(row?.cost);
  if (cost !== 0) out.cost = cost;
  const messages = number(row?.messages);
  if (messages !== 0) out.messages = messages;
  const cr = number(row?.cacheReadTokens);
  if (cr !== 0) out.cacheReadTokens = cr;
  const cw = number(row?.cacheWriteTokens);
  if (cw !== 0) out.cacheWriteTokens = cw;
  const output = number(row?.outputTokens);
  if (output !== 0) out.outputTokens = output;
  const uncl = typeof row?.unclassifiedTokens === 'number' ? number(row.unclassifiedTokens) : 0;
  if (!omitZeroUnclassified || uncl !== 0) out.unclassifiedTokens = uncl;
  const perModel = projectBreakdownMap(row?.perModel, omitZeroUnclassified);
  if (!omitZeroUnclassified || Object.keys(perModel).length > 0) out.perModel = perModel;
  return out;
}

function projectAccountMap(acctMap, key, omitZeroUnclassified) {
  const out = {};
  for (const [acctKey, rows] of Object.entries(acctMap || {})) {
    out[acctKey] = (rows || []).map((row) => projectAccountRow(row, key, omitZeroUnclassified));
  }
  return out;
}

function projectPublicStats(snapshot, schemaVersion = 1) {
  const v2 = Number(schemaVersion) === 2;
  const users = (snapshot.users || []).map((user) => ({
    id: user.id,
    name: user.name,
    periods: projectPeriodsMap(user.periods),
    devices: (user.devices || []).map((dev) => {
      const devHistory = {
        daily: (dev.history?.daily || []).map((row) => projectHistoryRow(row, 'date', v2)),
        ...(!v2 ? { monthly: (dev.history?.monthly || []).map((row) => projectHistoryRow(row, 'month', false)) } : {})
      };
      const devClientVersion = typeof dev.clientVersion === 'string' && CLIENT_VERSION_RE.test(dev.clientVersion)
        ? dev.clientVersion
        : '';
      const projected = {
        id: dev.id,
        name: dev.name,
        platform: dev.platform,
        updatedAt: dev.updatedAt,
        stale: dev.stale,
        historyAvailable: dev.historyAvailable,
        activeDays: dev.activeDays,
        ...(devClientVersion ? { clientVersion: devClientVersion } : {}),
        history: devHistory,
        periods: projectPeriodsMap(dev.periods)
      };
      if (dev.accountHistory && Object.keys(dev.accountHistory).length > 0) {
        projected.accountHistory = projectAccountMap(dev.accountHistory, 'month', v2);
      }
      return projected;
    })
  }));

  const history = {};
  for (const [uid, entry] of Object.entries(snapshot.history || {})) {
    const acctDaily = entry?.accounts?.daily;
    const hasAcctDaily = acctDaily && Object.keys(acctDaily).length > 0;
    history[uid] = {
      ...(!v2 ? { daily: (entry?.daily || []).map((row) => projectHistoryRow(row, 'date', false)) } : {}),
      ...(hasAcctDaily ? { accounts: { daily: projectAccountMap(acctDaily, 'date', v2) } } : {})
    };
  }

  const latestClientVersion = typeof snapshot.latestClientVersion === 'string' && CLIENT_VERSION_RE.test(snapshot.latestClientVersion)
    ? snapshot.latestClientVersion
    : '';
  const hasQuotaWindows = Boolean(
    snapshot.quotaWindows
    && Array.isArray(snapshot.quotaWindows.series)
    && snapshot.quotaWindows.series.length > 0
  );

  if (v2) {
    return {
      schemaVersion: 2,
      generatedAt: snapshot.generatedAt,
      timeZone: snapshot.timeZone,
      ...(latestClientVersion ? { latestClientVersion } : {}),
      users,
      accounts: snapshot.accounts,
      groups: snapshot.groups,
      history,
      ...(hasQuotaWindows ? { quotaWindows: snapshot.quotaWindows } : {})
    };
  }
  return {
    generatedAt: snapshot.generatedAt,
    timeZone: snapshot.timeZone,
    ...(latestClientVersion ? { latestClientVersion } : {}),
    users,
    accounts: snapshot.accounts,
    groups: snapshot.groups,
    periods: projectPeriodsMap(snapshot.periods),
    history,
    ...(hasQuotaWindows ? { quotaWindows: snapshot.quotaWindows } : {})
  };
}

function isMidCycleQuotaDrop(prevUsed, nextUsed) {
  return Number.isFinite(prevUsed)
    && Number.isFinite(nextUsed)
    && nextUsed < prevUsed
    && ((nextUsed === 0 && prevUsed >= MID_CYCLE_ZERO_DROP_MIN_PREV)
      || (prevUsed - nextUsed) >= MID_CYCLE_DROP_MIN_TENTHS);
}

function thinQuotaPoints(pts, maxPts, refillDtMin = null) {
  if (!Array.isArray(pts) || pts.length <= maxPts) {
    return Array.isArray(pts) ? pts.slice() : [];
  }
  if (maxPts <= 0) return [];
  if (maxPts === 1) return [pts[pts.length - 1]];
  if (typeof refillDtMin === 'number' && Number.isFinite(refillDtMin)) {
    const splitDt = Math.max(0, Math.round(refillDtMin));
    const pre = [];
    const post = [];
    for (let i = 0; i < pts.length; i++) {
      if (Array.isArray(pts[i]) && pts[i][0] < splitDt) pre.push(pts[i]);
      else post.push(pts[i]);
    }
    if (pre.length > 0 && post.length > 0) {
      if (maxPts === 2) {
        return post.length >= 2
          ? [post[0], post[post.length - 1]]
          : [pre[pre.length - 1], post[0]];
      }
      const total = pre.length + post.length;
      const minPre = 1;
      const minPost = Math.min(post.length, 2);
      let postBudget = Math.round((post.length / total) * maxPts);
      postBudget = Math.max(minPost, Math.min(post.length, maxPts - minPre, postBudget));
      let preBudget = maxPts - postBudget;
      if (preBudget > pre.length) {
        preBudget = pre.length;
        postBudget = maxPts - preBudget;
      }
      return thinQuotaPoints(pre, preBudget).concat(thinQuotaPoints(post, postBudget));
    }
  }
  const out = new Array(maxPts);
  const lastIdx = pts.length - 1;
  const denom = maxPts - 1;
  for (let i = 0; i < maxPts; i++) {
    out[i] = pts[Math.round((i * lastIdx) / denom)];
  }
  return out;
}

function buildMonotonicQuotaSegment(dts, byDt) {
  const mono = new Array(dts.length);
  let runMax = 0;
  for (let i = 0; i < dts.length; i++) {
    const dt = dts[i];
    const u = byDt.get(dt);
    if (u > runMax) runMax = u;
    mono[i] = [dt, runMax];
  }

  const pruned = [];
  for (let i = 0; i < mono.length; i++) {
    if (i === 0 || i === mono.length - 1) {
      pruned.push(mono[i]);
      continue;
    }
    if (mono[i - 1][1] === mono[i][1] && mono[i][1] === mono[i + 1][1]) continue;
    pruned.push(mono[i]);
  }
  return pruned;
}

function mergeQuotaPoints(existingPts, incomingPts, maxPts, windowMin, incomingShiftMin = 0, existingShiftMin = 0, refillDtMin = null) {
  const maxDt = Math.max(0, Math.round(number(windowMin))) + 15;
  const byDt = new Map();
  const addPoint = (pt, shiftMin) => {
    if (!Array.isArray(pt) || pt.length !== 2) return;
    const rawDt = pt[0];
    const rawUsed = pt[1];
    if (typeof rawDt !== 'number' || !Number.isFinite(rawDt)) return;
    if (typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) return;
    const dt = Math.max(0, Math.min(maxDt, Math.round(rawDt + shiftMin)));
    const used = Math.max(0, Math.min(1000, Math.round(rawUsed)));
    const prev = byDt.get(dt);
    if (prev === undefined || used > prev) byDt.set(dt, used);
  };
  if (Array.isArray(existingPts)) {
    for (const pt of existingPts) addPoint(pt, existingShiftMin);
  }
  if (Array.isArray(incomingPts)) {
    for (const pt of incomingPts) addPoint(pt, incomingShiftMin);
  }
  if (byDt.size === 0) return [];

  const sortedDts = [...byDt.keys()].sort((a, b) => a - b);
  const hasRefill = typeof refillDtMin === 'number' && Number.isFinite(refillDtMin);
  if (!hasRefill) {
    return thinQuotaPoints(buildMonotonicQuotaSegment(sortedDts, byDt), maxPts);
  }

  const splitDt = Math.max(0, Math.min(maxDt, Math.round(refillDtMin)));
  const preDts = [];
  const postDts = [];
  for (let i = 0; i < sortedDts.length; i++) {
    if (sortedDts[i] < splitDt) preDts.push(sortedDts[i]);
    else postDts.push(sortedDts[i]);
  }
  if (preDts.length === 0) {
    return thinQuotaPoints(buildMonotonicQuotaSegment(postDts, byDt), maxPts);
  }
  if (postDts.length === 0) {
    return thinQuotaPoints(buildMonotonicQuotaSegment(preDts, byDt), maxPts);
  }
  const combined = buildMonotonicQuotaSegment(preDts, byDt).concat(buildMonotonicQuotaSegment(postDts, byDt));
  return thinQuotaPoints(combined, maxPts, splitDt);
}

function buildAccountMergeMap(groupsConfig = {}) {
  const configured = (groupsConfig && typeof groupsConfig.accounts === 'object' && groupsConfig.accounts) || {};
  const parentSet = new Set();
  for (const [rawParent, cfg] of Object.entries(configured)) {
    const parentId = String(rawParent || '').trim().toLowerCase();
    if (!ACCOUNT_KEY_RE.test(parentId) || !cfg || typeof cfg !== 'object' || !Array.isArray(cfg.members)) continue;
    const parentProv = providerForAccountKey(parentId);
    const hasValidMember = cfg.members.some((raw) => {
      const m = String(raw || '').trim().toLowerCase();
      return ACCOUNT_KEY_RE.test(m) && m !== parentId && providerForAccountKey(m) === parentProv;
    });
    if (hasValidMember) parentSet.add(parentId);
  }
  const mergeMap = new Map();
  for (const [rawParent, cfg] of Object.entries(configured)) {
    const parentId = String(rawParent || '').trim().toLowerCase();
    if (!parentSet.has(parentId)) continue;
    const parentProv = providerForAccountKey(parentId);
    for (const rawMember of cfg.members) {
      const memberId = String(rawMember || '').trim().toLowerCase();
      if (!ACCOUNT_KEY_RE.test(memberId)) continue;
      if (memberId === parentId) continue;
      if (providerForAccountKey(memberId) !== parentProv) continue;
      if (parentSet.has(memberId)) continue; // Reject chains/cycles
      if (mergeMap.has(memberId)) continue; // First configured parent wins
      mergeMap.set(memberId, parentId);
    }
  }
  return mergeMap;
}

function buildParentMembersMap(mergeMap) {
  const byParent = new Map();
  if (!(mergeMap instanceof Map)) return byParent;
  for (const [memberId, parentId] of mergeMap.entries()) {
    let list = byParent.get(parentId);
    if (!list) {
      list = [];
      byParent.set(parentId, list);
    }
    list.push(memberId);
  }
  return byParent;
}

function resolvePrivatePlanForIds(ids, privateMeta = {}) {
  let bestPlan = '';
  let bestSec = -Infinity;
  for (const cid of ids) {
    const p = cleanLabel(privateMeta?.[cid]?.plan, 40);
    if (!p) continue;
    const sec = parseEpochSec(privateMeta?.[cid]?.planUpdatedAt);
    const effSec = Number.isFinite(sec) ? sec : 0;
    if (!bestPlan || isUltraPlanUpgrade(bestPlan, p)) {
      bestPlan = p;
      bestSec = Math.max(bestSec, effSec);
    } else if (!isUltraPlanDowngrade(bestPlan, p) && effSec >= bestSec) {
      bestPlan = p;
      bestSec = effSec;
    }
  }
  return { plan: bestPlan, planSec: bestSec };
}

function mergeAccountRowBucket(bucketMap, row, key) {
  const bucket = row?.[key];
  if (!bucket) return;
  let current = bucketMap[bucket];
  if (!current) {
    current = {
      [key]: bucket,
      tokens: 0,
      cost: 0,
      messages: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      unclassifiedTokens: 0,
      perModel: Object.create(null)
    };
    bucketMap[bucket] = current;
  }
  current.tokens += number(row.tokens);
  current.cost += number(row.cost);
  current.messages += number(row.messages);
  current.cacheReadTokens += number(row.cacheReadTokens);
  current.cacheWriteTokens += number(row.cacheWriteTokens);
  current.outputTokens += number(row.outputTokens);
  current.unclassifiedTokens += number(row.unclassifiedTokens);
  if (row.perModel && typeof row.perModel === 'object') {
    for (const model of Object.keys(row.perModel)) {
      const stats = row.perModel[model];
      if (!stats || typeof stats !== 'object') continue;
      let dst = current.perModel[model];
      if (!dst) {
        dst = { tokens: 0, cost: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0 };
        current.perModel[model] = dst;
      }
      dst.tokens += number(stats.tokens);
      dst.cost += number(stats.cost);
      dst.cacheReadTokens += number(stats.cacheReadTokens);
      dst.cacheWriteTokens += number(stats.cacheWriteTokens);
      dst.outputTokens += number(stats.outputTokens);
      dst.unclassifiedTokens += number(stats.unclassifiedTokens);
    }
  }
}

function remapAccountHistoryMap(acctMap, mergeMap, key = 'month') {
  if (!acctMap || typeof acctMap !== 'object' || !(mergeMap instanceof Map) || mergeMap.size === 0) {
    return acctMap || {};
  }
  let needsRemap = false;
  for (const acctKey of Object.keys(acctMap)) {
    if (mergeMap.has(acctKey)) {
      needsRemap = true;
      break;
    }
  }
  if (!needsRemap) return acctMap;

  const grouped = Object.create(null);
  for (const [acctKey, rows] of Object.entries(acctMap)) {
    const canonical = mergeMap.get(acctKey) || acctKey;
    let lists = grouped[canonical];
    if (!lists) {
      lists = [];
      grouped[canonical] = lists;
    }
    if (Array.isArray(rows) && rows.length > 0) lists.push(rows);
  }

  const out = {};
  for (const canonical of Object.keys(grouped)) {
    const lists = grouped[canonical];
    if (lists.length === 0) {
      out[canonical] = [];
    } else if (lists.length === 1) {
      out[canonical] = lists[0];
    } else {
      const buckets = Object.create(null);
      for (const rows of lists) {
        for (const row of rows) mergeAccountRowBucket(buckets, row, key);
      }
      out[canonical] = Object.keys(buckets).sort().map((b) => buckets[b]);
    }
  }
  return out;
}

function mergeQuotaWindowCluster(clusterRows, canonicalAccountKey, windowKind) {
  if (clusterRows.length === 1) return clusterRows[0];

  const ranked = [...clusterRows].sort((a, b) => {
    const aNon429 = a.source === 'log429' ? 0 : 1;
    const bNon429 = b.source === 'log429' ? 0 : 1;
    if (bNon429 !== aNon429) return bNon429 - aNon429;
    const aParent = a.accountKey === canonicalAccountKey ? 1 : 0;
    const bParent = b.accountKey === canonicalAccountKey ? 1 : 0;
    if (bParent !== aParent) return bParent - aParent;
    return ((b.lastObservedSec || 0) - (a.lastObservedSec || 0))
      || ((QUOTA_SOURCE_RANK[b.source] || 1) - (QUOTA_SOURCE_RANK[a.source] || 1));
  });
  const anchor = ranked[0];
  const startSec = anchor.startSec;
  const resetSec = anchor.resetSec;
  const windowMin = anchor.windowMin;
  const maxPts = windowKind === '5h' ? 20 : 36;

  let refillAtSec = 0;
  for (const r of clusterRows) {
    if (typeof r.refillAtSec === 'number' && Number.isSafeInteger(r.refillAtSec) && r.refillAtSec > 0) {
      const clamped = Math.max(startSec, Math.min(resetSec, r.refillAtSec));
      if (clamped > refillAtSec) refillAtSec = clamped;
    }
  }
  const refillDtMin = refillAtSec > 0
    ? Math.max(0, Math.round((refillAtSec - startSec) / 60))
    : null;

  const devices = {};
  for (const r of clusterRows) {
    if (!r.devices || typeof r.devices !== 'object') continue;
    for (const [dk, dev] of Object.entries(r.devices)) {
      if (!dev || typeof dev !== 'object' || typeof dev.u !== 'string' || !dev.u) continue;
      const prev = devices[dk];
      if (!prev) {
        devices[dk] = {
          u: dev.u,
          t: Math.round(number(dev.t)),
          c: number(dev.c),
          msg: Math.round(number(dev.msg)),
          at: number(dev.at)
        };
      } else {
        prev.t += Math.round(number(dev.t));
        prev.c += number(dev.c);
        prev.msg += Math.round(number(dev.msg));
        prev.at = Math.max(prev.at, number(dev.at));
      }
    }
  }

  let liveRows = clusterRows;
  if (refillAtSec > 0) {
    const postOrRefill = clusterRows.filter((r) => (r.refillAtSec || 0) > 0 || (r.lastObservedSec || 0) > refillAtSec);
    if (postOrRefill.length > 0) liveRows = postOrRefill;
  }

  let mergedPts = [];
  let lastObservedSec = 0;
  let maxUsedTenths = 0;
  let bestSource = QUOTA_SOURCES.has(anchor.source) ? anchor.source : 'oauth';
  let bestSourceObs = -1;
  let bestSourceRank = -1;

  for (const r of liveRows) {
    const shiftMin = Math.round((r.startSec - startSec) / 60);
    mergedPts = mergeQuotaPoints(mergedPts, r.pts, maxPts, windowMin, shiftMin, 0, refillDtMin);
    const obs = r.lastObservedSec || 0;
    if (obs > lastObservedSec) lastObservedSec = obs;
    maxUsedTenths = Math.max(maxUsedTenths, Math.round(number(r.maxUsedTenths)));
    const src = QUOTA_SOURCES.has(r.source) ? r.source : 'oauth';
    const rank = QUOTA_SOURCE_RANK[src] || 1;
    const isBetterSrc = (src !== 'log429' && bestSource === 'log429')
      || ((src === 'log429') === (bestSource === 'log429') && (obs > bestSourceObs || (obs === bestSourceObs && rank > bestSourceRank)));
    if (isBetterSrc) {
      bestSource = src;
      bestSourceObs = obs;
      bestSourceRank = rank;
    }
  }

  const lastPtUsed = mergedPts.length > 0 ? mergedPts[mergedPts.length - 1][1] : 0;
  maxUsedTenths = (refillAtSec > 0 && mergedPts.length > 0)
    ? lastPtUsed
    : Math.min(1000, Math.max(maxUsedTenths, lastPtUsed));

  let plan = '';
  let planObs = 0;
  for (const r of [...clusterRows].sort((a, b) => (a.lastObservedSec || 0) - (b.lastObservedSec || 0))) {
    const pl = cleanLabel(r.plan, 48);
    if (!pl) continue;
    const obs = r.lastObservedSec || 0;
    if (!isUltraPlanDowngrade(plan, pl) && (!plan || isUltraPlanUpgrade(plan, pl) || obs >= planObs)) {
      plan = pl;
      planObs = Math.max(obs, planObs);
    }
  }

  let poolLabel = cleanLabel(anchor.poolLabel, 48);
  if (!poolLabel) {
    for (const r of clusterRows) {
      const lb = cleanLabel(r.poolLabel, 48);
      if (lb) { poolLabel = lb; break; }
    }
  }

  return {
    provider: anchor.provider,
    accountKey: canonicalAccountKey,
    pool: anchor.pool,
    windowKind,
    windowKey: anchor.windowKey,
    startSec,
    resetSec,
    windowMin,
    plan,
    maxUsedTenths,
    lastObservedSec,
    refillAtSec,
    poolLabel: poolLabel || anchor.pool,
    source: bestSource,
    pts: mergedPts,
    devices
  };
}

function buildPublicQuotaWindows(rows, groupsConfig = {}, privateMeta = {}, validUserIds = null, publicAccounts = []) {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const configured = (groupsConfig && typeof groupsConfig.accounts === 'object' && groupsConfig.accounts) || {};
  const mergeMap = buildAccountMergeMap(groupsConfig);
  const membersByParent = buildParentMembersMap(mergeMap);
  const validUsers = validUserIds instanceof Set
    ? validUserIds
    : Array.isArray(validUserIds)
      ? new Set(validUserIds)
      : null;
  const existingAliasMap = new Map(
    (Array.isArray(publicAccounts) ? publicAccounts : [])
      .filter((a) => a && typeof a.id === 'string' && typeof a.alias === 'string' && a.alias)
      .map((a) => [a.id, a.alias])
  );
  const existingPlanMap = new Map(
    (Array.isArray(publicAccounts) ? publicAccounts : [])
      .filter((a) => a && typeof a.id === 'string' && typeof a.plan === 'string' && a.plan)
      .map((a) => [a.id, cleanLabel(a.plan, 40)])
  );

  const seriesMap = new Map();
  for (const row of rows) {
    if (!row || !QUOTA_PROVIDERS.has(row.provider) || !QUOTA_ACCOUNT_KEY_RE.test(row.accountKey || '')) continue;
    if (!QUOTA_POOL_RE.test(row.pool || '') || !QUOTA_WINDOW_KINDS.has(row.windowKind)) continue;
    const canonicalAccountKey = mergeMap.get(row.accountKey) || row.accountKey;
    const key = `${row.provider}\u0000${canonicalAccountKey}\u0000${row.pool}\u0000${row.windowKind}`;
    let bucket = seriesMap.get(key);
    if (!bucket) {
      bucket = {
        provider: row.provider,
        accountKey: canonicalAccountKey,
        pool: row.pool,
        windowKind: row.windowKind,
        rows: []
      };
      seriesMap.set(key, bucket);
    }
    bucket.rows.push(row);
  }

  if (seriesMap.size === 0) return null;

  const accountInfo = new Map();
  const seriesKeys = [...seriesMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const series = [];

  for (const key of seriesKeys) {
    const bucket = seriesMap.get(key);
    bucket.rows.sort((a, b) => (a.resetSec - b.resetSec) || (a.startSec - b.startSec));
    const tol = bucket.windowKind === '5h' ? 300 : 900;
    const clustered = [];
    for (const row of bucket.rows) {
      const prev = clustered[clustered.length - 1];
      if (prev && Math.abs(row.resetSec - prev.anchorResetSec) <= tol) {
        prev.rows.push(row);
      } else {
        clustered.push({ anchorResetSec: row.resetSec, rows: [row] });
      }
    }
    const mergedRows = clustered.map((c) => mergeQuotaWindowCluster(c.rows, bucket.accountKey, bucket.windowKind));
    const retained = bucket.windowKind === '5h' ? mergedRows.slice(-24) : mergedRows;
    if (retained.length === 0) continue;

    const maxPts = bucket.windowKind === '5h' ? 16 : 32;
    let latestLabel = '';
    let latestPlan = '';
    let latestPlanObs = 0;
    let latestWm = bucket.windowKind === '5h' ? 300 : 10080;
    const observerUsers = new Set();

    const windows = retained.map((row) => {
      const lb = cleanLabel(row.poolLabel, 48);
      if (lb) latestLabel = lb;
      const pl = cleanLabel(row.plan, 48);
      const obs = row.lastObservedSec || 0;
      if (pl) {
        const downgradingUltra = isUltraPlanDowngrade(latestPlan, pl);
        const upgradingUltra = isUltraPlanUpgrade(latestPlan, pl);
        if (!downgradingUltra && (!latestPlan || upgradingUltra || obs >= latestPlanObs)) {
          latestPlan = pl;
          latestPlanObs = Math.max(obs, latestPlanObs);
        }
      }
      if (typeof row.windowMin === 'number' && Number.isInteger(row.windowMin) && row.windowMin > 0) {
        latestWm = row.windowMin;
      }

      const refillAtSec = (
        typeof row.refillAtSec === 'number'
        && Number.isSafeInteger(row.refillAtSec)
        && row.refillAtSec > 0
      ) ? row.refillAtSec : 0;
      const refillDtMin = refillAtSec > 0
        ? Math.max(0, Math.round((refillAtSec - row.startSec) / 60))
        : null;
      const thinned = thinQuotaPoints(row.pts, maxPts, refillDtMin);
      const flatPts = new Array(thinned.length * 2);
      for (let i = 0; i < thinned.length; i++) {
        flatPts[i * 2] = Math.round(number(thinned[i][0]));
        flatPts[i * 2 + 1] = Math.min(1000, Math.round(number(thinned[i][1])));
      }
      const lastPtUsed = thinned.length > 0 ? flatPts[flatPts.length - 1] : 0;
      const peakUsed = (refillAtSec > 0 && thinned.length > 0)
        ? lastPtUsed
        : Math.min(1000, Math.max(Math.round(number(row.maxUsedTenths)), lastPtUsed));

      const byUser = Object.create(null);
      if (row.devices && typeof row.devices === 'object') {
        for (const dev of Object.values(row.devices)) {
          const uid = typeof dev?.u === 'string' ? dev.u : '';
          if (!uid) continue;
          if (validUsers && !validUsers.has(uid)) continue;
          observerUsers.add(uid);
          let acc = byUser[uid];
          if (!acc) {
            acc = { tokens: 0, cost: 0 };
            byUser[uid] = acc;
          }
          acc.tokens += number(dev?.t);
          acc.cost += number(dev?.c);
        }
      }

      const m = {};
      let totalTokens = 0;
      let totalCost = 0;
      for (const uid of Object.keys(byUser).sort()) {
        const ut = Math.round(byUser[uid].tokens);
        const uc = roundCost(byUser[uid].cost);
        if (ut > 0 || uc > 0) {
          m[uid] = [ut, uc];
          totalTokens += ut;
          totalCost += byUser[uid].cost;
        }
      }

      return {
        s: row.startSec,
        r: row.resetSec,
        u: peakUsed,
        o: row.lastObservedSec || 0,
        ...(refillAtSec > 0 ? { rf: refillAtSec } : {}),
        src: QUOTA_SOURCES.has(row.source) ? row.source : 'oauth',
        p: flatPts,
        t: totalTokens,
        c: roundCost(totalCost),
        m
      };
    });

    const observerUserIds = [...observerUsers].sort();

    series.push({
      pr: bucket.provider,
      a: bucket.accountKey,
      pl: bucket.pool,
      lb: latestLabel || bucket.pool,
      k: bucket.windowKind,
      wm: latestWm,
      plan: latestPlan,
      ...(observerUserIds.length > 0 ? { ou: observerUserIds } : {}),
      w: windows
    });

    const prevAcct = accountInfo.get(bucket.accountKey);
    if (!prevAcct) {
      accountInfo.set(bucket.accountKey, {
        id: bucket.accountKey,
        provider: bucket.provider,
        plan: latestPlan,
        obs: latestPlan ? latestPlanObs : 0
      });
    } else if (latestPlan) {
      const downgradingUltra = isUltraPlanDowngrade(prevAcct.plan, latestPlan);
      const upgradingUltra = isUltraPlanUpgrade(prevAcct.plan, latestPlan);
      if (!downgradingUltra && (!prevAcct.plan || upgradingUltra || latestPlanObs >= prevAcct.obs)) {
        prevAcct.plan = latestPlan;
        prevAcct.obs = Math.max(latestPlanObs, prevAcct.obs);
      }
    }
  }

  if (series.length === 0) return null;

  const sortedAccountIds = sortAccountIdsByPriority(accountInfo.keys(), configured, privateMeta);

  const usedAliases = new Set(existingAliasMap.values());
  for (const id of sortedAccountIds) {
    const rawAlias = typeof configured[id] === 'string' ? configured[id] : configured[id]?.alias;
    const configuredAlias = cleanLabel(rawAlias, 60);
    const maskedHint = sanitizeMaskedEmailHint(privateMeta?.[id]?.hint);
    const known = configuredAlias || maskedHint || existingAliasMap.get(id) || '';
    if (known) usedAliases.add(known);
  }

  let agyAutoIndex = 1;
  let codexAutoIndex = 1;
  const resolvedPlanById = new Map();
  const accounts = sortedAccountIds.map((id) => {
    const info = accountInfo.get(id);
    const rawAlias = typeof configured[id] === 'string' ? configured[id] : configured[id]?.alias;
    const configuredAlias = cleanLabel(rawAlias, 60);
    const maskedHint = sanitizeMaskedEmailHint(privateMeta?.[id]?.hint);
    let alias = configuredAlias || maskedHint || existingAliasMap.get(id) || '';
    if (!alias) {
      if (info.provider === 'codex') {
        do {
          alias = `Codex 账号 #${codexAutoIndex++}`;
        } while (usedAliases.has(alias));
      } else {
        do {
          alias = `AGY 账号 #${agyAutoIndex++}`;
        } while (usedAliases.has(alias));
      }
      usedAliases.add(alias);
    }
    const { plan: privatePlan, planSec: privatePlanSec } = resolvePrivatePlanForIds(
      [id, ...(membersByParent.get(id) || [])],
      privateMeta
    );
    const existingPlan = existingPlanMap.get(id) || '';
    let plan = info.plan || '';
    if (privatePlan) {
      if (!plan || isUltraPlanUpgrade(plan, privatePlan)) {
        plan = privatePlan;
      } else if (!isUltraPlanDowngrade(plan, privatePlan) && Number.isFinite(privatePlanSec) && privatePlanSec >= (info.obs || 0)) {
        plan = privatePlan;
      }
    }
    if (!plan || isUltraPlanUpgrade(plan, existingPlan)) {
      plan = existingPlan;
    }
    resolvedPlanById.set(id, plan);
    return {
      id,
      alias,
      provider: info.provider,
      plan
    };
  });
  for (const item of series) {
    item.plan = resolvedPlanById.get(item.a) || '';
  }

  return {
    v: 1,
    accounts,
    series
  };
}

function buildPublicAccounts(observedKeys, groupsConfig = {}, privateMeta = {}) {
  const configured = (groupsConfig && typeof groupsConfig.accounts === 'object' && groupsConfig.accounts) || {};
  const mergeMap = buildAccountMergeMap(groupsConfig);
  const membersByParent = buildParentMembersMap(mergeMap);
  const keySet = new Set();
  for (const k of observedKeys || []) {
    if (ACCOUNT_KEY_RE.test(k)) keySet.add(mergeMap.get(k) || k);
  }
  for (const k of Object.keys(configured)) {
    if (ACCOUNT_KEY_RE.test(k) && !mergeMap.has(k)) keySet.add(k);
  }

  const sorted = sortAccountIdsByPriority(keySet, configured, privateMeta);

  const usedAliases = new Set();
  for (const id of sorted) {
    const rawAlias = typeof configured[id] === 'string' ? configured[id] : configured[id]?.alias;
    const configuredAlias = cleanLabel(rawAlias, 60);
    const maskedHint = sanitizeMaskedEmailHint(privateMeta?.[id]?.hint);
    const known = configuredAlias || maskedHint || '';
    if (known) usedAliases.add(known);
  }

  let agyAutoIndex = 1;
  let codexAutoIndex = 1;
  return sorted.map((id) => {
    const provider = providerForAccountKey(id);
    const { plan } = resolvePrivatePlanForIds([id, ...(membersByParent.get(id) || [])], privateMeta);
    const rawAlias = typeof configured[id] === 'string' ? configured[id] : configured[id]?.alias;
    const configuredAlias = cleanLabel(rawAlias, 60);
    const maskedHint = sanitizeMaskedEmailHint(privateMeta?.[id]?.hint);
    let alias = configuredAlias || maskedHint || '';
    if (!alias) {
      if (provider === 'codex') {
        do {
          alias = `Codex 账号 #${codexAutoIndex++}`;
        } while (usedAliases.has(alias));
      } else {
        do {
          alias = `AGY 账号 #${agyAutoIndex++}`;
        } while (usedAliases.has(alias));
      }
      usedAliases.add(alias);
    }
    return { id, alias, provider, plan };
  });
}

function normalizeGroupsConfig(rawConfig, users = [], publicAccounts = []) {
  const rawGroups = Array.isArray(rawConfig?.groups) ? rawConfig.groups : [];
  const mergeMap = buildAccountMergeMap(rawConfig);
  const validUserIds = new Set(users.map((u) => u.id));
  const validAccountIds = new Set(publicAccounts.map((a) => a.id));
  const seenIds = new Set();
  const result = [];

  for (const raw of rawGroups) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().toLowerCase();
    const name = cleanLabel(raw.name, 60);
    if (!GROUP_ID_RE.test(id) || seenIds.has(id) || !name) continue;
    const mode = raw.mode === 'accounts' ? 'accounts' : 'users';
    if (mode === 'accounts') {
      const accounts = [...new Set((Array.isArray(raw.accounts) ? raw.accounts : [])
        .map((a) => String(a || '').trim().toLowerCase())
        .filter((a) => ACCOUNT_KEY_RE.test(a) && (validAccountIds.size === 0 || validAccountIds.has(a) || true))
        .map((a) => mergeMap.get(a) || a))];
      if (accounts.length === 0) continue;
      const clients = [...new Set(accounts.map(providerForAccountKey))];
      seenIds.add(id);
      result.push({ id, name, mode: 'accounts', accounts, clients });
    } else {
      const groupUsers = [...new Set((Array.isArray(raw.users) ? raw.users : [])
        .map((u) => String(u || '').trim().toLowerCase())
        .filter((u) => validUserIds.has(u)))];
      if (groupUsers.length === 0) continue;
      const clients = [...new Set((Array.isArray(raw.clients) ? raw.clients : [])
        .map((c) => cleanLabel(c, 40).toLowerCase())
        .filter(Boolean))];
      seenIds.add(id);
      result.push({ id, name, mode: 'users', users: groupUsers, clients });
    }
  }
  return result;
}

function currentMonthInTimeZone(now = Date.now(), timeZone = 'Asia/Shanghai') {
  let formatter = MONTH_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' });
    MONTH_FORMATTERS.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(new Date(now));
  let year = '';
  let month = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
  }
  return `${year}-${month}`;
}

function deriveDeviceMonthlyRow(dev, month, omitZeroUnclassified = false) {
  if (Array.isArray(dev.history?.monthly)) {
    return dev.history.monthly.find((r) => r.month === month) || null;
  }
  const prefix = month + '-';
  let acc = null;
  for (const row of dev.history?.daily || []) {
    if (typeof row?.date !== 'string' || !row.date.startsWith(prefix)) continue;
    if (!acc) {
      acc = {
        month,
        tokens: 0,
        cost: 0,
        messages: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        unclassifiedTokens: 0,
        perClient: Object.create(null),
        perModel: Object.create(null)
      };
    }
    const tokens = number(row.tokens);
    acc.tokens += tokens;
    acc.cost += number(row.cost);
    acc.messages += number(row.messages);
    acc.cacheReadTokens += number(row.cacheReadTokens);
    acc.cacheWriteTokens += number(row.cacheWriteTokens);
    acc.outputTokens += number(row.outputTokens);
    acc.unclassifiedTokens += typeof row.unclassifiedTokens === 'number'
      ? number(row.unclassifiedTokens)
      : (omitZeroUnclassified ? 0 : tokens);
    for (const mapName of ['perClient', 'perModel']) {
      const src = row[mapName];
      if (!src || typeof src !== 'object') continue;
      const dst = acc[mapName];
      for (const name of Object.keys(src)) {
        const stats = src[name];
        let old = dst[name];
        if (!old) {
          old = { tokens: 0, cost: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0 };
          dst[name] = old;
        }
        const t = number(stats?.tokens);
        old.tokens += t;
        old.cost += number(stats?.cost);
        old.cacheReadTokens += number(stats?.cacheReadTokens);
        old.cacheWriteTokens += number(stats?.cacheWriteTokens);
        old.outputTokens += number(stats?.outputTokens);
        old.unclassifiedTokens += typeof stats?.unclassifiedTokens === 'number'
          ? number(stats.unclassifiedTokens)
          : (omitZeroUnclassified ? 0 : t);
      }
    }
  }
  return acc;
}

function collectAvailableMonths(snapshot, currentMonth) {
  const months = new Set([currentMonth]);
  for (const user of snapshot.users || []) {
    for (const dev of user.devices || []) {
      if (Array.isArray(dev.history?.monthly)) {
        for (const row of dev.history.monthly) {
          if (MONTH_RE.test(row.month) && row.tokens > 0) months.add(row.month);
        }
      } else {
        for (const row of dev.history?.daily || []) {
          if (DATE_RE.test(row.date) && row.tokens > 0) months.add(row.date.slice(0, 7));
        }
      }
      for (const rows of Object.values(dev.accountHistory || {})) {
        for (const row of rows || []) {
          if (MONTH_RE.test(row.month) && row.tokens > 0) months.add(row.month);
        }
      }
    }
  }
  return [...months].sort().reverse();
}

function finalizeMembers(memberList, deviceCount) {
  const sorted = [...memberList].sort((a, b) => (b.tokens - a.tokens) || (b.costUsd - a.costUsd) || a.name.localeCompare(b.name));
  const totalTokens = sorted.reduce((s, m) => s + m.tokens, 0);
  const totalCostUsd = sorted.reduce((s, m) => s + m.costUsd, 0);
  const members = sorted.map((m) => {
    const topModel = Object.entries(m.models).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    return {
      ...m,
      tokenShare: totalTokens > 0 ? m.tokens / totalTokens : 0,
      costShare: totalCostUsd > 0 ? m.costUsd / totalCostUsd : 0,
      topModel,
      breakdown: m.breakdown
        .sort((a, b) => (b.tokens - a.tokens) || a.name.localeCompare(b.name))
        .map((item) => ({ ...item, tokenShare: totalTokens > 0 ? item.tokens / totalTokens : 0 }))
    };
  });
  return { totalTokens, totalCostUsd, memberCount: members.length, deviceCount, members };
}

function computeShareForAccounts(snapshot, accountIds, month, scopeInfo) {
  const acctSet = new Set(accountIds);
  const aliasMap = new Map((snapshot.accounts || []).map((a) => [a.id, a.alias]));
  const members = [];
  let deviceCount = 0;

  for (const user of snapshot.users || []) {
    const entry = {
      id: user.id, name: user.name,
      tokens: 0, costUsd: 0, messages: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0,
      models: {}, clients: {}, breakdown: []
    };
    const matchedDevices = new Set();
    for (const dev of user.devices || []) {
      const acctHist = dev.accountHistory || {};
      for (const acctId of acctSet) {
        const row = (acctHist[acctId] || []).find((r) => r.month === month);
        if (!row || row.tokens <= 0) continue;
        matchedDevices.add(dev.id);
        entry.tokens += number(row.tokens);
        entry.costUsd += number(row.cost);
        entry.messages += number(row.messages);
        entry.cacheReadTokens += number(row.cacheReadTokens);
        entry.cacheWriteTokens += number(row.cacheWriteTokens);
        entry.outputTokens += number(row.outputTokens);
        entry.unclassifiedTokens += number(row.unclassifiedTokens);
        const clientKey = providerForAccountKey(acctId);
        entry.clients[clientKey] = (entry.clients[clientKey] || 0) + number(row.tokens);
        for (const [model, stats] of Object.entries(row.perModel || {})) {
          entry.models[model] = (entry.models[model] || 0) + number(stats?.tokens);
        }
        const label = acctSet.size > 1 ? `${dev.name} · ${aliasMap.get(acctId) || acctId}` : dev.name;
        entry.breakdown.push({ id: `${dev.id}:${acctId}`, name: label, accountId: acctId, tokens: number(row.tokens), costUsd: number(row.cost) });
      }
    }
    if (entry.tokens > 0) {
      deviceCount += matchedDevices.size;
      members.push(entry);
    }
  }
  return { scope: scopeInfo, month, ...finalizeMembers(members, deviceCount) };
}

function computeShareForUsers(snapshot, userIds, clients, month, scopeInfo) {
  const userSet = userIds && userIds.length > 0 ? new Set(userIds) : null;
  const clientSet = clients && clients.length > 0 ? new Set(clients.map((c) => c.toLowerCase())) : null;
  const omitZeroUnclassified = Number(snapshot?.schemaVersion) === 2;
  const members = [];
  let deviceCount = 0;

  for (const user of snapshot.users || []) {
    if (userSet && !userSet.has(user.id)) continue;
    const entry = {
      id: user.id, name: user.name,
      tokens: 0, costUsd: 0, messages: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0,
      models: {}, clients: {}, breakdown: []
    };
    const devices = user.devices || [];
    deviceCount += devices.length;
    for (const dev of devices) {
      const row = deriveDeviceMonthlyRow(dev, month, omitZeroUnclassified);
      let dTokens = 0, dCost = 0, dCr = 0, dCw = 0, dOut = 0, dUncl = 0;
      if (row) {
        if (!clientSet) {
          dTokens = number(row.tokens);
          dCost = number(row.cost);
          dCr = number(row.cacheReadTokens);
          dCw = number(row.cacheWriteTokens);
          dOut = number(row.outputTokens);
          dUncl = number(row.unclassifiedTokens);
          entry.messages += number(row.messages);
          for (const [c, stats] of Object.entries(row.perClient || {})) {
            entry.clients[c] = (entry.clients[c] || 0) + number(stats?.tokens);
          }
          for (const [m, stats] of Object.entries(row.perModel || {})) {
            entry.models[m] = (entry.models[m] || 0) + number(stats?.tokens);
          }
        } else {
          const matchedClientKeys = [];
          for (const [c, stats] of Object.entries(row.perClient || {})) {
            if (!clientSet.has(c.toLowerCase())) continue;
            if (number(stats?.tokens) > 0) matchedClientKeys.push(c.toLowerCase());
            dTokens += number(stats?.tokens);
            dCost += number(stats?.cost);
            dCr += number(stats?.cacheReadTokens);
            dCw += number(stats?.cacheWriteTokens);
            dOut += number(stats?.outputTokens);
            dUncl += number(stats?.unclassifiedTokens);
            entry.clients[c] = (entry.clients[c] || 0) + number(stats?.tokens);
          }
          // When all matched tokens come from antigravity or codex, use exact per-model from matching accountHistory rows if present
          let usedAccountHistoryModels = false;
          if (matchedClientKeys.length === 1 && (matchedClientKeys[0] === 'antigravity' || matchedClientKeys[0] === 'codex') && dev.accountHistory) {
            const targetProvider = matchedClientKeys[0];
            for (const [acctKey, rows] of Object.entries(dev.accountHistory)) {
              const matchesProvider = targetProvider === 'codex'
                ? acctKey.startsWith('codex_')
                : (acctKey === 'unattributed' || acctKey.startsWith('agy_'));
              if (!matchesProvider) continue;
              const aRow = (rows || []).find((r) => r.month === month);
              if (!aRow || number(aRow.tokens) <= 0) continue;
              usedAccountHistoryModels = true;
              for (const [m, stats] of Object.entries(aRow.perModel || {})) {
                entry.models[m] = (entry.models[m] || 0) + number(stats?.tokens);
              }
            }
          }
          if (!usedAccountHistoryModels && dTokens > 0 && row.tokens > 0 && dTokens >= row.tokens * 0.99) {
            for (const [m, stats] of Object.entries(row.perModel || {})) {
              entry.models[m] = (entry.models[m] || 0) + number(stats?.tokens);
            }
          }
        }
      }
      entry.tokens += dTokens;
      entry.costUsd += dCost;
      entry.cacheReadTokens += dCr;
      entry.cacheWriteTokens += dCw;
      entry.outputTokens += dOut;
      entry.unclassifiedTokens += dUncl;
      entry.breakdown.push({ id: dev.id, name: dev.name, platform: dev.platform, stale: dev.stale, tokens: dTokens, costUsd: dCost });
    }
    members.push(entry);
  }
  return { scope: scopeInfo, month, ...finalizeMembers(members, deviceCount) };
}

function accountScopeInfo(acct) {
  const provider = acct.provider === 'codex' || acct.provider === 'antigravity'
    ? acct.provider
    : providerForAccountKey(acct.id);
  return {
    kind: 'account',
    id: acct.id,
    name: acct.alias,
    mode: 'accounts',
    accounts: [acct.id],
    provider,
    plan: acct.plan || '',
    clients: [provider === 'codex' ? 'codex' : 'antigravity']
  };
}

function accountsGroupClients(group) {
  return [...new Set((group.accounts || []).map(providerForAccountKey))];
}

function buildMonthlyShareSnapshot(snapshot, options = {}) {
  const timeZone = snapshot.timeZone || options.timeZone || 'Asia/Shanghai';
  const now = options.now ?? Date.now();
  const currentMonth = currentMonthInTimeZone(now, timeZone);
  const availableMonths = collectAvailableMonths(snapshot, currentMonth);
  const month = MONTH_RE.test(String(options.month || '')) ? String(options.month) : currentMonth;
  const groups = snapshot.groups || [];
  const accounts = snapshot.accounts || [];

  const clientsParam = Array.isArray(options.clients) ? options.clients
    : String(options.clients || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

  if (options.group) {
    const group = groups.find((g) => g.id === options.group);
    if (!group) return null;
    const report = group.mode === 'accounts'
      ? computeShareForAccounts(snapshot, group.accounts, month, { kind: 'group', id: group.id, name: group.name, mode: 'accounts', accounts: group.accounts, clients: accountsGroupClients(group) })
      : computeShareForUsers(snapshot, group.users, clientsParam.length ? clientsParam : group.clients, month, { kind: 'group', id: group.id, name: group.name, mode: 'users', users: group.users, clients: clientsParam.length ? clientsParam : group.clients });
    return { generatedAt: new Date(now).toISOString(), timeZone, currentMonth, availableMonths, ...report };
  }

  if (options.account) {
    const acct = accounts.find((a) => a.id === options.account);
    if (!acct) return null;
    const report = computeShareForAccounts(snapshot, [acct.id], month, accountScopeInfo(acct));
    return { generatedAt: new Date(now).toISOString(), timeZone, currentMonth, availableMonths, ...report };
  }

  if (options.users) {
    const userList = Array.isArray(options.users) ? options.users
      : String(options.users).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const report = computeShareForUsers(snapshot, userList, clientsParam, month, { kind: 'users', id: userList.join(','), name: '自定义分组', mode: 'users', users: userList, clients: clientsParam });
    return { generatedAt: new Date(now).toISOString(), timeZone, currentMonth, availableMonths, ...report };
  }

  // Default overview snapshot (also pushed to Cloudflare KV)
  return {
    generatedAt: new Date(now).toISOString(),
    timeZone,
    month,
    currentMonth,
    availableMonths,
    groups: groups.map((g) => g.mode === 'accounts'
      ? computeShareForAccounts(snapshot, g.accounts, month, { kind: 'group', id: g.id, name: g.name, mode: 'accounts', accounts: g.accounts, clients: accountsGroupClients(g) })
      : computeShareForUsers(snapshot, g.users, g.clients, month, { kind: 'group', id: g.id, name: g.name, mode: 'users', users: g.users, clients: g.clients })),
    accounts: accounts.map((a) => computeShareForAccounts(snapshot, [a.id], month, accountScopeInfo(a))),
    allUsers: computeShareForUsers(snapshot, [], clientsParam, month, { kind: 'users', id: 'all', name: '全部成员', mode: 'users', users: (snapshot.users || []).map((u) => u.id), clients: clientsParam })
  };
}

module.exports = {
  ACCOUNT_KEY_RE,
  QUOTA_ACCOUNT_KEY_RE,
  STORED_ACCOUNT_KEY_RE,
  QUOTA_PROVIDERS,
  QUOTA_WINDOW_KINDS,
  QUOTA_SOURCES,
  QUOTA_POOL_RE,
  CLIENT_VERSION_RE,
  number,
  roundCost,
  providerForAccountKey,
  cleanLabel,
  isGenericUltraPlan,
  isSpecificUltraPlan,
  isUltraPlanDowngrade,
  isUltraPlanUpgrade,
  isFullDomainMaskedHint,
  sanitizeMaskedEmailHint,
  mergeMaskedEmailHint,
  publicPeriod,
  publicUser,
  publicDeviceId,
  nextDeviceExpiryAt,
  combinePeriods,
  historyRow,
  accountHistoryRow,
  isMidCycleQuotaDrop,
  thinQuotaPoints,
  mergeQuotaPoints,
  buildAccountMergeMap,
  remapAccountHistoryMap,
  buildPublicQuotaWindows,
  projectPublicStats,
  buildPublicAccounts,
  normalizeGroupsConfig,
  currentMonthInTimeZone,
  buildMonthlyShareSnapshot
};
