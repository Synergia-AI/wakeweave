// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { providerFailureDetails } = require('../openai-compatible/provider-http-diagnostics.js');
const BUSY_TIMEOUT_MS = 3000;
const QUOTA_MS = 12 * 60 * 60 * 1000;
const PROBE_LEASE_MS = 120000; // Probe HTTP timeout is 30s; fencing survives owner exit.
// 探测没得到「没额度」的明确答复（断网、超时、上游 5xx、探测进程被杀）不说明额度还没回来，
// 原来也一律再关 12 小时；记忆服务那边同一个库是 15 分钟。只有明确答复没额度才等 12 小时，其余 15 分钟后再探。
const PROBE_RETRY_MS = 15 * 60 * 1000;
function stationForUrl(url, credential) {
  const parsed = new URL(url);
  const secret = String(credential || '');
  if (!secret) throw new Error('helper station credential missing');
  const hostHash = createHash('sha256')
    .update(parsed.host.toLowerCase())
    .digest('hex').slice(0,24);
  const credentialHash = createHash('sha256')
    .update(secret)
    .digest('hex').slice(0,24);
  // 同一站点的不同账号/密钥不能共享“没额度”状态；只存不可逆指纹，绝不落原密钥。
  return `site_${hostHash}_cred_${credentialHash}`;
}
function isQuotaExhausted(error) {
  const { message, providerCode } = providerFailureDetails(error);
  const text = String(message || error || '') + ' ' + String(providerCode || '');
  // 硅基流动欠费只回一个 HTTP 402、没有文字，原来认不出来，每次都白打一枪。
  if (Number(error?.status) === 402 || /^HTTP 402\b/.test(String(message || ''))) return true;
  return /insufficient[ _-]*(?:account[ _-]*)?(?:credits?|balance|quota|funds)|(?:usage|quota|credits?|balance|subscription)[ _-]*(?:is[ _-]*)?(?:exhausted|depleted|used[ _-]*up)|(?:daily|weekly|monthly|subscription)[^\n]{0,60}(?:limit|quota)[^\n]{0,30}(?:exceeded|exhausted)|(?:exceeded|exhausted)[^\n]{0,40}(?:daily|weekly|monthly|subscription)[^\n]{0,30}(?:limit|quota)|额度(?:已)?(?:用尽|耗尽)|余额不足/i.test(text);
}
class HelperQuotaStore {
  constructor(file, now = Date.now) {
    this.file = path.resolve(file); this.now = now;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}; PRAGMA synchronous=FULL;`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS helper_quota(
      station TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0,
      disabled_until INTEGER NOT NULL DEFAULT 0, probe_id TEXT,
      probe_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS helper_quota_events(
      seq INTEGER PRIMARY KEY, station TEXT NOT NULL, at INTEGER NOT NULL,
      kind TEXT NOT NULL, generation INTEGER NOT NULL, until_at INTEGER NOT NULL);`);
    if (fs.statSync(this.file).uid === process.getuid()) fs.chmodSync(this.file, 0o660);
  }
  _transaction(station, operation) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(station)) throw new Error('invalid helper station');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR IGNORE INTO helper_quota(station) VALUES (?)').run(station);
      const result = operation(this.db.prepare('SELECT * FROM helper_quota WHERE station=?').get(station));
      this.db.exec('COMMIT'); return result;
    } catch (error) {
      // SQLITE_FULL 等错误可能已自动回滚，保留最初的 SQLite 诊断。
      if (this.db.isTransaction) {
        try { this.db.exec('ROLLBACK'); } catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      throw error;
    }
  }
  _event(station, kind, generation, until) {
    this.db.prepare('INSERT INTO helper_quota_events(station,at,kind,generation,until_at) VALUES (?,?,?,?,?)')
      .run(station, this.now(), kind, generation, until);
  }
  admission(station) {
    return this._transaction(station, row => ({
      allowed: row.disabled_until === 0,
      until: Number(row.disabled_until), generation: Number(row.generation),
      probeDue: row.disabled_until > 0 && row.disabled_until <= this.now(),
    }));
  }
  disable(station) {
    return this._transaction(station, row => {
      if (row.disabled_until > this.now() && !row.probe_id) return Number(row.disabled_until);
      const until = this.now() + QUOTA_MS;
      this.db.prepare('UPDATE helper_quota SET generation=generation+1,disabled_until=?,probe_id=NULL,probe_until=0 WHERE station=?').run(until, station);
      this._event(station, 'quota_disabled', Number(row.generation)+1, until);
      return until;
    });
  }
  claimProbe(station) {
    return this._transaction(station, row => {
      const now=this.now();
      if (!row.disabled_until || row.disabled_until > now || row.probe_until > now) return null;
      // A lost probe is not evidence either way; try again after the short retry wait.
      if (row.probe_id) {
        const until=now+PROBE_RETRY_MS;
        this.db.prepare('UPDATE helper_quota SET generation=generation+1,disabled_until=?,probe_id=NULL,probe_until=0 WHERE station=?').run(until,station);
        this._event(station,'probe_owner_lost',Number(row.generation)+1,until);
        return null;
      }
      const id=randomUUID();
      this.db.prepare('UPDATE helper_quota SET probe_id=?,probe_until=? WHERE station=?').run(id,now+PROBE_LEASE_MS,station);
      this._event(station,'probe_started',Number(row.generation),Number(row.disabled_until));
      return {id,generation:Number(row.generation)};
    });
  }
  finishProbe(station, ticket, success, { quotaAnswer = true } = {}) {
    return this._transaction(station, row => {
      if (row.probe_id !== ticket?.id || Number(row.generation)!==ticket.generation || row.probe_until<=this.now()) return false;
      const until=success ? 0 : this.now()+(quotaAnswer ? QUOTA_MS : PROBE_RETRY_MS);
      this.db.prepare('UPDATE helper_quota SET generation=generation+1,disabled_until=?,probe_id=NULL,probe_until=0 WHERE station=?').run(until,station);
      this._event(station,success?'probe_recovered':'probe_failed',Number(row.generation)+1,until);
      return true;
    });
  }
  releaseProbe(station, ticket, { waitForLock = true } = {}) {
    if (!waitForLock) this.db.exec('PRAGMA busy_timeout=0;');
    try {
      return this._transaction(station, row => {
        if (row.probe_id !== ticket.id || Number(row.generation) !== ticket.generation) return false;
        this.db.prepare('UPDATE helper_quota SET probe_id=NULL,probe_until=0 WHERE station=?').run(station);
        this._event(station, 'probe_released', ticket.generation, Number(row.disabled_until));
        return true;
      });
    } finally {
      if (!waitForLock) this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS};`);
    }
  }
  close() { this.db.close(); }
}
module.exports={HelperQuotaStore,isQuotaExhausted,stationForUrl,QUOTA_MS,PROBE_LEASE_MS};
