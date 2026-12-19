// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const {
  DEFAULT_MAX_BYTES: DEFAULT_MANIFEST_MAX_BYTES,
  DEFAULT_MAX_RECORDS: DEFAULT_MANIFEST_MAX_RECORDS,
} = require('../../core/durable/compile-manifest-journal.js');
const { SemanticMemoryPipeline, stableHash } = require('./semantic-memory-pipeline.js');
const { verifyClaimsInMicroBatches } = require('./semantic-memory-batch-verifier.js');
const { SemanticProjectionBuilder } = require('./semantic-memory-projections.js');
const { SemanticMemoryStore } = require('./semantic-memory-store.js');
const { normalizeMemoryPolicy } = require('../../core/config/memory-policy.js');
const { createSemanticEntityResolver } = require('./semantic-memory-entities.js');
const { rawMessageSourceEquivalent, analyzePacketSourceCoverage } = require('./semantic-source-identity.js');
const { registerSourceEntities, baseEntitiesFromPolicy, BASE_ENTITIES, activeEntityRegistry, dynamicEntityId } = require('./semantic-source-entities.js');
const { projectionText } = require('./semantic-projection-readout.js');
const { inspectFullReadiness } = require('./semantic-cutover-readiness.js');
const { safeFileSegment, markdownForProjection, atomicWritePrivateText } = require('./semantic-projection-markdown.js');
const { compileSemanticContext } = require('./semantic-context-compiler.js');
const { enqueuePacket, enqueuePacketBatch } = require('./semantic-packet-intake.js');
const { processPacketRecord } = require('./semantic-packet-processor.js');
const { SemanticQueueJournal } = require('./semantic-queue-journal.js');
const { lookupVerifiedPeriod } = require('./semantic-period-lookup.js');
const { SemanticQueueSchedule } = require('./semantic-queue-schedule.js');
const { verifyPacketStep, ensurePacketBatch } = require('./semantic-packet-verification.js');
const { foldRounds, verifiedTextForPackets } = require('./semantic-fold-projection.js');

const MODES = new Set(['off', 'shadow', 'cards', 'full']);

function verificationPorts(manager) {
  return {
    enabled: () => manager.enabled(),
    readPacket: id => manager.store.packet(id),
    nextPending: options => manager._nextPending(options),
    queueRecord: id => manager._queueRecord(id),
    processRecord: record => manager._processQueueRecord(record),
  };
}

class SemanticMemoryManager {
  constructor({
    directory,
    mode = 'off',
    entities = null,
    memoryPolicy = {},
    extract,
    verify,
    verifyBatch = null,
    verifyHighRisk,
    verifyHighRiskBatch = null,
    verifierMode = 'serial',
    batchMaxClaims = 4,
    batchMaxVerdictFields = 20,
    batchHighRisk = false,
    render = null,
    verifySentence = null,
    extractorModel = 'unknown',
    extractorPromptVersion = 'semantic-extractor-v1',
    recentWeekCount = 4,
    verifiedRecentWeekCount = 0,
    verifiedCurrentWeekDays = false,
    verifyPolicy = 'eager',
    contextTokenBudget = 180_000,
    manifestMaxRecords = DEFAULT_MANIFEST_MAX_RECORDS,
    manifestMaxBytes = DEFAULT_MANIFEST_MAX_BYTES,
    estimateTokens = (text) => Math.ceil(String(text || '').length / 2),
    clock = () => new Date().toISOString(),
    log = console.log,
    testHooks = null,
    storeType = null,
    humanResolutionLabel = null,
  } = {}) {
    if (!MODES.has(String(mode))) throw new Error(`未知 semantic memory mode：${mode}`);
    if (!directory) throw new Error('SemanticMemoryManager 缺少 directory');
    this.directory = path.resolve(directory);
    this.mode = String(mode);
    this.memoryPolicy = normalizeMemoryPolicy(memoryPolicy);
    this.clock = clock;
    this.log = log;
    this.testHooks = testHooks;
    this.recentWeekCount = Math.max(1, Number(recentWeekCount) || 4);
    // 默认按需核验。移除常驻投影后，常规卡模式下的后台核验结果也不参与折叠。继续逐包调用模型会持续消耗额度，却没有当前消费者。
    // 唯一出口是 memory_lookup_verified 这个要主动调的工具，日志里 8 次。
    // 也就是说每天 600+ 次核验，是在为一个几乎没人按的按钮做预先全量体检。
    //
    // 'eager'（旧行为）：任何时候队列里有包就抽取+核验，攒多少消化多少。
    // 'on-demand'：平时一个包都不动；只有被 requestPeriod() 点名的时段才消化。
    // 抽取与核验逻辑、fail-closed 契约、投影构建全部不动——改的只是「什么时候开工」。
    // 数据一条不丢：inbox.jsonl 是 durable 的，包一直排队等着，随时可以补跑。
    this.verifyPolicy = verifyPolicy === 'on-demand' ? 'on-demand' : 'eager';
    this.schedule = new SemanticQueueSchedule({
      readIndex: () => this._queueIndex(), readRecord: id => this._queueRecord(id), timePolicy: () => this.memoryPolicy.time,
      verifyPolicy: () => this.verifyPolicy,
    });
    // 可核验层单独的「带几周周投影」，缺省 0 = 不带（见 compile() 里的长注释）。
    // 与上面的 recentWeekCount（完整卡层带几周周卡）是两件事，不要混。
    this.verifiedRecentWeekCount = Math.max(
      0,
      Number.isFinite(Number(verifiedRecentWeekCount)) ? Number(verifiedRecentWeekCount) : 0,
    );
    // 本周日投影默认不进入每轮上下文，避免逐日累积后超过完整卡层。持久化投影仍可在网页读取，也可用 lookup_verified_memory 按需核对。
    this.verifiedCurrentWeekDays = verifiedCurrentWeekDays === true;
    this.contextTokenBudget = Math.max(1000, Number(contextTokenBudget) || 180_000);
    this.manifestMaxRecords = Math.max(1, Number(manifestMaxRecords) || DEFAULT_MANIFEST_MAX_RECORDS);
    this.manifestMaxBytes = Math.max(1024, Number(manifestMaxBytes) || DEFAULT_MANIFEST_MAX_BYTES);
    this.estimateTokens = estimateTokens;
    this.queueFile = path.join(this.directory, 'inbox.jsonl');
    this.queueStateFile = path.join(this.directory, 'inbox-state.json');
    this.compileManifestFile = path.join(this.directory, 'compile-manifests.jsonl');
    this.baseEntities = (entities || baseEntitiesFromPolicy(this.memoryPolicy))
      .map((entity) => ({ ...entity }));
    this.entityResolver = createSemanticEntityResolver({ entities: this.baseEntities });
    this.store = new SemanticMemoryStore({
      directory: this.directory,
      mode: this.mode,
      storeType: storeType || this.memoryPolicy.records.semanticStoreType,
      humanResolutionLabel: humanResolutionLabel
        || this.memoryPolicy.records.humanResolutionLabel,
      clock,
      log,
    });
    this.store.initialize({ entities: this.baseEntities });
    this.sourceEntities = this.store.entities().entities || this.baseEntities;
    this.entities = activeEntityRegistry(this.sourceEntities);
    this.pipeline = new SemanticMemoryPipeline({
      store: this.store,
      entities: this.entities,
      sourceEntities: this.sourceEntities,
      extract,
      verify,
      verifyHighRisk,
      verifyClaims: verifierMode === 'microbatch' && typeof verifyBatch === 'function'
        ? (claims, packet) => verifyClaimsInMicroBatches({
            claims,
            packet,
            entities: this.entities,
            verifyBatch,
            verifySingle: verify,
            verifyHighRiskBatch: batchHighRisk ? verifyHighRiskBatch : null,
            verifyHighRiskSingle: verifyHighRisk,
            requireSecondaryHighRisk: true,
            maxClaims: batchMaxClaims,
            maxVerdictFields: batchMaxVerdictFields,
          })
        : null,
      extractorModel,
      extractorPromptVersion,
      requireSecondaryHighRisk: true,
      memoryPolicy: this.memoryPolicy,
      clock,
      log,
    });
    this.projections = new SemanticProjectionBuilder({
      store: this.store,
      render,
      verifySentence,
      memoryPolicy: this.memoryPolicy,
      clock,
      log,
    });
    this._maintenance = null;
    this.journal = new SemanticQueueJournal(this.queueFile, this.queueStateFile, clock, testHooks);
  }

  get _queueIndexCache() { return this.journal?.peek() || null; }

  enabled() {
    return this.mode !== 'off';
  }

  effectiveCards() {
    return this.mode === 'cards' || this.mode === 'full';
  }

  // 可核验事实不随每轮上下文携带，避免旧周的逐句投影持续占用预算。保留带证据的结果，查询需要时按时段返回。
  //
  // 这个方法就是那个口子：给一个日期或周一日期，把那一段的已核验句子取出来。
  // 只读，不改任何状态；有条数上限，不会把 1,776 句一次性糊回上下文里。
  // 查询为了数待整理片段会把整份 inbox.jsonl 建成 _queueIndexCache；
  // 进来前没有这份缓存的，查完就放掉，不让一次查询把它常驻到进程退出。结果不变。
  lookupVerified(args = {}) {
    const hadQueueCache = Boolean(this._queueIndexCache);
    try {
      return this._lookupVerifiedOnce(args);
    } finally {
      if (!hadQueueCache) this.journal?.release();
    }
  }

  _lookupVerifiedOnce(args) {
    return lookupVerifiedPeriod({
      store: this.store, verifyPolicy: this.verifyPolicy,
      pendingCount: key => this.pendingCountForPeriod(key),
      requestPeriod: key => this.requestPeriod(key),
    }, args);
  }

  effectiveVerifiedFold() {
    return this.mode === 'full';
  }

  _queue() { return this.journal.records(); }

  queueStatus() {
    const index = this._queueIndex();
    return {
      total: index.latest.size,
      actionable: index.actionablePacketIds.size,
      counts: Object.fromEntries(index.counts),
      earliestRetryAt: this.earliestPendingRetryAt(),
    };
  }

  _queueIndex() { return this.journal.index(); }

  _queueRecord(packetId) { return this.journal.record(packetId); }

  _appendQueueRecords(records, options) { return this.journal.append(records, options); }

  _appendQueue(record) {
    return this._appendQueueRecords([{
      schemaVersion: 1,
      ...record,
      updatedAt: this.clock(),
    }]);
  }

  _ensureEntities(rawMessages) {
    const sourceEntities = registerSourceEntities(rawMessages, this.store, this.entityResolver, this.clock);
    this.sourceEntities = sourceEntities;
    this.entities = activeEntityRegistry(sourceEntities);
    this.pipeline.useEntityRegistry(sourceEntities, this.entities);
    return this.entities;
  }

  enqueue(packetInput) {
    return enqueuePacket(packetInput, {
      enabled: () => this.enabled(),
      findRecord: id => this._queueRecord(id),
      ensureEntities: items => this._ensureEntities(items),
      appendRecord: record => this._appendQueue(record),
    });
  }

  enqueueMany(packetInputs, {
    queueClass = 'historical',
  } = {}) {
    return enqueuePacketBatch(packetInputs, { queueClass }, {
      enabled: () => this.enabled(),
      findRecord: id => this._queueRecord(id),
      sourceRecords: messages => this.journal.sourceRecords(messages),
      ensureEntities: items => this._ensureEntities(items),
      now: () => this.clock(),
      commitRecords: records => this._appendQueueRecords(records),
    });
  }

  // 一个待处理记录属于哪些时段（日 key 与所在周的周一 key）。
  _recordPeriods(record) { return this.schedule.periodsFor(record); }

  // 点名一个时段去整理。'all' = 把全部积压补跑（主人想清历史欠账时用）。
  // 返回该时段当前有多少个待处理片段。只登记，不在这里开工——
  // 真正的消化仍由后台 scheduler 在下一次唤醒时按原路径进行，
  // 卡片与核验共用后台队列。若同步处理，长任务会占住队列，推迟群聊回复。
  requestPeriod(period) { return this.schedule.requestPeriod(period); }

  requestedPeriods() { return this.schedule.requestedPeriods(); }

  pendingCountForPeriod(period) { return this.schedule.pendingCountForPeriod(period); }

  _nextPending(options) { return this.schedule.nextPending(options); }

  async _processQueueRecord(record) {
    return processPacketRecord(record, {
      store: this.store,
      pipeline: this.pipeline,
      getTimePolicy: () => this.memoryPolicy.time,
      projections: this.projections,
      materialize: projection => this.materialize(projection),
      appendRecord: next => this._appendQueue(next),
      now: () => this.clock(),
    });
  }

  // 队列里尚未到期的最早重试时间。scheduler 用它决定「现在没活干，但过一会儿
  // 有」时该睡多久：固定 30 秒的重试 timer 只覆盖第一次失败，退避一旦翻到
  // 60 秒以上，醒来时 _nextPending 仍然为空，worker 就此睡死，那个包只能等下
  // 一条真实消息把它顺带唤醒——深夜无消息时会挂起数小时。
  earliestPendingRetryAt() { return this.schedule.earliestPendingRetryAt(); }

  async maintainPacketsStep(ids) { return verifyPacketStep(verificationPorts(this), ids); }

  async maintainOne() {
    if (!this.enabled()) return { status: 'disabled' };
    if (this._maintenance) return { status: 'busy' };
    const record = this._nextPending();
    if (!record) {
      // 按需模式、又没人点名时不能报 nextRetryAt：调度器会照它续定时器，而队列里
      // 那些早已过期的 retry 记录若被无条件轮询，会被夹成极短间隔并持续空转。
      // 它不花钱（这一轮压根不调模型），但会白烧 CPU、刷日志。真到要整理时，
      // requestPeriod() 点名后照常按 nextRetryAt 退避重试。
      const idleAndUnrequested = this.verifyPolicy === 'on-demand'
        && !this.schedule.hasRequests();
      return {
        status: 'idle',
        nextRetryAt: idleAndUnrequested ? null : this.earliestPendingRetryAt(),
      };
    }
    this._maintenance = this._processQueueRecord(record);
    try {
      return await this._maintenance;
    } finally {
      this._maintenance = null;
    }
  }

  queuePartialReview(packetId) {
    const id = String(packetId || '');
    if (!id) throw new Error('partial review 缺少 packetId');
    if (this._maintenance) {
      return { status: 'busy', packetId: id, duplicate: false };
    }
    const packet = this.store.packet(id, { applyReviews: false });
    if (!packet) throw new Error(`semantic packet 不存在：${id}`);
    if (packet.status !== 'partial') {
      return { status: 'not-partial', packetId: id, duplicate: true };
    }
    const reviews = this.store.packetReviews().filter((review) => String(review.packetId) === id);
    if (reviews.some((review) => Number(review.reviewAttempt || 0) >= 1)) {
      return { status: 'already-reviewed', packetId: id, duplicate: true };
    }
    const existing = this._queueRecord(id);
    if (!existing?.packet) throw new Error(`semantic packet 缺少 durable queue source：${id}`);
    this._appendQueue({
      ...existing,
      status: 'partial_review_pending',
      nextRetryAt: null,
      reviewAttempts: 0,
      reviewQueuedAt: this.clock(),
    });
    return { status: 'partial-review-pending', packetId: id, duplicate: false };
  }

  // 折叠前核验有独立时间预算。积压时只按失败次数上限会等很久，活跃历史仍会向硬上限增长。
  // 预算超出时抛 VERIFY_BUDGET_EXCEEDED。调用方报警并继续折叠，冷却后再补验。
  // 已经验完的包都已 durable 落盘，这一趟的功不会白费。
  async ensurePackets(ids, options) { return ensurePacketBatch(verificationPorts(this), ids, options); }

  async foldRounds(rounds) {
    return foldRounds(rounds, {
      fullMode: this.effectiveVerifiedFold(), ensurePackets: ids => this.ensurePackets(ids),
      projections: this.projections, materialize: p => this.materialize(p), store: this.store,
    });
  }

  // 读本批已核验的事实，供折叠摘要校对。
  // 与 foldRounds 走同一条投影构建路径（那条已在生产验证过），区别是：
  // 不 materialize、不 fail-closed —— 这里只是「读一份事实回去对照」，
  // 读不出来就放弃修正，绝不因此影响已经完成的折叠。
  async verifiedTextForPackets(packetIds) {
    return verifiedTextForPackets(packetIds, { enabled: this.enabled(), projections: this.projections });
  }

  invalidatePacket(packetId, reason = 'source_turn_rewound') {
    if (!this.enabled() || !packetId) return { status: 'disabled', patches: [] };
    // 按需流式筛选该 packet 的 claims，不在引擎进程内把整份大 claims.jsonl 常驻进 _journalIndexes。
    const targetClaims = typeof this.store.claimsForPacket === 'function'
      ? this.store.claimsForPacket(packetId)
      : this.store.claims({ applyPatches: false }).filter((claim) => String(claim.packetId) === String(packetId));
    const patches = [];
    for (const claim of targetClaims) {
      const patch = {
        patchId: `patch:${stableHash({
          packetId,
          targetId: claim.claimId,
          operation: 'invalidate',
          reason,
        })}`,
        targetType: 'claim',
        targetId: claim.claimId,
        operation: 'invalidate',
        reason: String(reason),
        author: 'bridge-native-rewind',
        createdAt: this.clock(),
      };
      this.store.appendPatch(patch);
      patches.push(patch.patchId);
    }
    const queued = this._queueRecord(packetId);
    if (queued && queued.status !== 'completed') {
      this._appendQueue({
        ...queued,
        status: 'cancelled',
        cancelledAt: this.clock(),
        cancelReason: String(reason),
      });
    }
    return {
      status: patches.length ? 'invalidated' : 'no_claims',
      packetId,
      patches,
    };
  }

  materialize(projection) {
    const effectiveProjection = this.store.projection(projection.projectionId) || projection;
    const folder = effectiveProjection.projectionType === 'day'
      ? this.memoryPolicy.files.dayDirectory
      : effectiveProjection.projectionType === 'week'
        ? this.memoryPolicy.files.weekDirectory
        : this.memoryPolicy.files.foldDirectory;
    const key = effectiveProjection.period?.key
      || effectiveProjection.packetId
      || effectiveProjection.projectionId;
    const filePath = path.join(this.directory, folder, `${safeFileSegment(key)}.md`);
    atomicWritePrivateText(filePath, markdownForProjection(effectiveProjection));
    return filePath;
  }

  compile({
    reservedTokens = 0,
    archiveText = '',
    archiveBlocks = [],
    carriedPacketIds = [],
  } = {}) {
    if (!this.effectiveCards()) return null;
    return compileSemanticContext({ reservedTokens, archiveText, archiveBlocks, carriedPacketIds }, {
      clock: () => this.clock(),
      timePolicy: this.memoryPolicy.time,
      weekCount: this.verifiedRecentWeekCount,
      showCurrentWeek: this.verifiedCurrentWeekDays,
      projectionsForPeriods: keys => this.store.projectionsForPeriods(keys),
      readEvidence: () => this.store.resolvedEvidenceState(),
      estimateTokens: text => this.estimateTokens(text),
      budget: this.contextTokenBudget,
      mode: this.mode,
      manifestFile: this.compileManifestFile,
      manifestRecords: this.manifestMaxRecords,
      manifestBytes: this.manifestMaxBytes,
      log: msg => this.log(msg),
    });
  }
}

module.exports = {
  BASE_ENTITIES,
  MODES,
  SemanticMemoryManager,
  activeEntityRegistry,
  atomicWritePrivateText,
  dynamicEntityId,
  createSemanticEntityResolver,
  inspectFullReadiness,
  analyzePacketSourceCoverage,
  markdownForProjection,
  projectionText,
  rawMessageSourceEquivalent,
  safeFileSegment,
};
