// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Shared by the API and ACP tool runtimes. These classifications only govern
// repetition and receipts after a tool is admitted; neither grants access.
const READ_ONLY_TOOL_NAMES = Object.freeze(['read_file', 'search_memory', 'recall_event', 'hub_search', 'hub_get',
  'lookup_verified_memory', 'web_search', 'web_fetch', 'lookup_tool_result', 'list_artifacts', 'search_code']);
const DRAWING_READ_ONLY_ACTIONS = Object.freeze(['inspect', 'drafts', 'references', 'inspect_reference']);

const HONEST_INCOMPLETE_NOTICE = '本轮工具阶段已经结束，但我没能整理出可靠的最终结果。已停止重复执行；现有文件和执行结果需要再核查，不能当作任务完成。';

// 旧记忆回执没有结构化结论，不能从完成标记、文案或未报错推断已入馆。
function toolEffectOutcome(name, receipt) {
  if (name !== 'hub_remember') return receipt?.error ? 'unknown' : 'confirmed';
  if (receipt?.writeOutcome === 'manual_review') return 'manual_review';
  if (receipt?.error != null || !receipt?.result) return 'unknown';
  return receipt.writeOutcome === 'stored' || receipt.writeOutcome === 'rejected'
    ? receipt.writeOutcome : 'unknown';
}

module.exports = { READ_ONLY_TOOL_NAMES, DRAWING_READ_ONLY_ACTIONS, HONEST_INCOMPLETE_NOTICE, toolEffectOutcome };
