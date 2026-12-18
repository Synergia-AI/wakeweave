// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const { estimateTokens } = require('../../core/text/token-estimate.js');
const { assertNoControlPlaneArtifact } = require('./control-plane-boundary.js');
const { renderSummaryFallback, uncoveredSummaryHistory } = require('./memory-summary-coverage.js');

function buildTurnMemory({ readSnapshot, summaryHistory, memoryCards, usesVerifiedCards, targetTokens,
  reservedTokens, followups, recallEventTool, searchMemoryTool, log }) {
  // The chat process only reads the worker's compiled, immutable snapshot.
  // Missing or damaged snapshots fall back to the local fold history; never rebuild here.
  const availableMemoryTokens = Math.max(0, targetTokens - reservedTokens);
  const snapshotMemory = readSnapshot();
  const compiledMemory = snapshotMemory;
  if (snapshotMemory && estimateTokens(snapshotMemory.text) > availableMemoryTokens) {
    log(`[memory] 完整 worker 快照超过本轮目标水位剩余 ${availableMemoryTokens} tokens；保留整块记忆，不按软水位裁剪`);
  }
  assertNoControlPlaneArtifact(compiledMemory?.text || '', 'compiled memory');
  const foldedSummaryFallback = renderSummaryFallback(
    summaryHistory,
    '此前对话摘要（worker 快照暂不可用，保留现有全部摘要；不代表归档卡片已加载）',
  );
  const uncoveredSummaries = snapshotMemory
    ? uncoveredSummaryHistory(summaryHistory, snapshotMemory, memoryCards)
    : { entries: [], indexes: [], reason: null };
  const uncoveredSummaryBlock = renderSummaryFallback(
    uncoveredSummaries.entries,
    uncoveredSummaries.reason === 'unproven-snapshot'
      ? '当前 worker 快照没有逐条覆盖证明，保守补入现有摘要（可能与旧快照部分重复，但不丢失）'
      : 'worker 快照生成后新增或改写的摘要（快照覆盖外，立即保留）',
    uncoveredSummaries.indexes,
  );
  // 将记忆系统使用方式交代给模型，避免它猜测有哪些材料和工具。
  // 跟着卡片一起注入——他手里拿的是摘要层，详情在事件卡里，取法必须写明白。
  const names = requirePersonaSection('names');
  const memoryManual = compiledMemory?.text
    ? '\n\n【你的记忆系统·怎么用】\n'
      + '下面这些卡是**摘要层**，不是完整记录：月卡概括一个月，周卡概括一周，'
      + '日卡像日记那样讲完一天，当天的分段摘要是最近几小时的压缩。'
      + '它们都是「讲得完整但不够细」——具体某件事的细节、时间线与逐字原话，'
      + '都不在这里，在**事件卡**里。\n'
      + '日卡/周卡/月卡正文里出现的 `[EVT-20260917-07-xxx]` 就是事件卡编号，'
      + '那是一个可以展开的入口，不是装饰。\n'
      + (recallEventTool
        ? '· 想展开某个编号：`recall_event` 传 `select=<编号>` 取回那张卡的全文'
          + '（摘要、时间线、经过、目前的落点、仍未解决、逐字原话）；\n'
          + '· 不记得编号：`recall_event` 传 `query=<关键词>`，先拿到一批候选的**摘要**，'
          + '看准了再用 select 展开；日期类问题只认它返回的 dates 集合，'
          + '集合为空就说不知道，别补一个。\n'
        : '')
      + (searchMemoryTool
        ? '· 想在整棵记忆树里全文搜（事件卡/日周月卡/折叠日志）：`search_memory`。'
          + '它命中多时**第一步只给地图**（哪些文件命中多少次）外加一个 `cursor`——'
          + '地图不是答案，要原文得带着那个 cursor 再调一次：`cursor`+`paths=[文件路径]` '
          + '取某几个文件的命中行，`cursor`+`mode="inspect"`+`matchIndices=[编号]` '
          + '取某几条命中的上下文（编号抄结果里 {match #N} 的 N），'
          + '`cursor`+`mode="summary"` 翻下一页。cursor 逐字照抄，续取时不要再传 pattern。\n'
        : '')
      + requirePersonaSection('memory').MEMORY_RECALL_CUE
      // 日卡分简要和详细两版。
      + requirePersonaSection('memory').MEMORY_DAY_DETAIL_GUIDE
      + '事件卡里的「仍未解决」是活的：那些事没有结束，不要当成已经翻篇。\n'
      + requirePersonaSection('memory').MEMORY_MANUAL_LOCATION
    : '';
  let followupBlock = '';
  if (followups && compiledMemory?.text) {
    try {
      followupBlock = '\n\n【还欠着】（事项账当前状态：一事一单，办完、不用了的已经关掉。'
        + '只有这里列的才是真欠着的事；卡片里的「未收尾」「未了的线头」是故事没讲完，不是待办）\n'
        + followups.renderOpen();
      // 长期承诺单列并随每轮上下文附送。
      const standing = followups.renderStanding({ empty: '' });
      if (standing) {
        followupBlock += '\n\n【长期约定】（以后一直照着做的约定：不是待办，不会勾掉，平常就这样做）\n' + standing;
      }
    } catch (error) {
      log(`[followup] 读事项账失败，这轮不带：${diagnosticError(error)}`);
    }
  }
  const memoryBlock = usesVerifiedCards
    ? (compiledMemory?.text
      ? `${memoryManual}\n\n【${names.agent} 分层连续记忆·完整卡】\n${compiledMemory.text}${uncoveredSummaryBlock}${followupBlock}`
      : foldedSummaryFallback)
    : compiledMemory?.text
      ? `${memoryManual}\n\n【${names.agent} 分层连续记忆】\n${compiledMemory.text}${uncoveredSummaryBlock}${followupBlock}`
      : renderSummaryFallback(
        summaryHistory,
        `此前对话摘要（按时间顺序，保留现有全部 ${summaryHistory.length} 次折叠；不代表归档卡片已加载）`,
      );
  return { memoryBlock, memoryManual, uncoveredSummaryBlock, followupBlock, compiledMemory };
}

module.exports = { buildTurnMemory };
