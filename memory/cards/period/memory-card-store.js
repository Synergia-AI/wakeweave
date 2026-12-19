// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const path = require('node:path');
const { normalizeMemoryPolicy } = require('../../../core/config/memory-policy.js');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { normalizeGenerationRoutes } = require('./memory-card-generation-route.js');
const { withMemorySyncLock, writeCardMarkdown } = require('./memory-card-files.js');
const { readJsonl, appendFsynced, sourceDigest } = require('./memory-card-index-io');
const { writeSettledCard, runCardSettlementIO } = require('./card-settlement-effect.js');
const { createCoverageIndex } = require('./memory-card-coverage-index');
const { readMaterializedCards, isStoredCardStale,
  onlyChildMaterializationsChanged } = require('./memory-card-projections');
const { beginHubCandidateIntent, finishHubCandidateIntent,
  recoverPendingHubCandidates, appendCardWithHubCandidate,
  appendHubCandidate } = require('./memory-card-hub-candidates');

class MemoryCardStore {
  constructor({ directory, foldLogDir = null, memoryPolicy = {}, log = console.log } = {}) {
    if (!directory) throw new Error('MemoryCardStore 缺少 directory');
    this.directory = path.resolve(directory);
    this.foldLogDir = foldLogDir ? path.resolve(foldLogDir) : null;
    this.memoryPolicy = normalizeMemoryPolicy(memoryPolicy);
    this.cardsFile = path.join(this.directory, 'cards.jsonl');
    this.coverageFile = path.join(this.directory, 'coverage.jsonl');
    this.hubCandidatesFile = path.join(this.directory, 'hub-candidates.jsonl');
    this.hubCandidateIntentsFile = path.join(this.directory, 'hub-candidate-intents.jsonl');
    this.humanOverridesFile = path.join(this.directory, 'human-overrides.jsonl');
    this.sourceArchiveEvidenceFile = path.join(this.directory, 'source-archive-evidence.jsonl');
    this.log = log;
    this._assertDirectoryLayoutMatches();
  }

  // 临时任务若漏传实际 memoryPolicy，会按缺省目录另铺一套卡片。复用同一策略可防止写出旧位置的副本。
  // 目录里已经有另一套名字的日卡目录、却没有这次配置的那个，就当场报错，一个文件都不写。
  _assertDirectoryLayoutMatches() {
    const mine = this.memoryPolicy.files.dayDirectory;
    if (!mine || fs.existsSync(path.join(this.directory, mine))) return;
    const other = ['日卡', 'day-cards'].find((name) => name !== mine && fs.existsSync(path.join(this.directory, name)));
    if (other) {
      throw new Error(`卡片目录 ${this.directory} 用的是「${other}」这套目录名，这次的配置却是「${mine}」——`
        + '多半是构造 MemoryCardManager/MemoryCardStore 时漏传了正式的 memoryPolicy，未写入任何文件');
    }
  }

  humanOverrides() {
    return readJsonl(this.humanOverridesFile)
      .filter((entry) => entry?.type === this.memoryPolicy.records.humanOverrideType);
  }

  archivedSourceIds() {
    return [...new Set(
      readJsonl(this.sourceArchiveEvidenceFile)
        .filter((entry) => entry?.type === 'memory-source-archive-evidence')
        .map((entry) => String(entry.sourceId || ''))
        .filter(Boolean),
    )].sort();
  }

  recordArchivedSourceEvidence({
    sourceId,
    cardIds = [],
    actor = 'system:source-archive-reconciliation',
    reason = 'source-no-longer-in-active-source-view',
  } = {}) {
    const id = String(sourceId || '').trim();
    const evidenceCardIds = [...new Set(cardIds.map(String).filter(Boolean))].sort();
    if (!id.startsWith('memory-source:')) throw new Error('archived source evidence 缺少 sourceId');
    if (!evidenceCardIds.length) throw new Error('archived source evidence 缺少 cardIds');
    if (this.archivedSourceIds().includes(id)) return { duplicate: true, sourceId: id };
    const entry = {
      type: 'memory-source-archive-evidence',
      schema: 1,
      sourceId: id,
      cardIds: evidenceCardIds,
      actor,
      reason,
      createdAt: new Date().toISOString(),
    };
    appendFsynced(this.sourceArchiveEvidenceFile, entry);
    return { duplicate: false, ...entry };
  }

  latestHumanOverride(cardType, periodKey) {
    let latest = null;
    for (const entry of this.humanOverrides()) {
      if (entry.cardType === cardType && entry.periodKey === periodKey) latest = entry;
    }
    return latest;
  }

  isTrackedAutomaticMarkdown(card, markdown) {
    if (!markdown?.revision) return false;
    const automaticActors = new Set([
      this.memoryPolicy.actors.automatic,
      this.memoryPolicy.actors.materialize,
    ]);
    return readJsonl(path.join(this.directory, 'file-revisions.jsonl')).some((entry) => (
      entry?.type === this.memoryPolicy.records.fileRevisionType
      && entry.layer === card.cardType
      && entry.periodKey === card.period.key
      && entry.afterHash === markdown.revision
      && automaticActors.has(entry.actor)
    ));
  }

  cards(coverage = this._coverageIndex()) {
    // 循环外一次性读取 overrides 与 file-revisions 建索引，消除每张卡整读两份 JSONL 的 O(N²) 磁盘 I/O。
    const overridesByKey = new Map();
    for (const entry of this.humanOverrides()) {
      overridesByKey.set(`${entry.cardType}\0${entry.periodKey}`, entry);
    }
    const automaticActors = new Set([
      this.memoryPolicy.actors.automatic,
      this.memoryPolicy.actors.materialize,
    ]);
    const trackedRevisions = new Set();
    for (const entry of readJsonl(path.join(this.directory, 'file-revisions.jsonl'))) {
      if (entry?.type === this.memoryPolicy.records.fileRevisionType && automaticActors.has(entry.actor)) {
        trackedRevisions.add(`${entry.layer}\0${entry.periodKey}\0${entry.afterHash}`);
      }
    }
    return readMaterializedCards({
      cardsFile: this.cardsFile,
      latestHumanOverride: (cardType, periodKey) => overridesByKey.get(`${cardType}\0${periodKey}`) || null,
      directory: this.directory,
      memoryPolicy: this.memoryPolicy,
      isTrackedAutomaticMarkdown: (card, markdown) => Boolean(
        markdown?.revision && trackedRevisions.has(`${card.cardType}\0${card.period.key}\0${markdown.revision}`),
      ),
      log: (...args) => this.log(...args),
      recordCoverage: (event) => this.recordCoverage(event, coverage, { requirePendingMaterialization: true }),
    });
  }

  coverageEvents() {
    return readJsonl(this.coverageFile).filter((entry) => entry?.type === 'coverage');
  }

  _coverageIndex() {
    return createCoverageIndex(() => this.coverageEvents(), () => {
      const stat = fs.statSync(this.coverageFile, { throwIfNoEntry: false });
      return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    });
  }

  latestCards(cardType = null, coverage = this._coverageIndex()) {
    const latest = new Map();
    for (const card of this.cards(coverage)) {
      if (cardType && card.cardType !== cardType) continue;
      const key = `${card.cardType}:${card.period?.key}`;
      const prior = latest.get(key);
      if (!prior || Number(card.version) > Number(prior.version)) latest.set(key, card);
    }
    return [...latest.values()].sort((a, b) => String(a.period?.startAt).localeCompare(String(b.period?.startAt)));
  }

  latestCard(cardType, periodKey, coverage = this._coverageIndex()) {
    return this.latestCards(cardType, coverage).find((card) => card.period?.key === periodKey) || null;
  }

  isCardStale(card, coverage = this._coverageIndex()) {
    return isStoredCardStale({
      latestCoverage: (type, key) => this.latestCoverage(type, key, coverage), directory: this.directory,
      foldLogDir: this.foldLogDir, memoryPolicy: this.memoryPolicy,
      _childrenOnlyRematerialized: (...args) => this._childrenOnlyRematerialized(...args),
    }, card);
  }

  _childrenOnlyRematerialized(card) {
    return onlyChildMaterializationsChanged({
      foldLogDir: this.foldLogDir, cardsFile: this.cardsFile, directory: this.directory,
      memoryPolicy: this.memoryPolicy,
      latestHumanOverride: (...args) => this.latestHumanOverride(...args),
    }, card);
  }

  effectiveCards(coverage = this._coverageIndex()) {
    return this.cards(coverage).filter((card) => !this.isCardStale(card, coverage));
  }

  // 手动作废并等待替换时，编译继续使用原卡，避免重写期间退回整天原料并挤占上下文。
  // 要不要重写仍按 isCardStale 判断，这里只管「这段时间上下文里放什么」。
  contextCards() {
    const coverage = this._coverageIndex();
    const effective = this.effectiveCards(coverage);
    const kept = coverage.keptCardIds();
    if (!kept.size) return effective;
    const covered = new Set(effective.map((card) => `${card.cardType}:${card.period?.key}`));
    const extra = [];
    for (const card of this.cards(coverage)) {
      if (!kept.has(card.id) || covered.has(`${card.cardType}:${card.period?.key}`)) continue;
      const latest = this.latestCard(card.cardType, card.period?.key, coverage);
      if (latest?.id === card.id) extra.push(card);
    }
    return extra.length ? [...effective, ...extra] : effective;
  }

  latestEffectiveCard(cardType, periodKey) {
    return this.effectiveCards()
      .filter((card) => card.cardType === cardType && card.period?.key === periodKey)
      .sort((left, right) => Number(right.version) - Number(left.version))[0] || null;
  }

  latestCoverage(cardType, periodKey, coverage = this._coverageIndex()) {
    return coverage.latest(cardType, periodKey);
  }

  appendHumanOverride({
    cardType,
    periodKey,
    content,
    baseCardId = null,
    actor = null,
    reason = 'hub-edit',
  } = {}) {
    const text = String(content || '').trim();
    if (!['day', 'week', 'month'].includes(cardType)) throw new Error(`未知 cardType：${cardType}`);
    if (!periodKey || !text) throw new Error('human override 缺少 periodKey/content');
    const createdAt = new Date().toISOString();
    const contentSha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    const override = {
      type: this.memoryPolicy.records.humanOverrideType,
      schema: 1,
      overrideId: `memory-override:${cardType}:${periodKey}:${contentSha256.slice(0, 16)}:${Date.now()}`,
      cardType,
      periodKey,
      baseCardId,
      content: text,
      contentSha256,
      actor: actor || this.memoryPolicy.actors.humanOverride,
      reason,
      createdAt,
    };
    appendFsynced(this.humanOverridesFile, override);
    return override;
  }

  appendCard({
    cardType,
    period,
    sourceIds,
    content,
    generationRoutes = [],
    userAddressPolicy = null,
    provenance = {},
    carryover = false,
    policy,
    detailedRef = null,
    // 写手挂了退回单版时记下来，写手回来后这张卡要重写。
    degraded = null,
  }) {
    const text = String(content || '').trim();
    if (!['day', 'week', 'month'].includes(cardType)) throw new Error(`未知 cardType：${cardType}`);
    if (!period?.key || !period.startAt || !period.endAt) throw new Error('card period 不完整');
    if (!text) throw new Error('拒绝写入空 memory card');
    const ids = [...new Set((sourceIds || []).map(String).filter(Boolean))].sort();
    if (!ids.length) throw new Error('memory card 缺少 sourceIds');
    const previous = this.latestCard(cardType, period.key);
    const digest = sourceDigest(ids);
    if (
      previous?.sourceDigest === digest
      && (previous?.policy || null) === (policy || null)
      && !this.isCardStale(previous)
      && !(previous.degraded && !degraded)
    ) {
      return { duplicate: true, card: previous };
    }
    const version = Number(previous?.version || 0) + 1;
    const card = {
      type: 'memory-card',
      schema: 1,
      id: `memory-card:${cardType}:${period.key}:v${version}:${digest.slice(0, 8)}`,
      cardType,
      version,
      period,
      sourceIds: ids,
      sourceDigest: digest,
      content: text,
      generationRoutes: normalizeGenerationRoutes(generationRoutes),
      contentSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      ...(userAddressPolicy && typeof userAddressPolicy === 'object'
        ? { userAddressPolicy: structuredClone(userAddressPolicy) }
        : {}),
      provenance,
      carryover: Boolean(carryover),
      policy: policy || null,
      // 日卡分两版后，卡本体是简要版，这里指向同一次生成的详细版文件。
      ...(detailedRef && typeof detailedRef === 'object' ? { detailedRef: { ...detailedRef } } : {}),
      ...(degraded && typeof degraded === 'object' ? { degraded: { ...degraded } } : {}),
      createdAt: new Date().toISOString(),
      ...(previous ? { supersedes: previous.id } : {}),
    };
    writeSettledCard(this.cardsFile, card, { status: 'generated',
      card: { id: card.id, cardType, period: { key: period.key } } },
    settlement => appendFsynced(this.cardsFile, card, { settlement }));
    let materializationError = null;
    try {
      const markdown = writeCardMarkdown({
        directory: this.directory,
        memoryPolicy: this.memoryPolicy,
        card,
        actor: this.memoryPolicy.actors.automatic,
        reason: previous ? 'card-new-version' : 'card-generated',
      });
      card.filePath = markdown.filePath;
      card.fileRevision = markdown.revision;
      card.fileUpdatedAt = markdown.mtime;
    } catch (error) {
      materializationError = error;
      card.fileMaterializationPending = true;
      this.log(`[memory] 卡片已进 JSONL，但 Markdown 同步失败 ${card.id}：${diagnosticError(error)}`);
    }
    this.recordCoverage({
      cardType,
      period,
      sourceIds: ids,
      status: materializationError ? 'materialization_pending' : 'complete',
      cardId: card.id,
      error: materializationError,
      reason: materializationError ? 'markdown-sync-failed' : null,
    });
    return { duplicate: false, card };
  }

  recordCoverage({
    cardType,
    period,
    sourceIds,
    status,
    cardId = null,
    error = null,
    nextRetryAt = null,
    reason = null,
    keepUntilReplaced = false,
  }, coverage = this._coverageIndex(), { requirePendingMaterialization = false } = {}) {
    const ids = [...new Set((sourceIds || []).map(String).filter(Boolean))].sort();
    const event = {
      type: 'coverage',
      schema: 1,
      cardType,
      period,
      sourceIds: ids,
      sourceDigest: sourceDigest(ids),
      status,
      cardId,
      error: error ? diagnosticError(error) : null,
      nextRetryAt,
      reason,
      ...(keepUntilReplaced ? { keepUntilReplaced: true } : {}),
      at: new Date().toISOString(),
    };
    return withMemorySyncLock(this.directory, () => {
      coverage.refresh();
      const previous = this.latestCoverage(cardType, period.key, coverage);
      if (requirePendingMaterialization
          && (previous?.status !== 'materialization_pending' || previous.cardId !== cardId)) return previous;
      if (
        previous
        && previous.status === event.status
        && previous.sourceDigest === event.sourceDigest
        && previous.nextRetryAt === event.nextRetryAt
        && Boolean(previous.keepUntilReplaced) === Boolean(event.keepUntilReplaced)
      ) return previous;
      appendFsynced(this.coverageFile, event);
      coverage.record(event);
      return event;
    }, { memoryPolicy: this.memoryPolicy });
  }

  uncoveredSourceIds(cardType, periodKey, sourceIds) {
    const covered = new Set(this.latestCard(cardType, periodKey)?.sourceIds || []);
    return [...new Set((sourceIds || []).map(String).filter(Boolean))]
      .filter((id) => !covered.has(id))
      .sort();
  }

  beginHubCandidateIntent(input) {
    return beginHubCandidateIntent({
      latestCard: (...args) => this.latestCard(...args),
      hubCandidateIntentsFile: this.hubCandidateIntentsFile,
    }, input);
  }

  finishHubCandidateIntent(intent) {
    return finishHubCandidateIntent({
      hubCandidateIntentsFile: this.hubCandidateIntentsFile,
    }, intent);
  }

  recoverPendingHubCandidates() {
    return recoverPendingHubCandidates({
      hubCandidateIntentsFile: this.hubCandidateIntentsFile, cardsFile: this.cardsFile,
      appendHubCandidate: (...args) => this.appendHubCandidate(...args),
      finishHubCandidateIntent: (...args) => this.finishHubCandidateIntent(...args),
    });
  }

  recoverSettledCard(entry) {
    const { cardType, period, sourceIds, id } = entry;
    const card = this.latestCard(cardType, period.key);
    const coverage = this.latestCoverage(cardType, period.key);
    // JSONL 已提交时也可能未走到覆盖日志。保留之后写入的覆盖决定和更新的卡。
    if (card?.id === id && coverage?.cardId !== id
        && (!coverage || Date.parse(coverage.at) < Date.parse(entry.createdAt))) {
      this.recordCoverage({ cardType, period, sourceIds, cardId: id,
        status: card.fileMaterializationPending ? 'materialization_pending' : 'complete' });
    }
    this.recoverPendingHubCandidates();
  }

  appendCardWithHubCandidate(input) {
    return runCardSettlementIO(() => appendCardWithHubCandidate({
      beginHubCandidateIntent: (...args) => this.beginHubCandidateIntent(...args),
      appendCard: (...args) => this.appendCard(...args),
      appendHubCandidate: (...args) => this.appendHubCandidate(...args),
      finishHubCandidateIntent: (...args) => this.finishHubCandidateIntent(...args),
    }, input));
  }

  appendHubCandidate(card) {
    return appendHubCandidate({
      hubCandidatesFile: this.hubCandidatesFile,
    }, card);
  }
}


module.exports = {
  MemoryCardStore,
  appendFsynced,
  readJsonl,
  sourceDigest,
};
