// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { HUB_BASE_DEFAULT, serviceForBase } = require('./memory-service.js');
const { normalizeHubContext } = require('./memory-context.js');
const { recallFocusAndWindow, groupTriggerText, splitPrelude, recallQueryText } = require('./hub-memory-group-window.js');
const {
  recallSignal,
  shouldRecall,
  stripRecallBoilerplate,
  shouldExpandSemantic,
} = require('./hub-memory-recall-query.js');
const {
  RECALL_TOP_K,
  reportRecallFailure,
  reportRecallStatus,
  formatRecallResult,
  submitRecallReceipt,
} = require('./hub-memory-recall-results.js');
const { buildHubRememberTool, buildHubSearchTool, buildHubGetTool } = require('./hub-memory-manual-tools.js');
const { buildHubWatchTool } = require('./hub-memory-watch.js');

const RECALL_TIMEOUT_MS = 3000;   // 召回是顺路搭车，拖不起——3 秒拿不到就算了
const SEMANTIC_TIMEOUT_MS = 15000; // 既有向量通道；失败保留已完成的 FTS 结果

/**
 * 自动召回。返回可直接拼进 system 的注入段文本，或 null（无命中/Hub 不可用）。
 * FTS先返回；真实回忆问题缺精确命中时走既有both，超时保留FTS。
 */
async function recallFromHubResult(queryText, {
  base = HUB_BASE_DEFAULT, service = serviceForBase(base),
  log = console.log,
  context = null,
  messages = null,
  chatId = null,
  targetMessageIds = null,
} = {}) {
  if (service.type === 'none') return null;
  const recallContext = normalizeHubContext(context);
  if (!recallContext) {
    log('[hub-memory] recall skipped: 缺少合法的显式 X-Hub-Context（fail-closed）');
    return null;
  }
  const topic = recallContext.startsWith('group:') ? recallFocusAndWindow(messages, chatId, queryText, targetMessageIds) : null;
  const triggerText = groupTriggerText(queryText, messages, targetMessageIds);
  const currentSignal = recallSignal(topic?.focus ?? triggerText ?? splitPrelude(queryText).trigger);
  let gate = 'signal';
  if (recallContext.startsWith('group:')) {
    const trigger = triggerText;
    // 自己的闸门没过、手里有话题窗：交给 Hub 判是不是在接话（recall_gate=window，只送同现的卡）
    gate = shouldRecall(trigger ?? queryText) ? 'signal' : (topic?.window.length ? 'window' : null);
    if (!gate) return null;
  }
  // 闸门过了的检索词一字不改；话题窗另给 Hub 一份只有人话的焦点（recall_focus）和前面几句
  const q = stripRecallBoilerplate(gate === 'window' ? topic.focus : recallQueryText(queryText, messages, targetMessageIds));
  if (!q) return null;
  const windowParams = topic?.window.length
    ? {
      context_lines: JSON.stringify(topic.window),
      recall_gate: gate,
      recall_focus: stripRecallBoilerplate(topic.focus),
    } : {};
  try {
    const recallAdapter = service.adapter;
    const lexical = await service.search(
      { q, mode: 'fts', limit: RECALL_TOP_K, intent: 'auto_recall', ...windowParams, recall_signal: currentSignal },
      {
        timeoutMs: RECALL_TIMEOUT_MS,
        context: recallContext,
        recallAdapter,
      },
    );
    if (lexical.status === 200 && lexical.contextConfirmed === false) return null;
    let { status, data } = lexical;
    // 拒绝、限流或服务端故障时，改用 both 仍会打到同一个馆。无回包走外层异常处理。
    if ([401, 403, 429].includes(status) || (status >= 500 && status < 600)) {
      reportRecallStatus(status, log);
      return null;
    }
    const lexicalData = status === 200 && Array.isArray(data?.items) ? data : null;
    // Only real recall cues/paraphrases take the existing vector lane. Ordinary
    // short chat and exact lexical cues retain the fast path; no reranker added.
    if (gate !== 'window' && shouldExpandSemantic(triggerText ?? String(queryText || ''), q, lexicalData)) {
      try {
        const expanded = await service.search(
          { q, mode: 'both', limit: RECALL_TOP_K, intent: 'auto_recall', ...windowParams, recall_signal: currentSignal },
          { timeoutMs: SEMANTIC_TIMEOUT_MS, context: recallContext, recallAdapter });
        if (expanded.status && expanded.status !== 200) reportRecallStatus(expanded.status, log);
        // A degraded/empty semantic response must not erase usable FTS evidence
        // (or swap its receipt for refs that never reached the model).
        if (expanded.status === 200 && Array.isArray(expanded.data?.items)
          && formatRecallResult(expanded.data.items, recallContext, service.principal)) {
          status = expanded.status;
          data = expanded.data;
        }
      } catch (error) {
        reportRecallFailure(error, log); // already completed FTS remains usable
      }
    }
    if (status && status !== 200) reportRecallStatus(status, log);
    if (status !== 200 || !data || !Array.isArray(data.items) || data.items.length === 0) {
      return null;
    }
    const formatted = formatRecallResult(data.items, recallContext, service.principal);
    if (!formatted) return null;
    const traceId = Number.isInteger(data.trace_id) && data.trace_id > 0
      ? data.trace_id
      : null;
    return {
      block: formatted.block,
      receipt: traceId && formatted.refs.length
        ? { base: service.base, traceId, refs: formatted.refs, adapter: recallAdapter }
        : null,
    };
  } catch (error) {
    // 离线/超时都走这里，绝不上抛。但**不再一律静默**：代码缺陷立刻告警、
    // 环境类按次数分级提醒（详见 reportRecallFailure）。
    // 教训：正是"一律静默"让 URI malformed 悄悄坏了 44 轮。
    reportRecallFailure(error, log);
    return null;
  }
}

async function recallFromHub(queryText, options = {}) {
  const result = await recallFromHubResult(queryText, options);
  return result?.block || null;
}

module.exports = {
  recallFromHub,
  recallFromHubResult,
  submitRecallReceipt,
  buildHubRememberTool,
  buildHubSearchTool,
  buildHubGetTool,
  buildHubWatchTool,
  HUB_BASE_DEFAULT,
  normalizeHubContext,
  recallQueryText,
  recallFocusAndWindow,
  shouldRecall,
  stripRecallBoilerplate,
};
