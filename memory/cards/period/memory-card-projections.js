// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { cardMarkdownPath, isCardStaleFromFiles, monthDayKeys,
  matchesLegacyEdit, readCardMarkdown, renderCardMarkdown, sha256, writeCardMarkdown } = require('./memory-card-files.js');
const fs = require('node:fs');
const { addDays } = require('../../../core/history/memory-time.js');
const path = require('node:path');
const { readJsonl } = require('./memory-card-index-io');

function readMaterializedCards(ports) {
  const cards = readJsonl(ports.cardsFile).filter((entry) => entry?.type === 'memory-card');
  const latestIndexes = new Map();
  cards.forEach((card, index) => {
    const key = `${card.cardType}:${card.period?.key}`;
    const priorIndex = latestIndexes.get(key);
    if (priorIndex == null || Number(card.version) > Number(cards[priorIndex].version)) {
      latestIndexes.set(key, index);
    }
  });
  for (const index of latestIndexes.values()) {
    const card = cards[index];
    const readOverride = () => ports.latestHumanOverride(card.cardType, card.period.key);
    let humanOverride = readOverride();
    let markdown = readCardMarkdown(
      ports.directory,
      card.cardType,
      card.period.key,
      ports.memoryPolicy,
    );
    const desiredCard = humanOverride
      ? { ...card, content: humanOverride.content }
      : card;
    const desiredRevision = sha256(renderCardMarkdown(desiredCard, ports.memoryPolicy));
    const markdownMatches = markdown?.revision === desiredRevision;
    const staleAutomaticMarkdown = Boolean(
      markdown
      && !humanOverride
      && !markdownMatches
      && ports.isTrackedAutomaticMarkdown(card, markdown),
    );
    const reapply = humanOverride && !markdownMatches
      && !matchesLegacyEdit(desiredCard, markdown?.revision, ports.memoryPolicy);
    let materializationFailed = false;
    let materializationReason = null;
    if (reapply) materializationReason = 'reapply-human-override';
    else if (staleAutomaticMarkdown) materializationReason = 'repair-stale-automatic-markdown';
    else if (!markdown) materializationReason = 'materialize-jsonl-card';

    if (materializationReason) {
      try {
        const result = writeCardMarkdown({
          directory: ports.directory,
          memoryPolicy: ports.memoryPolicy,
          card: desiredCard,
          actor: reapply ? ports.memoryPolicy.actors.humanOverride : ports.memoryPolicy.actors.materialize,
          reason: materializationReason,
          onlyIfMissing: !markdown && !reapply,
          isSnapshotCurrent(revision) {
            const latest = readOverride();
            const current = revision === (markdown?.revision ?? null)
              && latest?.overrideId === humanOverride?.overrideId;
            humanOverride = latest;
            return current;
          },
        });
        if (result.conflict) {
          markdown = result.current;
          materializationReason = null;
        } else {
          markdown = result;
        }
      } catch (error) {
        markdown = null;
        materializationFailed = true;
        const action = reapply ? '人工覆盖层物化' : '卡片 Markdown 补写';
        ports.log(`[memory] ${action}失败 ${card.cardType}:${card.period.key}：${diagnosticError(error)}`);
      }
    }
    if (materializationReason && markdown) {
      ports.recordCoverage({
        cardType: card.cardType,
        period: card.period,
        sourceIds: card.sourceIds,
        status: 'complete',
        cardId: card.id,
        reason: materializationReason,
      });
    }
    if (markdown) {
      cards[index] = {
        ...card,
        content: humanOverride?.content ?? markdown.content,
        filePath: markdown.filePath,
        fileRevision: markdown.revision,
        fileUpdatedAt: markdown.mtime,
        humanOverride: Boolean(humanOverride),
        humanOverrideId: humanOverride?.overrideId || null,
        humanOverrideAt: humanOverride?.createdAt || null,
        humanOverrideBaseCardId: humanOverride?.baseCardId || null,
      };
    } else if (humanOverride || materializationFailed) {
      cards[index] = {
        ...card,
        content: humanOverride?.content ?? card.content,
        fileMaterializationPending: true,
        humanOverride: Boolean(humanOverride),
        humanOverrideId: humanOverride?.overrideId || null,
        humanOverrideAt: humanOverride?.createdAt || null,
        humanOverrideBaseCardId: humanOverride?.baseCardId || null,
      };
    }
  }
  return cards;
}

function isStoredCardStale(ports, card) {
  const latestCoverage = ports.latestCoverage(card?.cardType, card?.period?.key);
  if (latestCoverage?.status === 'invalidated') return true;
  const stale = isCardStaleFromFiles({
    directory: ports.directory,
    foldLogDir: ports.foldLogDir,
    card,
    memoryPolicy: ports.memoryPolicy,
  });
  if (!stale || !['week', 'month'].includes(card?.cardType)) return stale;
  return !ports._childrenOnlyRematerialized(card);
}
// 文件时间只能提示内容可能变化。物化格式更新也会刷新文件时间，若据此判过期，会让正文未变的周期卡无故退出上下文。
// 这里只在下级文件内容确实还是本卡当初取材的那一版时放行；人工改过、重新生成
// 过、折叠日志变过，照旧算过期。
function onlyChildMaterializationsChanged(ports, card) {
  const createdAt = Date.parse(card?.createdAt || '');
  if (!Number.isFinite(createdAt) || !card?.period?.key) return false;
  const changedAfterCard = (filePath) => {
    try { return fs.statSync(filePath).mtimeMs > createdAt + 1000; } catch (_) { return false; }
  };
  const weekDays = (weekKey) => Array.from({ length: 7 }, (_, offset) => addDays(weekKey, offset));
  if (card.cardType === 'week' && ports.foldLogDir) {
    if (weekDays(card.period.key).some((dayKey) => changedAfterCard(path.join(ports.foldLogDir, `${dayKey}.md`)))) {
      return false;
    }
  }
  const material = (card.cardType === 'week' ? weekDays(card.period.key) : monthDayKeys(card.period.key))
    .map((key) => ['day', key]);
  const rawLatest = new Map();
  for (const entry of readJsonl(ports.cardsFile)) {
    if (entry?.type !== 'memory-card') continue;
    const key = `${entry.cardType}:${entry.period?.key}`;
    const prior = rawLatest.get(key);
    if (!prior || Number(entry.version) > Number(prior.version)) rawLatest.set(key, entry);
  }
  const builtFrom = new Set((card.sourceIds || []).map(String));
  for (const [childType, key] of material) {
    if (!changedAfterCard(cardMarkdownPath(ports.directory, childType, key, ports.memoryPolicy))) continue;
    if (ports.latestHumanOverride(childType, key)) return false;
    const child = rawLatest.get(`${childType}:${key}`);
    if (!child || !builtFrom.has(String(child.id))) return false;
    const markdown = readCardMarkdown(ports.directory, childType, key, ports.memoryPolicy);
    if (!markdown || markdown.content !== String(child.content || '').trim()) return false;
  }
  return true;
}

module.exports = { readMaterializedCards, isStoredCardStale, onlyChildMaterializationsChanged };
