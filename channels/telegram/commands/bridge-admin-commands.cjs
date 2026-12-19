// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { runtimeName, agentCommandPattern } = require('../../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');

function createBridgeAdminCommands({ directory, PRIVATE_USERS, config, env, getEngineMode, getBackendMode, getEngine, sendMessage, isReceiving = () => false }) {
  // ---------- 用户私聊的上下文和连接状态命令 ----------
  const BRIDGE_STARTED_AT = Date.now();
  function estimateTokensRough(text) { return Math.ceil(String(text || '').length / 1.8); }

  async function handleAdminCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate || !PRIVATE_USERS.has(fromId)) return false;
    const m = String(rawText || '').trim().match(agentCommandPattern(String.raw`(ctx|status)(?:@\w+)?\s*$`));
    if (!m) return false;
    const cmd = m[1].toLowerCase();

    if (cmd === 'ctx') {
      try {
        const historyFile = path.join(directory, runtimeName('conversationHistoryFile'));
        const data = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        if (!Array.isArray(data?.rounds)) throw new Error('历史轮次无法核对');
        const rounds = data.rounds;
        const roundTokens = rounds.reduce(
          (sum, r) => sum + estimateTokensRough(r.user) + estimateTokensRough(r.assistant), 0,
        );
        // 触发条件从 token 预算改成轮数预算（30 轮）；摘要也从单一
        // 累积字符串改成最近 N 份独立摘要的滑动窗口——两边都要跟着改读法，直接
        // 用旧的 data.summary 字段会在新数据上读到 undefined。
        const summaryHistory = Array.isArray(data.summaryHistory) ? data.summaryHistory : [];
        const legacySummary = typeof data.summary === 'string' ? data.summary : '';
        const summaryChars = summaryHistory.length
          ? summaryHistory.reduce((sum, s) => sum + String(s.text || '').length, 0)
          : legacySummary.length;
        const roundsBudget = 30; // openrouter-client 默认 roundsBudget
        // 活跃轮次超过两组预算时开始折叠。每次折叠三十轮，
        // 一次把最旧 30 轮折成一份摘要，剩 ~30 轮原文继续攒
        const foldTrigger = roundsBudget * 2;
        const pct = Math.min(999, Math.round((rounds.length / foldTrigger) * 100));
        const barN = Math.max(0, Math.min(20, Math.round(pct / 5)));
        const fold = data.foldState;
        if (fold && !Number.isSafeInteger(fold.consecutiveFailures)) throw new Error('折叠记录异常');
        const first = Date.parse(rounds[0]?.ts);
        const lines = [
          requirePersonaSection('ui').CONTEXT_METER_TITLE,
          `活跃轮次：${rounds.length} 轮（约 ${roundTokens.toLocaleString()} tokens；攒到 ${foldTrigger + 1} 轮把最旧 ${roundsBudget} 轮折成一份摘要）`,
          `[${'█'.repeat(barN)}${'░'.repeat(20 - barN)}]`,
          summaryHistory.length
            ? `折叠摘要：最近 ${summaryHistory.length} 次，共 ${summaryChars.toLocaleString()} 字符`
            : (legacySummary ? `折叠摘要（旧格式）：${summaryChars.toLocaleString()} 字符` : '折叠摘要：暂无'),
          fold
            ? `⚠️ 折叠状态：连续失败 ${fold.consecutiveFailures} 次（≥3 次自动降级机械速记消化积压）`
            : '折叠状态：正常',
          rounds.length ? `最早活跃轮：${Number.isFinite(first) ? new Date(first).toISOString() : '未知'}` : '',
        ].filter(Boolean);
        await sendMessage(chatId, lines.join('\n'));
      } catch (error) {
        await sendMessage(chatId, `水位查询失败：${diagnosticError(error)}`);
      }
      return true;
    }

    // 汇总连接状态供用户查询。
    const parts = [];
    parts.push(`桥进程：运行中（本次启动 ${new Date(BRIDGE_STARTED_AT).toISOString()}）`);
    parts.push(`Telegram：${isReceiving() ? '已开始收信' : '尚未确认收信'}`);
    parts.push(`引擎模式：${getEngineMode()}｜后端：${getBackendMode()}｜模型：${config.model || '（默认）'}`);
    try {
      const tripped = typeof getEngine().isTripped === 'function' ? getEngine().isTripped() : null;
      parts.push(`断路器：${typeof tripped !== 'boolean' ? '未知，无法核对' : tripped ? '⚠️ 已跳闸（dormant）' : '正常'}`);
    } catch (_) {
      parts.push('断路器：查询失败');
    }
    try {
      const issue = getEngine().notificationIssue?.();
      if (issue) parts.push('通知握手：' + issue);
    } catch { parts.push('通知握手：无法核对'); }
    try {
      const base = String(env.NEWAPI_URL || '').replace(/\/$/, '');
      if (base) {
        const startedAt = Date.now();
        const { currentModelOutbound } = require('../../../core/transport/model-outbound.js');
        const res = await currentModelOutbound().request(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${env.NEWAPI_KEY}` },
          signal: AbortSignal.timeout(8000),
        });
        parts.push(`渠道连通：${res.ok ? '✅' : '⚠️'} HTTP ${res.status}（${Date.now() - startedAt}ms）`);
      } else {
        const described = typeof getEngine().describeModels === 'function' ? await getEngine().describeModels().catch(() => null) : null;
        const stations = described?.stations ? Object.keys(described.stations) : [];
        if (stations.length) {
          parts.push(`渠道连通：已接入站库（${stations.join('、')}）`);
        } else {
          parts.push('渠道连通：未配置 NEWAPI_URL');
        }
      }
    } catch (error) {
      parts.push(`渠道连通：❌ ${diagnosticError(error)}`);
    }
    await sendMessage(chatId, parts.join('\n'));
    return true;
  }

  // /state 供用户抽查状态卡。
  // handler 层直接读盘渲染，不进模型；bridge 只读不写（单写者是 engine 进程）。
  async function handleStateCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate) return false;
    if (!/^\/state(?:@\w+)?\s*$/i.test(String(rawText || '').trim())) return false;
    if (!PRIVATE_USERS.has(fromId)) return true;
    try {
      const statusDir = config.statusCardDir || path.join(directory, 'status-card');
      const statusFile = path.join(statusDir, 'status.json');
      if (!fs.lstatSync(statusFile, { throwIfNoEntry: false })) {
        await sendMessage(chatId, '状态卡文件尚未建立或缺失，暂时无法核对。');
        return true;
      }
      const card = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
      // 诊断入口只提供可核对的计数。卡片原话、活动与症状自由文本保留在原账。
      if (![card?.sleepEvents, card?.meals, card?.symptoms].every(Array.isArray)
          || !Object.hasOwn(card, 'activity') || (card.activity !== null && typeof card.activity !== 'object')) {
        throw new Error('状态卡结构无法核对');
      }
      await sendMessage(chatId, [
        requirePersonaSection('ui').STATUS_LEDGER_TITLE,
        '卡内睡眠记录 ' + card.sleepEvents.length + ' 条，进食记录 ' + card.meals.length + ' 条',
        '身体记录 ' + card.symptoms.length + ' 条，活动' + (card.activity ? '有记录' : '暂无记录'),
      ].join('\n'));
    } catch (error) {
      await sendMessage(chatId, `状态卡读取失败：${diagnosticError(error)}（原始文件在 ${config.statusCardDir || '未配置'}，没动它）`);
    }
    return true;
  }
  return { handleAdminCommand, handleStateCommand };
}

module.exports = { createBridgeAdminCommands };
