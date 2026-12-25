'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  historyRow,
  accountHistoryRow,
  ACCOUNT_KEY_RE,
  STORED_ACCOUNT_KEY_RE,
  QUOTA_ACCOUNT_KEY_RE,
  QUOTA_PROVIDERS,
  QUOTA_WINDOW_KINDS,
  QUOTA_SOURCES,
  QUOTA_POOL_RE,
  providerForAccountKey,
  number,
  cleanLabel,
  isUltraPlanDowngrade,
  isMidCycleQuotaDrop,
  mergeQuotaPoints
} = require('./public-data');

const USER_ID_RE = /^[a-z0-9-]{1,40}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REATTRIBUTIONS_BYTES = 1024 * 1024;
const EMPTY_REATTRIBUTION_RULES = Object.freeze([]);

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidDeviceId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 128
    && value.trim() === value
    && !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeAccountReattributionRule(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.userId !== 'string' || !USER_ID_RE.test(raw.userId)) return null;
  if (!isValidDeviceId(raw.deviceId)) return null;
  if (!isValidIsoDate(raw.fromDate) || !isValidIsoDate(raw.toDate)) return null;
  if (raw.fromDate > raw.toDate) return null;
  if (typeof raw.fromAccount !== 'string' || !STORED_ACCOUNT_KEY_RE.test(raw.fromAccount)) return null;
  if (typeof raw.toAccount !== 'string' || !ACCOUNT_KEY_RE.test(raw.toAccount)) return null;
  if (raw.fromAccount === raw.toAccount) return null;
  if (providerForAccountKey(raw.fromAccount) !== providerForAccountKey(raw.toAccount)) return null;
  return Object.freeze({
    userId: raw.userId,
    deviceId: raw.deviceId,
    fromDate: raw.fromDate,
    toDate: raw.toDate,
    fromAccount: raw.fromAccount,
    toAccount: raw.toAccount
  });
}

function normalizeAccountReattributionRules(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.rules) ? raw.rules : null);
  if (!list || list.length === 0) return EMPTY_REATTRIBUTION_RULES;
  const out = [];
  for (const item of list) {
    const rule = normalizeAccountReattributionRule(item);
    if (rule) out.push(rule);
  }
  return out.length > 0 ? Object.freeze(out) : EMPTY_REATTRIBUTION_RULES;
}

function resolveAccountReattribution(rules, userId, deviceId, date, accountKey) {
  if (!Array.isArray(rules) || rules.length === 0) return accountKey;
  for (const rule of rules) {
    if (rule.userId === userId
      && rule.deviceId === deviceId
      && date >= rule.fromDate
      && date <= rule.toDate
      && rule.fromAccount === accountKey) {
      return rule.toAccount;
    }
  }
  return accountKey;
}

const QUOTA_RETENTION_SEC = 60 * 86400;
const QUOTA_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const QUOTA_SOURCE_RANK = Object.freeze({
  log429: 1,
  cli: 2,
  rpc: 3,
  oauth: 4,
  codex_jsonl: 4
});

function latestShiftedPoint(pts, shiftMin, maxDt) {
  if (!Array.isArray(pts) || pts.length === 0) return null;
  let bestDt = -1;
  let bestUsed = 0;
  for (const pt of pts) {
    if (!Array.isArray(pt) || pt.length !== 2) continue;
    const rawDt = pt[0];
    const rawUsed = pt[1];
    if (typeof rawDt !== 'number' || !Number.isFinite(rawDt)) continue;
    if (typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) continue;
    const dt = Math.max(0, Math.min(maxDt, Math.round(rawDt + shiftMin)));
    const used = Math.max(0, Math.min(1000, Math.round(rawUsed)));
    if (dt > bestDt || (dt === bestDt && used > bestUsed)) {
      bestDt = dt;
      bestUsed = used;
    }
  }
  return bestDt >= 0 ? { dt: bestDt, used: bestUsed } : null;
}

function earliestPostRefillUsed(pts, shiftMin, maxDt, splitDt) {
  if (!Array.isArray(pts) || pts.length === 0) return null;
  let firstDt = Infinity;
  let firstUsed = 0;
  for (const pt of pts) {
    if (!Array.isArray(pt) || pt.length !== 2) continue;
    const rawDt = pt[0];
    const rawUsed = pt[1];
    if (typeof rawDt !== 'number' || !Number.isFinite(rawDt)) continue;
    if (typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) continue;
    const dt = Math.max(0, Math.min(maxDt, Math.round(rawDt + shiftMin)));
    if (dt < splitDt) continue;
    const used = Math.max(0, Math.min(1000, Math.round(rawUsed)));
    if (dt < firstDt || (dt === firstDt && used > firstUsed)) {
      firstDt = dt;
      firstUsed = used;
    }
  }
  return Number.isFinite(firstDt) ? firstUsed : null;
}

function normalizeStoredBreakdownMap(src, defaultUnclassifiedToTokens) {
  const out = Object.create(null);
  if (!src || typeof src !== 'object') return out;
  for (const name of Object.keys(src)) {
    const count = src[name];
    const tokens = count?.tokens || 0;
    out[name] = {
      tokens,
      cost: count?.cost || 0,
      cacheReadTokens: count?.cacheReadTokens || 0,
      cacheWriteTokens: count?.cacheWriteTokens || 0,
      outputTokens: count?.outputTokens || 0,
      unclassifiedTokens: count?.unclassifiedTokens ?? (defaultUnclassifiedToTokens ? tokens : 0)
    };
  }
  return out;
}

function normalizeStoredHistoryRow(row, key) {
  const tokens = row.tokens || 0;
  return {
    [key]: row[key],
    tokens,
    cost: row.cost || 0,
    unpricedTokens: row.unpricedTokens || 0,
    messages: row.messages || 0,
    cacheReadTokens: row.cacheReadTokens || 0,
    cacheWriteTokens: row.cacheWriteTokens || 0,
    outputTokens: row.outputTokens || 0,
    unclassifiedTokens: row.unclassifiedTokens ?? tokens,
    perClient: normalizeStoredBreakdownMap(row.perClient, true),
    perModel: normalizeStoredBreakdownMap(row.perModel, true)
  };
}

function normalizeStoredAccountRow(row, key) {
  return {
    [key]: row[key],
    tokens: row.tokens || 0,
    cost: row.cost || 0,
    messages: row.messages || 0,
    cacheReadTokens: row.cacheReadTokens || 0,
    cacheWriteTokens: row.cacheWriteTokens || 0,
    outputTokens: row.outputTokens || 0,
    unclassifiedTokens: row.unclassifiedTokens || 0,
    perModel: normalizeStoredBreakdownMap(row.perModel, false)
  };
}

function accumulateBreakdown(dst, src, defaultUnclassifiedToTokens) {
  if (!src || typeof src !== 'object') return;
  for (const name of Object.keys(src)) {
    const count = src[name];
    let old = dst[name];
    if (!old) {
      old = { tokens: 0, cost: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0 };
      dst[name] = old;
    }
    const tokens = count?.tokens || 0;
    old.tokens += tokens;
    old.cost += count?.cost || 0;
    old.cacheReadTokens += count?.cacheReadTokens || 0;
    old.cacheWriteTokens += count?.cacheWriteTokens || 0;
    old.outputTokens += count?.outputTokens || 0;
    old.unclassifiedTokens += count?.unclassifiedTokens ?? (defaultUnclassifiedToTokens ? tokens : 0);
  }
}

function accumulateHistoryRow(bucketMap, row, key) {
  const bucket = row[key];
  let current = bucketMap[bucket];
  if (!current) {
    current = {
      [key]: bucket,
      tokens: 0,
      cost: 0,
      unpricedTokens: 0,
      messages: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      unclassifiedTokens: 0,
      perClient: Object.create(null),
      perModel: Object.create(null)
    };
    bucketMap[bucket] = current;
  }
  const tokens = row.tokens || 0;
  current.tokens += tokens;
  current.cost += row.cost || 0;
  current.unpricedTokens += row.unpricedTokens || 0;
  current.messages += row.messages || 0;
  current.cacheReadTokens += row.cacheReadTokens || 0;
  current.cacheWriteTokens += row.cacheWriteTokens || 0;
  current.outputTokens += row.outputTokens || 0;
  current.unclassifiedTokens += row.unclassifiedTokens ?? tokens;
  accumulateBreakdown(current.perClient, row.perClient, true);
  accumulateBreakdown(current.perModel, row.perModel, true);
}

function accumulateAccountRow(bucketMap, row, key) {
  const bucket = row[key];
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
  current.tokens += row.tokens || 0;
  current.cost += row.cost || 0;
  current.messages += row.messages || 0;
  current.cacheReadTokens += row.cacheReadTokens || 0;
  current.cacheWriteTokens += row.cacheWriteTokens || 0;
  current.outputTokens += row.outputTokens || 0;
  current.unclassifiedTokens += row.unclassifiedTokens || 0;
  accumulateBreakdown(current.perModel, row.perModel, false);
}

function sortedBucketValues(bucketMap) {
  const keys = Object.keys(bucketMap).sort();
  const out = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) out[i] = bucketMap[keys[i]];
  return out;
}

function mergeAccountRows(rows, key) {
  const buckets = Object.create(null);
  for (const raw of rows) {
    const row = typeof raw === 'string' ? JSON.parse(raw) : raw;
    accumulateAccountRow(buckets, row, key);
  }
  return sortedBucketValues(buckets);
}

class HistoryArchive {
  constructor(filename, options = {}) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS history (
        user_id TEXT NOT NULL, device_id TEXT NOT NULL, kind TEXT NOT NULL,
        bucket TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (user_id, device_id, kind, bucket)
      );
      CREATE TABLE IF NOT EXISTS account_history (
        user_id TEXT NOT NULL, device_id TEXT NOT NULL, account_key TEXT NOT NULL,
        kind TEXT NOT NULL, bucket TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (user_id, device_id, account_key, kind, bucket)
      );
      CREATE TABLE IF NOT EXISTS upload_usage (
        day TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK(bytes >= 0)
      );
      CREATE TABLE IF NOT EXISTS upload_user_usage (
        day TEXT NOT NULL, user_id TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes >= 0),
        PRIMARY KEY (day, user_id)
      );
      CREATE TABLE IF NOT EXISTS upload_details (
        day TEXT NOT NULL, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes >= 0),
        PRIMARY KEY (day, user_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS upload_metadata (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quota_windows (
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        pool TEXT NOT NULL,
        window_kind TEXT NOT NULL,
        window_key TEXT NOT NULL,
        start_sec INTEGER NOT NULL,
        reset_sec INTEGER NOT NULL,
        window_min INTEGER NOT NULL,
        plan TEXT NOT NULL DEFAULT '',
        max_used_tenths INTEGER NOT NULL DEFAULT 0,
        last_observed_sec INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        PRIMARY KEY (provider, account_key, pool, window_kind, window_key)
      );
      CREATE INDEX IF NOT EXISTS idx_history_user_kind_bucket
        ON history(user_id, kind, bucket);
      CREATE INDEX IF NOT EXISTS idx_acct_user_kind_dev_bucket
        ON account_history(user_id, kind, device_id, bucket);
      CREATE INDEX IF NOT EXISTS idx_acct_user_dev_kind_bucket
        ON account_history(user_id, device_id, kind, bucket);
      CREATE INDEX IF NOT EXISTS idx_quota_windows_lookup
        ON quota_windows (provider, account_key, pool, window_kind, reset_sec);`);

    this.upsert = this.db.prepare(`INSERT INTO history VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, device_id, kind, bucket) DO UPDATE SET payload=excluded.payload
      WHERE payload != excluded.payload`);
    this.upsertAccount = this.db.prepare(`INSERT INTO account_history VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, device_id, account_key, kind, bucket) DO UPDATE SET payload=excluded.payload
      WHERE payload != excluded.payload`);
    this.reserveUploadBytes = this.db.prepare(`INSERT INTO upload_usage VALUES (?, ?)
      ON CONFLICT (day) DO UPDATE SET bytes=bytes+excluded.bytes
      WHERE bytes+excluded.bytes <= ? RETURNING bytes`);
    this.releaseUploadBytes = this.db.prepare('UPDATE upload_usage SET bytes=max(0, bytes-?) WHERE day=?');
    this.reserveUserUploadBytes = this.db.prepare(`INSERT INTO upload_user_usage VALUES (?, ?, ?)
      ON CONFLICT (day, user_id) DO UPDATE SET bytes=bytes+excluded.bytes
      WHERE bytes+excluded.bytes <= ? RETURNING bytes`);
    this.releaseUserUploadBytes = this.db.prepare('UPDATE upload_user_usage SET bytes=max(0, bytes-?) WHERE day=? AND user_id=?');
    this.addUploadBytes = this.db.prepare(`INSERT INTO upload_details VALUES (?, ?, ?, ?)
      ON CONFLICT (day, user_id, device_id) DO UPDATE SET bytes=bytes+excluded.bytes`);

    this.stmtStartTracking = this.db.prepare("INSERT OR IGNORE INTO upload_metadata VALUES ('tracking_since', ?)");
    this.stmtTrackingSince = this.db.prepare("SELECT value FROM upload_metadata WHERE key='tracking_since'");
    const counters = `coalesce(sum(CASE WHEN day=? THEN bytes ELSE 0 END), 0) AS todayBytes,
      coalesce(sum(CASE WHEN day>=? AND day<? THEN bytes ELSE 0 END), 0) AS monthBytes,
      coalesce(sum(bytes), 0) AS totalBytes`;
    this.stmtUploadTotals = this.db.prepare(`SELECT ${counters} FROM upload_usage`);
    this.stmtUploadDetails = this.db.prepare(`SELECT user_id, device_id, ${counters} FROM upload_details GROUP BY user_id, device_id`);

    this.stmtHistoryDevices = this.db.prepare('SELECT DISTINCT device_id FROM history WHERE user_id=?');
    this.stmtAccountDevices = this.db.prepare('SELECT DISTINCT device_id FROM account_history WHERE user_id=?');
    this.stmtDeleteHistoryDevice = this.db.prepare('DELETE FROM history WHERE user_id=? AND device_id=?');
    this.stmtDeleteAccountDevice = this.db.prepare('DELETE FROM account_history WHERE user_id=? AND device_id=?');

    this.stmtAccountDayKeys = this.db.prepare("SELECT account_key FROM account_history WHERE user_id=? AND device_id=? AND kind='daily' AND bucket=?");
    this.stmtDeleteAccountDayKey = this.db.prepare("DELETE FROM account_history WHERE user_id=? AND device_id=? AND account_key=? AND kind='daily' AND bucket=?");
    this.stmtSelectMonthDailyAccount = this.db.prepare("SELECT payload FROM account_history WHERE user_id=? AND device_id=? AND account_key=? AND kind='daily' AND bucket LIKE ?");
    this.stmtDeleteMonthAccount = this.db.prepare("DELETE FROM account_history WHERE user_id=? AND device_id=? AND account_key=? AND kind='monthly' AND bucket=?");

    this.stmtReadHistoryUser = this.db.prepare('SELECT payload FROM history WHERE user_id=? AND kind=? ORDER BY bucket');
    this.stmtReadHistoryDevice = this.db.prepare('SELECT payload FROM history WHERE user_id=? AND device_id=? AND kind=? ORDER BY bucket');
    this.stmtReadAccountsUser = this.db.prepare('SELECT account_key, payload FROM account_history WHERE user_id=? AND kind=? ORDER BY bucket');
    this.stmtReadAccountsDevice = this.db.prepare('SELECT account_key, payload FROM account_history WHERE user_id=? AND device_id=? AND kind=? ORDER BY bucket');
    this.stmtListAccountKeys = this.db.prepare("SELECT DISTINCT account_key FROM account_history WHERE account_key != 'unattributed' ORDER BY account_key");

    this.stmtScanAllHistory = this.db.prepare('SELECT user_id, device_id, kind, bucket, payload FROM history ORDER BY user_id, device_id, kind, bucket');
    this.stmtScanAllAccountHistory = this.db.prepare('SELECT user_id, device_id, account_key, kind, bucket, payload FROM account_history ORDER BY user_id, device_id, account_key, kind, bucket');

    this.stmtFindQuotaWindowNear = this.db.prepare(`SELECT window_key, start_sec, reset_sec, window_min, plan, max_used_tenths, last_observed_sec, payload
      FROM quota_windows
      WHERE provider = ? AND account_key = ? AND pool = ? AND window_kind = ?
        AND reset_sec BETWEEN ? AND ?
      ORDER BY ABS(reset_sec - ?) ASC, reset_sec ASC
      LIMIT 1`);
    this.stmtUpsertQuotaWindow = this.db.prepare(`INSERT INTO quota_windows (
        provider, account_key, pool, window_kind, window_key,
        start_sec, reset_sec, window_min, plan, max_used_tenths, last_observed_sec, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (provider, account_key, pool, window_kind, window_key) DO UPDATE SET
        start_sec = excluded.start_sec,
        reset_sec = excluded.reset_sec,
        window_min = excluded.window_min,
        plan = excluded.plan,
        max_used_tenths = excluded.max_used_tenths,
        last_observed_sec = excluded.last_observed_sec,
        payload = excluded.payload
      WHERE start_sec != excluded.start_sec
         OR reset_sec != excluded.reset_sec
         OR window_min != excluded.window_min
         OR plan != excluded.plan
         OR max_used_tenths != excluded.max_used_tenths
         OR last_observed_sec != excluded.last_observed_sec
         OR payload != excluded.payload`);
    this.stmtPruneQuotaWindows = this.db.prepare('DELETE FROM quota_windows WHERE reset_sec < ?');
    this.stmtReadQuotaWindows = this.db.prepare(`SELECT provider, account_key, pool, window_kind, window_key,
        start_sec, reset_sec, window_min, plan, max_used_tenths, last_observed_sec, payload
      FROM quota_windows
      WHERE reset_sec >= ?
      ORDER BY provider, account_key, pool, window_kind, reset_sec ASC`);
    this.stmtFindQuotaWindowsByDevice = this.db.prepare(`SELECT provider, account_key, pool, window_kind, window_key, payload
      FROM quota_windows
      WHERE INSTR(payload, ?) > 0`);
    this.stmtUpdateQuotaWindowPayload = this.db.prepare(`UPDATE quota_windows
      SET payload = ?
      WHERE provider = ? AND account_key = ? AND pool = ? AND window_kind = ? AND window_key = ?`);
    this.stmtDeleteQuotaWindow = this.db.prepare(`DELETE FROM quota_windows
      WHERE provider = ? AND account_key = ? AND pool = ? AND window_kind = ? AND window_key = ?`);
    this._lastQuotaPruneMs = -Infinity;
    this._reattributionsFile = options.reattributionsFile !== undefined
      ? options.reattributionsFile
      : (typeof filename === 'string' && filename && filename !== ':memory:'
        ? path.join(path.dirname(filename), 'account-reattributions.json')
        : null);
    this._staticReattributions = options.accountReattributions !== undefined
      ? normalizeAccountReattributionRules(options.accountReattributions)
      : null;
    this._cachedReattributions = { statKey: null, rules: EMPTY_REATTRIBUTION_RULES };
  }

  setAccountReattributions(rules) {
    this._staticReattributions = rules == null ? null : normalizeAccountReattributionRules(rules);
    return this._staticReattributions;
  }

  getAccountReattributions() {
    if (this._staticReattributions !== null) {
      return this._staticReattributions;
    }
    if (!this._reattributionsFile) {
      return EMPTY_REATTRIBUTION_RULES;
    }
    let stat;
    try {
      stat = fs.statSync(this._reattributionsFile, { bigint: true });
    } catch {
      if (this._cachedReattributions.statKey !== null || this._cachedReattributions.rules.length > 0) {
        this._cachedReattributions = { statKey: null, rules: EMPTY_REATTRIBUTION_RULES };
      }
      return EMPTY_REATTRIBUTION_RULES;
    }
    if (!stat.isFile() || stat.size > BigInt(MAX_REATTRIBUTIONS_BYTES)) {
      this._cachedReattributions = { statKey: null, rules: EMPTY_REATTRIBUTION_RULES };
      return EMPTY_REATTRIBUTION_RULES;
    }
    const statKey = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (statKey === this._cachedReattributions.statKey) {
      return this._cachedReattributions.rules;
    }
    let rules = EMPTY_REATTRIBUTION_RULES;
    try {
      const text = fs.readFileSync(this._reattributionsFile, 'utf8');
      if (text.trim()) {
        rules = normalizeAccountReattributionRules(JSON.parse(text));
      }
    } catch {
      rules = EMPTY_REATTRIBUTION_RULES;
    }
    this._cachedReattributions = { statKey, rules };
    return rules;
  }

  reserveUpload(day, bytes, limit) {
    return bytes <= limit && this.reserveUploadBytes.get(day, bytes, limit) !== undefined;
  }

  releaseUpload(day, bytes) {
    if (bytes > 0) this.releaseUploadBytes.run(bytes, day);
  }

  reserveUploadForUser(day, userId, bytes, globalLimit, userLimit) {
    if (bytes > globalLimit) return { ok: false, scope: 'global', limitBytes: globalLimit };
    if (bytes > userLimit) return { ok: false, scope: 'user', limitBytes: userLimit };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.reserveUploadBytes.get(day, bytes, globalLimit) === undefined) {
        this.db.exec('ROLLBACK');
        return { ok: false, scope: 'global', limitBytes: globalLimit };
      }
      if (this.reserveUserUploadBytes.get(day, userId, bytes, userLimit) === undefined) {
        this.db.exec('ROLLBACK');
        return { ok: false, scope: 'user', limitBytes: userLimit };
      }
      this.db.exec('COMMIT');
      return { ok: true };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  releaseUploadForUser(day, userId, bytes) {
    if (!(bytes > 0)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.releaseUploadBytes.run(bytes, day);
      this.releaseUserUploadBytes.run(bytes, day, userId);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  startUploadTracking(now) {
    this.stmtStartTracking.run(new Date(now).toISOString());
  }

  recordUpload(day, userId, deviceId, bytes) {
    if (bytes > 0) this.addUploadBytes.run(day, userId, deviceId, bytes);
  }

  readUploads(day) {
    const monthStart = day.slice(0, 7) + '-01';
    const nextMonth = new Date(day.slice(0, 7) + '-01T00:00:00Z');
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    const args = [day, monthStart, nextMonth.toISOString().slice(0, 10)];
    return {
      trackingSince: this.stmtTrackingSince.get().value,
      ...this.stmtUploadTotals.get(...args),
      details: this.stmtUploadDetails.all(...args)
    };
  }

  captureDevice(userId, device) {
    if (!device || !device.deviceId) return false;
    let wrote = false;
    this.db.exec('BEGIN');
    try {
      for (const [kind, key] of [['daily', 'date'], ['monthly', 'month']]) {
        for (const raw of device.history?.[kind] || []) {
          const row = historyRow(raw, key);
          if (row) {
            const info = this.upsert.run(userId, device.deviceId, kind, row[key], JSON.stringify(row));
            if (info.changes > 0) wrote = true;
          }
        }
      }
      this.db.exec('COMMIT');
      return wrote;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  _stripDeviceFromQuotaWindows(userId, deviceId) {
    const deviceKey = `${userId}:${deviceId}`;
    const needle = JSON.stringify(deviceKey);
    const rows = this.stmtFindQuotaWindowsByDevice.all(needle);
    for (const row of rows) {
      let parsed;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.devices || !Object.hasOwn(parsed.devices, deviceKey)) {
        continue;
      }
      delete parsed.devices[deviceKey];
      const remainingDevices = Object.keys(parsed.devices).length;
      const remainingPts = Array.isArray(parsed.pts) ? parsed.pts.length : 0;
      if (remainingDevices === 0 && remainingPts === 0) {
        this.stmtDeleteQuotaWindow.run(row.provider, row.account_key, row.pool, row.window_kind, row.window_key);
      } else {
        this.stmtUpdateQuotaWindowPayload.run(
          JSON.stringify(parsed),
          row.provider, row.account_key, row.pool, row.window_kind, row.window_key
        );
      }
    }
  }

  deleteDevice(userId, deviceId) {
    this.db.exec('BEGIN');
    try {
      this.stmtDeleteHistoryDevice.run(userId, deviceId);
      this.stmtDeleteAccountDevice.run(userId, deviceId);
      this._stripDeviceFromQuotaWindows(userId, deviceId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  capture(userId, devices) {
    this.db.exec('BEGIN');
    try {
      const active = new Set(devices.map((device) => device.deviceId));
      for (const row of this.stmtHistoryDevices.all(userId)) {
        if (!active.has(row.device_id)) {
          this.stmtDeleteHistoryDevice.run(userId, row.device_id);
          this.stmtDeleteAccountDevice.run(userId, row.device_id);
        }
      }
      for (const row of this.stmtAccountDevices.all(userId)) {
        if (!active.has(row.device_id)) {
          this.stmtDeleteAccountDevice.run(userId, row.device_id);
        }
      }
      for (const device of devices) {
        for (const [kind, key] of [['daily', 'date'], ['monthly', 'month']]) {
          for (const raw of device.history?.[kind] || []) {
            const row = historyRow(raw, key);
            if (row) this.upsert.run(userId, device.deviceId, kind, row[key], JSON.stringify(row));
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  captureAccounts(userId, deviceId, agyAccounts, options = {}) {
    if (!agyAccounts || typeof agyAccounts !== 'object' || !Array.isArray(agyAccounts.daily)) return false;
    const rules = options && options.reattributions !== undefined
      ? normalizeAccountReattributionRules(options.reattributions)
      : this.getAccountReattributions();
    const touchedAccountMonths = new Set();
    let wrote = false;
    this.db.exec('BEGIN');
    try {
      for (const dayEntry of agyAccounts.daily) {
        const date = String(dayEntry?.date || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !dayEntry?.accounts || typeof dayEntry.accounts !== 'object') continue;
        const month = date.slice(0, 7);
        const incomingKeys = new Set();
        const targetBuckets = new Map();
        for (const [rawKey, stats] of Object.entries(dayEntry.accounts)) {
          const sourceKey = String(rawKey || '').trim().toLowerCase();
          if (!STORED_ACCOUNT_KEY_RE.test(sourceKey)) continue;
          const row = accountHistoryRow({ ...stats, date }, 'date');
          if (!row) continue;
          const targetKey = rules.length > 0
            ? resolveAccountReattribution(rules, userId, deviceId, date, sourceKey)
            : sourceKey;
          let bucket = targetBuckets.get(targetKey);
          if (!bucket) {
            bucket = { native: null, remapped: [] };
            targetBuckets.set(targetKey, bucket);
          }
          if (targetKey === sourceKey) {
            bucket.native = bucket.native ? mergeAccountRows([bucket.native, row], 'date')[0] : row;
          } else {
            bucket.remapped.push(row);
          }
        }
        for (const [accountKey, bucket] of targetBuckets.entries()) {
          const rows = [];
          if (bucket.native) rows.push(bucket.native);
          if (bucket.remapped.length > 0) rows.push(...bucket.remapped);
          if (rows.length === 0) continue;
          const finalRow = rows.length === 1 ? rows[0] : mergeAccountRows(rows, 'date')[0];
          incomingKeys.add(accountKey);
          const info = this.upsertAccount.run(userId, deviceId, accountKey, 'daily', date, JSON.stringify(finalRow));
          if (info.changes > 0) {
            touchedAccountMonths.add(`${accountKey}\u0000${month}`);
            wrote = true;
          }
        }
        // Remove stale per-day account keys that were reattributed on rescan for this exact date
        for (const existing of this.stmtAccountDayKeys.all(userId, deviceId, date)) {
          if (!incomingKeys.has(existing.account_key)) {
            const info = this.stmtDeleteAccountDayKey.run(userId, deviceId, existing.account_key, date);
            if (info.changes > 0) {
              touchedAccountMonths.add(`${existing.account_key}\u0000${month}`);
              wrote = true;
            }
          }
        }
      }

      // Recompute monthly rollups from archived daily rows for every touched (account, month)
      for (const token of touchedAccountMonths) {
        const [accountKey, month] = token.split('\u0000');
        const dailyRows = this.stmtSelectMonthDailyAccount.all(userId, deviceId, accountKey, `${month}-%`).map((r) => {
          const parsed = JSON.parse(r.payload);
          parsed.month = month;
          return parsed;
        });
        if (dailyRows.length === 0) {
          this.stmtDeleteMonthAccount.run(userId, deviceId, accountKey, month);
        } else {
          const rolled = mergeAccountRows(dailyRows, 'month')[0];
          this.upsertAccount.run(userId, deviceId, accountKey, 'monthly', month, JSON.stringify(rolled));
        }
      }
      this.db.exec('COMMIT');
      return wrote;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  captureQuotaWindows(userId, deviceId, quotaWindows, nowMs = Date.now()) {
    if (!quotaWindows || typeof quotaWindows !== 'object' || !Array.isArray(quotaWindows.windows)) {
      return { changed: false, count: 0 };
    }
    const nowSec = Math.floor(nowMs / 1000);
    const cutoffSec = nowSec - QUOTA_RETENTION_SEC;
    const devKey = `${userId}:${deviceId}`;
    let changed = false;
    let count = 0;

    this.db.exec('BEGIN');
    try {
      for (const win of quotaWindows.windows) {
        if (!win || typeof win !== 'object') continue;
        if (!QUOTA_PROVIDERS.has(win.provider)) continue;
        const accountKey = String(win.accountKey || '').trim().toLowerCase();
        if (!QUOTA_ACCOUNT_KEY_RE.test(accountKey)) continue;
        const pool = String(win.pool || '').trim().toLowerCase();
        if (!QUOTA_POOL_RE.test(pool)) continue;
        const kind = win.kind;
        if (!QUOTA_WINDOW_KINDS.has(kind)) continue;
        if (!Number.isInteger(win.windowMin) || win.windowMin < 60 || win.windowMin > 20160) continue;
        if (!Number.isSafeInteger(win.startSec) || !Number.isSafeInteger(win.resetSec) || win.startSec <= 0 || win.startSec >= win.resetSec) continue;
        if (win.resetSec < cutoffSec) continue;

        const tol = kind === '5h' ? 300 : 900;
        const maxPts = kind === '5h' ? 20 : 36;
        const existing = this.stmtFindQuotaWindowNear.get(
          win.provider, accountKey, pool, kind,
          win.resetSec - tol, win.resetSec + tol, win.resetSec
        );
        let existingPayload = null;
        if (existing) {
          try {
            existingPayload = JSON.parse(existing.payload);
          } catch {
            existingPayload = null;
          }
        }

        const incomingSource = QUOTA_SOURCES.has(win.source) ? win.source : 'oauth';
        const existingSource = existingPayload && QUOTA_SOURCES.has(existingPayload.source) ? existingPayload.source : null;
        const incomingRank = QUOTA_SOURCE_RANK[incomingSource] || 1;
        const existingRank = existingSource ? (QUOTA_SOURCE_RANK[existingSource] || 1) : 0;
        const existingRefillAt = (
          typeof existingPayload?.refillAtSec === 'number'
          && Number.isSafeInteger(existingPayload.refillAtSec)
          && existingPayload.refillAtSec > 0
        ) ? existingPayload.refillAtSec : 0;
        const upgradingFromLog429 = Boolean(existing && existingSource === 'log429' && incomingSource !== 'log429' && existingRefillAt === 0);

        const windowKey = existing ? existing.window_key : String(win.resetSec);
        const startSec = (!existing || upgradingFromLog429) ? win.startSec : existing.start_sec;
        const resetSec = (!existing || upgradingFromLog429) ? win.resetSec : existing.reset_sec;
        const windowMin = (!existing || upgradingFromLog429) ? win.windowMin : existing.window_min;

        const existingPlan = cleanLabel(existing?.plan, 48);
        const inPlan = cleanLabel(win.plan, 48);
        const plan = !inPlan
          ? existingPlan
          : (isUltraPlanDowngrade(existingPlan, inPlan) ? existingPlan : inPlan);
        const inLabel = cleanLabel(win.poolLabel, 48);
        const poolLabel = inLabel || existingPayload?.poolLabel || pool;
        const existingObs = existing?.last_observed_sec || 0;
        const hasExplicitObs = typeof win.observedAtSec === 'number' && Number.isSafeInteger(win.observedAtSec) && win.observedAtSec > 0;
        const inObs = hasExplicitObs
          ? win.observedAtSec
          : Math.min(nowSec, resetSec);

        const existingShiftMin = (existing && upgradingFromLog429) ? Math.round((existing.start_sec - startSec) / 60) : 0;
        const incomingShiftMin = (existing && !upgradingFromLog429) ? Math.round((win.startSec - startSec) / 60) : 0;
        const maxDt = Math.max(0, Math.round(number(windowMin))) + 15;

        const existingPts = Array.isArray(existingPayload?.pts) ? existingPayload.pts : [];
        const existingLastPt = latestShiftedPoint(existingPts, existingShiftMin, maxDt);
        const existingCurUsed = existingLastPt
          ? existingLastPt.used
          : Math.max(0, Math.min(1000, Math.round(number(existing?.max_used_tenths || 0))));
        const existingLastDt = existingLastPt ? existingLastPt.dt : -1;

        const incomingPts = Array.isArray(win.pts) ? win.pts : [];
        const incomingLastPt = latestShiftedPoint(incomingPts, incomingShiftMin, maxDt);
        const incomingLastDt = incomingLastPt ? incomingLastPt.dt : -1;
        const incomingLastUsed = incomingLastPt ? incomingLastPt.used : 0;

        const rawIncomingRefillAt = (
          typeof win.refillAtSec === 'number'
          && Number.isSafeInteger(win.refillAtSec)
          && win.refillAtSec >= win.startSec
          && win.refillAtSec <= win.resetSec
        ) ? win.refillAtSec : 0;
        const incomingRefillAt = rawIncomingRefillAt > 0
          ? Math.max(startSec, Math.min(resetSec, rawIncomingRefillAt))
          : 0;

        const devices = existingPayload?.devices && typeof existingPayload.devices === 'object'
          ? { ...existingPayload.devices }
          : {};
        devices[devKey] = {
          u: userId,
          t: Math.round(number(win.tokens)),
          c: number(win.cost),
          msg: Math.round(number(win.messages)),
          at: inObs
        };

        let stalePreRefill = Boolean(existing && existingRefillAt > 0 && incomingRefillAt === 0 && inObs <= existingRefillAt);
        if (!stalePreRefill && existing && existingRefillAt > 0 && incomingRefillAt > 0 && incomingRefillAt < existingRefillAt && inObs <= existingRefillAt && incomingLastPt) {
          const existingRefillDtMin = Math.max(0, Math.min(maxDt, Math.round((existingRefillAt - startSec) / 60)));
          const postStartUsed = earliestPostRefillUsed(existingPts, existingShiftMin, maxDt, existingRefillDtMin);
          if (incomingLastUsed > (postStartUsed !== null ? postStartUsed : existingCurUsed)) {
            stalePreRefill = true;
          }
        }

        let source;
        let mergedPts;
        let lastObservedSec;
        let maxUsedTenths;
        let refillAtSec;

        if (stalePreRefill) {
          source = existingSource || incomingSource;
          mergedPts = existingPts;
          lastObservedSec = existingObs;
          maxUsedTenths = existing.max_used_tenths || 0;
          refillAtSec = existingRefillAt;
        } else {
          source = (!existing || incomingRank > existingRank) ? incomingSource : existingSource;
          refillAtSec = existingRefillAt;

          if (incomingRefillAt > 0 && incomingSource !== 'log429' && incomingLastPt) {
            if (!existing || existingRefillAt === 0) {
              if (!existing || inObs > existingObs || incomingRefillAt >= existingObs - 300 || isMidCycleQuotaDrop(existingCurUsed, incomingLastUsed)) {
                refillAtSec = incomingRefillAt;
              }
            } else if (incomingRefillAt > existingRefillAt && inObs > existingObs && isMidCycleQuotaDrop(existingCurUsed, incomingLastUsed)) {
              refillAtSec = incomingRefillAt;
            } else {
              refillAtSec = Math.min(existingRefillAt, incomingRefillAt);
            }
          } else if (existing && incomingRefillAt === 0 && incomingSource !== 'log429' && incomingLastPt) {
            const implicitFreshOk = inObs > existingObs
              && (incomingLastUsed === 0
                ? (incomingRank >= existingRank || (inObs - existingObs) >= 300)
                : (inObs - existingObs) >= 300);
            if (implicitFreshOk && incomingLastDt >= existingLastDt && isMidCycleQuotaDrop(existingCurUsed, incomingLastUsed)) {
              refillAtSec = Math.max(startSec, Math.min(resetSec, inObs));
            }
          }

          if (refillAtSec > 0) {
            const refillDtMin = Math.max(0, Math.min(maxDt, Math.round((refillAtSec - startSec) / 60)));
            let filteredExistingPts = existingPts;
            if (refillAtSec > existingRefillAt) {
              filteredExistingPts = existingPts.filter((pt) => {
                if (!Array.isArray(pt) || pt.length !== 2) return false;
                if (typeof pt[0] !== 'number' || !Number.isFinite(pt[0])) return false;
                const dt = Math.max(0, Math.min(maxDt, Math.round(pt[0] + existingShiftMin)));
                return dt < refillDtMin;
              });
            } else if (existingRefillAt > 0 && refillAtSec < existingRefillAt) {
              const prevRefillDtMin = Math.max(0, Math.min(maxDt, Math.round((existingRefillAt - startSec) / 60)));
              filteredExistingPts = existingPts.filter((pt) => {
                if (!Array.isArray(pt) || pt.length !== 2) return false;
                if (typeof pt[0] !== 'number' || !Number.isFinite(pt[0])) return false;
                const dt = Math.max(0, Math.min(maxDt, Math.round(pt[0] + existingShiftMin)));
                return dt < refillDtMin || dt >= prevRefillDtMin;
              });
            }

            let effectiveIncomingPts = incomingPts;
            let effectiveIncomingShiftMin = incomingShiftMin;
            if (rawIncomingRefillAt > 0) {
              const inMaxDt = Math.max(0, Math.round(number(win.windowMin))) + 15;
              let origIncomingRefillDtMin = Math.max(0, Math.min(inMaxDt, Math.round((rawIncomingRefillAt - win.startSec) / 60)));
              let maxOrigRawDt = -1;
              for (const pt of incomingPts) {
                if (!Array.isArray(pt) || pt.length !== 2) continue;
                if (typeof pt[0] !== 'number' || !Number.isFinite(pt[0]) || typeof pt[1] !== 'number' || !Number.isFinite(pt[1])) continue;
                const normRawDt = Math.max(0, Math.min(inMaxDt, Math.round(pt[0])));
                if (normRawDt > maxOrigRawDt) maxOrigRawDt = normRawDt;
              }
              if (maxOrigRawDt >= 0 && maxOrigRawDt < origIncomingRefillDtMin) {
                origIncomingRefillDtMin = maxOrigRawDt;
              }
              const incomingRefillDtMin = incomingRefillAt > refillAtSec
                ? Math.max(0, Math.min(maxDt, Math.round((incomingRefillAt - startSec) / 60)))
                : refillDtMin;
              effectiveIncomingPts = [];
              for (const pt of incomingPts) {
                if (!Array.isArray(pt) || pt.length !== 2) continue;
                const rawDt = pt[0];
                const rawUsed = pt[1];
                if (typeof rawDt !== 'number' || !Number.isFinite(rawDt) || typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) continue;
                const normRawDt = Math.max(0, Math.min(inMaxDt, Math.round(rawDt)));
                const dt = Math.max(0, Math.min(maxDt, Math.round(rawDt + incomingShiftMin)));
                const used = Math.max(0, Math.min(1000, Math.round(rawUsed)));
                if (normRawDt < origIncomingRefillDtMin) {
                  if (dt < refillDtMin) effectiveIncomingPts.push([dt, used]);
                } else {
                  effectiveIncomingPts.push([Math.min(maxDt, Math.max(dt, incomingRefillDtMin)), used]);
                }
              }
              effectiveIncomingShiftMin = 0;
            } else if (incomingLastPt && incomingLastPt.dt < refillDtMin) {
              const inObsDtMin = Math.max(0, Math.min(maxDt, Math.round((inObs - startSec) / 60)));
              const snapFreshJitter = existingRefillAt > 0
                && hasExplicitObs
                && inObs > existingRefillAt
                && incomingLastPt.dt === refillDtMin - 1
                && inObsDtMin >= refillDtMin
                && (inObsDtMin - incomingLastPt.dt) <= 1;
              if (refillAtSec > existingRefillAt || snapFreshJitter) {
                effectiveIncomingPts = [];
                let replaced = false;
                for (const pt of incomingPts) {
                  if (!Array.isArray(pt) || pt.length !== 2) continue;
                  const rawDt = pt[0];
                  const rawUsed = pt[1];
                  if (typeof rawDt !== 'number' || !Number.isFinite(rawDt) || typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) continue;
                  const dt = Math.max(0, Math.min(maxDt, Math.round(rawDt + incomingShiftMin)));
                  const used = Math.max(0, Math.min(1000, Math.round(rawUsed)));
                  if (!replaced && dt === incomingLastPt.dt && used === incomingLastPt.used) {
                    effectiveIncomingPts.push([refillDtMin, used]);
                    replaced = true;
                  } else {
                    effectiveIncomingPts.push([dt, used]);
                  }
                }
                effectiveIncomingShiftMin = 0;
              }
            }

            mergedPts = mergeQuotaPoints(
              filteredExistingPts,
              effectiveIncomingPts,
              maxPts,
              windowMin,
              effectiveIncomingShiftMin,
              existingShiftMin,
              refillDtMin
            );
            maxUsedTenths = mergedPts.length > 0 ? mergedPts[mergedPts.length - 1][1] : 0;
          } else {
            mergedPts = mergeQuotaPoints(
              existingPts,
              incomingPts,
              maxPts,
              windowMin,
              incomingShiftMin,
              existingShiftMin
            );
            const ptsMax = mergedPts.length > 0 ? mergedPts[mergedPts.length - 1][1] : 0;
            maxUsedTenths = Math.min(1000, Math.max(existing?.max_used_tenths || 0, ptsMax));
          }
          lastObservedSec = Math.max(existingObs, inObs);
        }

        const nextPayload = {
          poolLabel,
          source,
          ...(refillAtSec > 0 ? { refillAtSec } : {}),
          pts: mergedPts,
          devices
        };
        const info = this.stmtUpsertQuotaWindow.run(
          win.provider, accountKey, pool, kind, windowKey,
          startSec, resetSec, windowMin, plan, maxUsedTenths, lastObservedSec,
          JSON.stringify(nextPayload)
        );
        if (info.changes > 0) changed = true;
        count += 1;
      }

      if (nowMs - this._lastQuotaPruneMs >= QUOTA_PRUNE_INTERVAL_MS || nowMs < this._lastQuotaPruneMs) {
        const pruneInfo = this.stmtPruneQuotaWindows.run(cutoffSec);
        if (pruneInfo.changes > 0) changed = true;
        this._lastQuotaPruneMs = nowMs;
      }

      this.db.exec('COMMIT');
      return { changed, count };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readQuotaWindows(nowMs = Date.now()) {
    const cutoffSec = Math.floor(nowMs / 1000) - QUOTA_RETENTION_SEC;
    const rows = this.stmtReadQuotaWindows.all(cutoffSec);
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      let payload;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        payload = {};
      }
      const refillAtSec = (
        typeof payload?.refillAtSec === 'number'
        && Number.isSafeInteger(payload.refillAtSec)
        && payload.refillAtSec > 0
      ) ? payload.refillAtSec : 0;
      out[i] = {
        provider: r.provider,
        accountKey: r.account_key,
        pool: r.pool,
        windowKind: r.window_kind,
        windowKey: r.window_key,
        startSec: r.start_sec,
        resetSec: r.reset_sec,
        windowMin: r.window_min,
        plan: r.plan || '',
        maxUsedTenths: r.max_used_tenths || 0,
        lastObservedSec: r.last_observed_sec || 0,
        refillAtSec,
        poolLabel: typeof payload?.poolLabel === 'string' && payload.poolLabel ? payload.poolLabel : r.pool,
        source: typeof payload?.source === 'string' && QUOTA_SOURCES.has(payload.source) ? payload.source : 'oauth',
        pts: Array.isArray(payload?.pts) ? payload.pts : [],
        devices: payload?.devices && typeof payload.devices === 'object' ? payload.devices : {}
      };
    }
    return out;
  }

  readAccounts(userId, kind = 'daily', deviceId) {
    const key = kind === 'daily' ? 'date' : 'month';
    if (deviceId !== undefined) {
      const rows = this.stmtReadAccountsDevice.all(userId, deviceId, kind);
      const out = {};
      for (const row of rows) {
        let list = out[row.account_key];
        if (!list) {
          list = [];
          out[row.account_key] = list;
        }
        list.push(normalizeStoredAccountRow(JSON.parse(row.payload), key));
      }
      return out;
    }
    const rows = this.stmtReadAccountsUser.all(userId, kind);
    const grouped = Object.create(null);
    for (const row of rows) {
      let buckets = grouped[row.account_key];
      if (!buckets) {
        buckets = Object.create(null);
        grouped[row.account_key] = buckets;
      }
      accumulateAccountRow(buckets, JSON.parse(row.payload), key);
    }
    const out = {};
    for (const accountKey of Object.keys(grouped)) {
      out[accountKey] = sortedBucketValues(grouped[accountKey]);
    }
    return out;
  }

  listAccountKeys() {
    return this.stmtListAccountKeys.all().map((r) => r.account_key);
  }

  read(userId, kind = 'daily', deviceId) {
    const key = kind === 'daily' ? 'date' : 'month';
    if (deviceId !== undefined) {
      const rows = this.stmtReadHistoryDevice.all(userId, deviceId, kind);
      const out = new Array(rows.length);
      for (let i = 0; i < rows.length; i++) {
        out[i] = normalizeStoredHistoryRow(JSON.parse(rows[i].payload), key);
      }
      return out;
    }
    const rows = this.stmtReadHistoryUser.all(userId, kind);
    const buckets = Object.create(null);
    for (const { payload } of rows) {
      accumulateHistoryRow(buckets, JSON.parse(payload), key);
    }
    return sortedBucketValues(buckets);
  }

  readAllSnapshotData() {
    const deviceHistory = Object.create(null);
    const userHistoryBuckets = Object.create(null);

    for (const row of this.stmtScanAllHistory.all()) {
      const { user_id: userId, device_id: deviceId, kind, payload } = row;
      if (kind !== 'daily' && kind !== 'monthly') continue;
      const key = kind === 'daily' ? 'date' : 'month';
      const parsed = normalizeStoredHistoryRow(JSON.parse(payload), key);

      let uDevs = deviceHistory[userId];
      if (!uDevs) {
        uDevs = Object.create(null);
        deviceHistory[userId] = uDevs;
      }
      let devEntry = uDevs[deviceId];
      if (!devEntry) {
        devEntry = { daily: [], monthly: [] };
        uDevs[deviceId] = devEntry;
      }
      devEntry[kind].push(parsed);

      let uBuckets = userHistoryBuckets[userId];
      if (!uBuckets) {
        uBuckets = { daily: Object.create(null), monthly: Object.create(null) };
        userHistoryBuckets[userId] = uBuckets;
      }
      accumulateHistoryRow(uBuckets[kind], parsed, key);
    }

    const userHistory = Object.create(null);
    for (const userId of Object.keys(userHistoryBuckets)) {
      userHistory[userId] = {
        daily: sortedBucketValues(userHistoryBuckets[userId].daily),
        monthly: sortedBucketValues(userHistoryBuckets[userId].monthly)
      };
    }

    const deviceAccountHistory = Object.create(null);
    const userAccountBuckets = Object.create(null);
    const accountKeySet = new Set();

    for (const row of this.stmtScanAllAccountHistory.all()) {
      const { user_id: userId, device_id: deviceId, account_key: accountKey, kind, payload } = row;
      if (accountKey !== 'unattributed') accountKeySet.add(accountKey);
      if (kind !== 'daily' && kind !== 'monthly') continue;
      const key = kind === 'daily' ? 'date' : 'month';
      const parsed = normalizeStoredAccountRow(JSON.parse(payload), key);

      if (kind === 'monthly') {
        let uDevs = deviceAccountHistory[userId];
        if (!uDevs) {
          uDevs = Object.create(null);
          deviceAccountHistory[userId] = uDevs;
        }
        let devAccts = uDevs[deviceId];
        if (!devAccts) {
          devAccts = Object.create(null);
          uDevs[deviceId] = devAccts;
        }
        let list = devAccts[accountKey];
        if (!list) {
          list = [];
          devAccts[accountKey] = list;
        }
        list.push(parsed);
      }

      let uAcct = userAccountBuckets[userId];
      if (!uAcct) {
        uAcct = { daily: Object.create(null), monthly: Object.create(null) };
        userAccountBuckets[userId] = uAcct;
      }
      let acctBuckets = uAcct[kind][accountKey];
      if (!acctBuckets) {
        acctBuckets = Object.create(null);
        uAcct[kind][accountKey] = acctBuckets;
      }
      accumulateAccountRow(acctBuckets, parsed, key);
    }

    const userAccountHistory = Object.create(null);
    for (const userId of Object.keys(userAccountBuckets)) {
      const out = { daily: {}, monthly: {} };
      for (const kind of ['daily', 'monthly']) {
        const byAcct = userAccountBuckets[userId][kind];
        for (const accountKey of Object.keys(byAcct)) {
          out[kind][accountKey] = sortedBucketValues(byAcct[accountKey]);
        }
      }
      userAccountHistory[userId] = out;
    }

    return {
      accountKeys: [...accountKeySet].sort(),
      deviceHistory,
      deviceAccountHistory,
      userHistory,
      userAccountHistory
    };
  }

  close() {
    this.db.close();
  }
}

module.exports = {
  HistoryArchive,
  mergeAccountRows,
  normalizeAccountReattributionRule,
  normalizeAccountReattributionRules,
  resolveAccountReattribution
};
