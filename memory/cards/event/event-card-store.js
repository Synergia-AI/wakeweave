// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const path = require('node:path');
const fs = require('node:fs');
const { acquireInstanceLock } = require('../../../core/durable/instance-lock.js');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { parseEventRecord, parseCommand } = require('../../../core/durable/source-revision-json.js');
const { createHash } = require('node:crypto');
const { normalizeGenerationRoutes,
  describeGenerationRoutes, hasFallbackGenerationRoute } = require('../period/memory-card-generation-route.js');
const { commandProof } = require('./event-card-command-proof');
const { appendVerifiedSourceWithdrawal,
  appendVerifiedSourceCommand } = require('./event-card-source-commands');
const { readJsonl, appendIndexLine } = require('./event-card-index-io');
const { attemptRowsSinceReset, resetEventAttempts, beginEventAttempt,
  finishEventAttempt, materializePendingIssues, pendingEventIssues } = require('./event-card-attempts');
const { cancelEventAttempt, recoverEventAttemptCancellations } = require('./event-attempt-cancellation.js');
const { slugify, CARD_SCHEMA_VERSION, extractCardSummary } = require('./event-card-format');

// 事件卡的文件和索引存储。
//
// 事件卡是最小叙事单位：一事一卡、五段式、含时间线与逐字关键原话（msgRef 可溯）。
// events-index.jsonl 按只追加的方式记录 revision，
// supersedes），`事件卡/<id>.md` 是当前视图的物化——open 事件"续写"= 新 revision
// + 重新物化，永不原地覆盖唯一历史版本。
//
// 事件卡不占常驻上下文，通过检索或召回按需调取。日、周、月卡用
// [EVT-…] 编号挂钩它。

const INDEX_FILE = 'events-index.jsonl';

const CARD_DIR = '事件卡';


class EventCardStore {
  constructor({ directory, now = () => Date.now(), log = () => {}, revisionsCacheTtlMs = 60_000 } = {}) {
    if (!directory) throw new Error('EventCardStore 缺少 directory');
    this.directory = path.resolve(directory);
    this.indexFile = path.join(this.directory, INDEX_FILE);
    this.cardDir = path.join(this.directory, CARD_DIR);
    this.now = now;
    this.log = log;
    this.revisionsCacheTtlMs = Number.isFinite(revisionsCacheTtlMs) && revisionsCacheTtlMs >= 0 ? revisionsCacheTtlMs : 60_000;
    this._revisionsCacheTimer = null;
    fs.mkdirSync(this.cardDir, { recursive: true, mode: 0o700 });
    this.reconcileMaterializedCards();
  }

  _scheduleRevisionsCacheEvict() {
    if (this._revisionsCacheTimer) clearTimeout(this._revisionsCacheTimer);
    if (this.revisionsCacheTtlMs === 0) { this._revisionsCache = null; this._revisionsCacheTimer = null; return; }
    this._revisionsCacheTimer = setTimeout(() => {
      this._revisionsCache = null;
      this._revisionsCacheTimer = null;
    }, this.revisionsCacheTtlMs);
    this._revisionsCacheTimer.unref?.();
  }

  _withIndexLock(action) {
    const lock = acquireInstanceLock(path.join(this.directory, '.events-index-write.lock'));
    this._indexWriteHeld = true;
    try { return action(); } finally {
      this._indexWriteHeld = false;
      lock.release();
    }
  }

  // This is an owner-host command, not a semantic reviewer or a public API.
  // The trusted host validates authorization and canonical binding separately.
  appendSourceRevisionCommand(command) {
    // Compatibility Number-object callers cannot recover already-rounded data.
    return JSON.parse(JSON.stringify(this._appendSourceCommand(command, commandProof(command))));
  }

  appendSourceRevisionJsonCommand(text) {
    const command = parseCommand(text);
    return JSON.stringify(this._appendSourceCommand(command, commandProof(command, { lossless: true })));
  }

  appendSourceWithdrawalJsonCommand(text) {
    return appendVerifiedSourceWithdrawal({
      _withIndexLock: (...args) => this._withIndexLock(...args), indexFile: this.indexFile,
      cardDir: this.cardDir, _materialize: (...args) => this._materialize(...args),
      _materializePendingIssues: (...args) => this._materializePendingIssues(...args),
      now: (...args) => this.now(...args),
    }, text);
  }

  _appendSourceCommand(command, proof) {
    return appendVerifiedSourceCommand({
      _withIndexLock: (...args) => this._withIndexLock(...args), indexFile: this.indexFile,
      cardDir: this.cardDir, _materialize: (...args) => this._materialize(...args),
      now: (...args) => this.now(...args),
    }, command, proof);
  }

  // 事件进程空闲时一轮要把索引整读约 110 遍（每天约 41 分钟 CPU）。按文件的 inode、大小、
  // 修改时间缓存解析结果，文件一变（本进程或别的进程追加）就重读；返回数组副本，调用方照旧随便排序、反转。
  revisions() {
    let stat = null;
    try { stat = fs.statSync(this.indexFile); } catch (_) { this._revisionsCache = null; return []; }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (this._revisionsCache?.key !== key) {
      this._revisionsCache = { key, records: readJsonl(this.indexFile) };
      this._reconcileRecords(this._revisionsCache.records);
    }
    const records = this._revisionsCache.records.slice();
    this._scheduleRevisionsCacheEvict();
    return records;
  }

  reconcileMaterializedCards() {
    let stat = null;
    try { stat = fs.statSync(this.indexFile); } catch (_) { return 0; }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (this._revisionsCache?.key !== key) {
      this._revisionsCache = { key, records: readJsonl(this.indexFile) };
    }
    const repaired = this._reconcileRecords(this._revisionsCache.records);
    this._scheduleRevisionsCacheEvict();
    return repaired;
  }

  _reconcileRecords(records) {
    const latest = new Map();
    for (const record of records || []) {
      if (record?.type !== 'event-card' || !record.eventId) continue;
      const prev = latest.get(record.eventId);
      if (!prev || Number(record.revision) > Number(prev.revision)) latest.set(record.eventId, record);
    }
    let repaired = 0;
    const expectedLine = (rev, sup) => `revision: ${rev}${sup ? `（supersedes ${sup}）` : ''}`;
    for (const record of latest.values()) {
      const file = path.join(this.cardDir, `${record.eventId}.md`);
      let ok = false;
      try {
        const head = fs.readFileSync(file, 'utf8').split('\n', 4);
        ok = head[0] === `id: ${record.eventId}` && head[1] === expectedLine(record.revision, record.supersedes)
          && head[2] === `status: ${record.status}`;
      } catch (_) { ok = false; }
      if (!ok) {
        if (!this._indexWriteHeld) {
          // 锁外的快照只用来发现异常。写者可能已追加并物化更新的一版。
          try {
            return this._withIndexLock(() => this._reconcileRecords(readJsonl(this.indexFile)));
          } catch (error) {
            if (error.code !== runtimeName('instanceLockError')) throw error;
            // 写者正忙，普通读取仍返回快照，下一次读取重新核对。
            this._revisionsCache.key = null;
            return 0;
          }
        }
        try {
          this._materialize(record);
          repaired += 1;
        } catch (error) {
          this.log(`[event-card] 补物化失败 ${record.eventId}: ${diagnosticError(error)}`);
        }
      }
    }
    return repaired;
  }

  // 每个事件 id 的最新 revision；最新 revision 为 superseded 的事件不再生效
  // （被重拆批替换的旧卡——append-only 不删history，只是退出当前视图）
  effectiveEvents() {
    const latest = new Map();
    for (const record of this.revisions()) {
      if (record?.type !== 'event-card') continue;
      const prev = latest.get(record.eventId);
      if (!prev || Number(record.revision) > Number(prev.revision)) latest.set(record.eventId, record);
    }
    return [...latest.values()].filter((record) => record.status !== 'superseded');
  }

  withdrawnEvents() {
    const latest = new Map();
    for (const record of this.revisions()) {
      if (record?.type !== 'event-card') continue;
      if (!latest.has(record.eventId) || Number(record.revision) > Number(latest.get(record.eventId).revision)) {
        latest.set(record.eventId, record);
      }
    }
    return [...latest.values()].filter((record) => record.status === 'superseded'
      && record.sourceWithdrawalCommand?.protocol === 'source-withdrawal-command-v1');
  }

  openEvents() {
    return this.effectiveEvents().filter((e) => e.status === 'open');
  }

  latestPlan(dayKey) {
    return [...this.revisions()].reverse().find(
      (record) => record?.type === 'event-plan' && record.dayKey === dayKey,
    ) || null;
  }

  eventSelection(key, lower, upper) {
    const row = [...this.revisions()].reverse().find(
      (record) => record?.type === 'event-selection' && record.key === key,
    );
    if (!row || !Array.isArray(row.indices)
      || row.indices.some((index) => !Number.isInteger(index) || index < lower || index > upper)) return null;
    return [...new Set(row.indices)].sort((a, b) => a - b);
  }

  saveEventSelection(key, indices, lower, upper) {
    return this._withIndexLock(() => {
      const saved = this.eventSelection(key, lower, upper);
      if (saved !== null) return saved;
      const selected = [...new Set(indices)].filter((index) => Number.isInteger(index)
        && index >= lower && index <= upper).sort((a, b) => a - b);
      appendIndexLine(this.indexFile, `${JSON.stringify({
        type: 'event-selection', schema: 1, key, indices: selected,
        createdAt: new Date(this.now()).toISOString(),
      })}\n`);
      return selected;
    });
  }

  _attemptRowsSinceReset(dayKey, eventId) {
    return attemptRowsSinceReset({
      revisions: (...args) => this.revisions(...args),
    }, dayKey, eventId);
  }

  resetEventAttempts(dayKey, eventId, reason) {
    return resetEventAttempts({
      _withIndexLock: (...args) => this._withIndexLock(...args), now: (...args) => this.now(...args),
      indexFile: this.indexFile,
      _materializePendingIssues: (...args) => this._materializePendingIssues(...args),
    }, dayKey, eventId, reason);
  }

  beginEventAttempt(dayKey, eventId, attemptDay) {
    return beginEventAttempt({
      _withIndexLock: (action) => this._withIndexLock(() => {
        const { unresolved } = recoverEventAttemptCancellations(this);
        return action(unresolved);
      }),
      _attemptRowsSinceReset: (...args) => this._attemptRowsSinceReset(...args),
      _finishEventAttempt: (...args) => this._finishEventAttempt(...args),
      now: (...args) => this.now(...args), indexFile: this.indexFile,
    }, dayKey, eventId, attemptDay);
  }

  finishEventAttempt(attempt, completed, needsAttention = false) {
    return this._withIndexLock(() => this._finishEventAttempt(attempt, completed, needsAttention));
  }

  cancelEventAttempt(attempt, options) {
    return cancelEventAttempt(this, attempt, options);
  }

  recoverEventAttemptCancellations({ report = false } = {}) {
    const recovery = this._withIndexLock(() => recoverEventAttemptCancellations(this));
    return report ? recovery : recovery.confirmed;
  }

  _finishEventAttempt(attempt, completed, needsAttention) {
    return finishEventAttempt({
      now: (...args) => this.now(...args), indexFile: this.indexFile,
      _materializePendingIssues: (...args) => this._materializePendingIssues(...args),
    }, attempt, completed, needsAttention);
  }

  _materializePendingIssues() {
    return materializePendingIssues({
      directory: this.directory, pendingEventIssues: (...args) => this.pendingEventIssues(...args),
    });
  }

  pendingEventIssues() {
    return pendingEventIssues({
      revisions: (...args) => this.revisions(...args),
      effectiveEvents: (...args) => this.effectiveEvents(...args),
      withdrawnEvents: (...args) => this.withdrawnEvents(...args),
    });
  }

  // Persist the whole accepted split before writing the first card. A later
  // failure can retry only missing items instead of treating one success as
  // proof that the entire day was settled.
  appendPlan(dayKey, sourceDigest, events) {
    return this._withIndexLock(() => this._appendPlan(dayKey, sourceDigest, events));
  }

  _appendPlan(dayKey, sourceDigest, events) {
    const prior = this.latestPlan(dayKey);
    if (prior) return prior;
    const prefix = `EVT-${String(dayKey).replace(/-/g, '')}`;
    const existingIds = new Set(this.revisions()
      .filter((record) => record?.type === 'event-card' && String(record.eventId).startsWith(prefix))
      .map((record) => record.eventId));
    let nextNumber = existingIds.size + 1;
    const items = events.map((event) => ({
      ...event,
      eventId: event.continues || `${prefix}-${String(nextNumber++).padStart(2, '0')}-${slugify(event.title)}`,
    }));
    const record = {
      type: 'event-plan', schema: 1, dayKey, sourceDigest, items,
      createdAt: new Date(this.now()).toISOString(),
    };
    appendIndexLine(this.indexFile, `${JSON.stringify(record)}\n`);
    return record;
  }

  missingPlanItems(plan) {
    if (!plan) return [];
    const effective = new Map(this.effectiveEvents().map((event) => [event.eventId, event]));
    const withdrawn = new Map(this.withdrawnEvents().map((event) => [event.eventId, event]));
    return plan.items.filter((item) => !effective.get(item.eventId)?.dayKeys?.includes(plan.dayKey)
      && !withdrawn.get(item.eventId)?.dayKeys?.includes(plan.dayKey));
  }

  latestPlanRetry(dayKey) {
    return [...this.revisions()].reverse().find(
      (record) => record?.type === 'event-plan-retry' && record.dayKey === dayKey,
    ) || null;
  }

  deferPlanRetry(dayKey, nextRetryAt) {
    return this._withIndexLock(() => this._deferPlanRetry(dayKey, nextRetryAt));
  }

  _deferPlanRetry(dayKey, nextRetryAt) {
    appendIndexLine(this.indexFile, `${JSON.stringify({
      type: 'event-plan-retry', schema: 1, dayKey, nextRetryAt,
      createdAt: new Date(this.now()).toISOString(),
    })}\n`);
  }

  // 把一个事件标记为 superseded（被重拆批替换）：append 一条 status='superseded'
  // 的 revision——履历全保留，只退出 effectiveEvents 当前视图。物化 md 同步更新
  // 卡头，正文原样保留（人类随时能翻到旧卡说了什么）。
  markSuperseded(eventId, options) {
    return this._withIndexLock(() => this._markSuperseded(eventId, options));
  }

  _markSuperseded(eventId, { reason = 'replaced-by-backfill' } = {}) {
    const prior = [...readJsonl(this.indexFile, parseEventRecord)]
      .reverse()
      .find((r) => r?.type === 'event-card' && r.eventId === eventId);
    if (!prior) throw new Error(`markSuperseded：事件不存在 ${eventId}`);
    if (prior.status === 'superseded') return { duplicate: true, eventId };
    const record = {
      ...prior,
      revision: Number(prior.revision) + 1,
      supersedes: `${prior.eventId}@r${prior.revision}`,
      status: 'superseded',
      generatedBy: reason,
      createdAt: new Date(this.now()).toISOString(),
    };
    appendIndexLine(this.indexFile, `${JSON.stringify(record)}\n`);
    this._materialize(record);
    return { duplicate: false, eventId, revision: record.revision };
  }

  // span 与该天（UTC 窗口 [startAt, endAt]）相交的最新事件
  eventsTouchingSpan(startAt, endAt) {
    return this.effectiveEvents().filter(
      (e) => String(e.span?.endAt || '') >= String(startAt) && String(e.span?.startAt || '') <= String(endAt),
    );
  }

  nextEventId(dayKey, title) {
    const prefix = `EVT-${String(dayKey).replace(/-/g, '')}`;
    // 序号按全史不同 id 计（含 superseded）：被替换的旧卡退出视图后序号不复用，
    // 免得新旧两套「EVT-…-01-」在履历里指着不同的事
    const existing = new Set(
      this.revisions()
        .filter((r) => r?.type === 'event-card' && String(r.eventId).startsWith(prefix))
        .map((r) => r.eventId),
    );
    const nn = String(existing.size + 1).padStart(2, '0');
    return `${prefix}-${nn}-${slugify(title)}`;
  }

  // 追加一个 revision 并物化当前视图。content 为完整正文（不含文件头）。
  // summary 是检索层（anchor-memory 的 text/context 双层：摘要负责被搜到与判断
  // 值不值得展开，全文负责对质）。缺省从正文的「摘要」节解析。
  appendRevision(input) {
    return this._withIndexLock(() => this._appendRevision(input));
  }

  _appendRevision({
    eventId,
    title,
    status = 'open',
    span,
    participants = [],
    chatIds = [],
    dayKeys = [],
    content,
    summary = null,
    quoteEvidence = 'verified', // verified | partial | none
    intimate = true,
    generatedBy = null,
    generationRoutes = [],
  }) {
    if (!eventId || !String(content || '').trim()) throw new Error('event revision 缺少 eventId/content');
    const prior = this.effectiveEvents().find((e) => e.eventId === eventId) || null;
    // 退役卡不在 effectiveEvents 中，但修订链仍须从全史最大版本继续。
    const revisionPrior = this.revisions().reduce((latest, record) => {
      if (record?.type !== 'event-card' || record.eventId !== eventId) return latest;
      return !latest || Number(record.revision) > Number(latest.revision) ? record : latest;
    }, null);
    const record = {
      type: 'event-card',
      // schema 1 = 旧五段式（时间/参与者/背景/经过/结果与意义）
      // schema 2 = 三层形状（摘要 + 时间线 + 经过 + 目前的落点 + 仍未解决 + 关键原话）
      // 新生成的卡统一用 v2。保留已有 v1，重拆完成后以 markSuperseded 标记。
      //            批量回填期间禁止改结构——版本号让「哪批按哪版生成」成为可查事实。
      schema: CARD_SCHEMA_VERSION,
      eventId,
      revision: revisionPrior ? Number(revisionPrior.revision) + 1 : 1,
      supersedes: revisionPrior ? `${revisionPrior.eventId}@r${revisionPrior.revision}` : null,
      title: String(title || prior?.title || eventId),
      status,
      span,
      participants: [...new Set(participants.map(String).filter(Boolean))],
      chatIds: [...new Set(chatIds.map(String).filter(Boolean))],
      dayKeys: [...new Set(dayKeys.map(String).filter(Boolean))].sort(),
      summary: String(summary || extractCardSummary(content) || '').trim(),
      quoteEvidence,
      intimate: intimate !== false,
      contentSha256: createHash('sha256').update(String(content)).digest('hex'),
      content: String(content),
      generatedBy,
      generationRoutes: normalizeGenerationRoutes(generationRoutes),
      createdAt: new Date(this.now()).toISOString(),
    };
    appendIndexLine(this.indexFile, `${JSON.stringify(record)}\n`);
    this._materialize(record);
    return record;
  }

  _materialize(record) {
    const header = [
      `id: ${record.eventId}`,
      `revision: ${record.revision}${record.supersedes ? `（supersedes ${record.supersedes}）` : ''}`,
      `status: ${record.status}`,
      `span: ${record.span?.startAt || '?'} → ${record.span?.endAt || '?'}（UTC；东八区 +8h）`,
      `days: ${record.dayKeys.join(', ')}`,
      `schema: v${record.schema}${record.schema >= 2 ? '（三层形状：摘要/全文/逐字证据）' : '（旧五段式）'}`,
      `participants: ${record.participants.join(', ') || '-'}`,
      `intimate: ${record.intimate !== false}`,
      `generatedBy: ${describeGenerationRoutes(record.generationRoutes)}`,
      hasFallbackGenerationRoute(record.generationRoutes)
        ? '⚠️兜底档（亲密段可能被净化，待核验或重折）' : null,
      record.quoteEvidence === 'none' ? '⚠️ 本卡无逐字证据（transcript 取回为空），全文不含引号原话' : null,
      '---',
      '',
    ].filter((line) => line !== null).join('\n');
    const file = path.join(this.cardDir, `${record.eventId}.md`);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    fs.writeFileSync(tmp, `${header}${record.content}\n`, { mode: 0o600 });
    const fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(this.cardDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (_) { /* 部分文件系统不支持目录 fsync */ }
  }
}


module.exports = { CARD_SCHEMA_VERSION, EventCardStore, extractCardSummary, slugify };
