// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../core/contracts/persona-pack.js');

const { describeInjectedSafetyTemplate, isSafetyBlockedFinishReason } = require('./candidate-output.js');
const { heartbeatRuntime } = require('../core/turn/heartbeat-context');
const { noteProviderDecision } = require('../core/turn/provider-turn-timeline.js');
const { followsPrivateChain } = require('../core/turn/turn-tool-loop.js');
const { stripProviderWrapperCandidate } = require('./provider-candidate-normalization.js');

// 安全模板先在原渠道重抽两次，再切备选渠道重抽两次，仍失败才转人工暂停。
const SAME_STATION_SAFETY_REROLLS = 2;
const MAX_SAFETY_REROLLS = 4;
const SAFETY_BLOCK_TEXT_MAX = 4000;

// 有的上游在 HTTP 200 和非空正文里用 content_filter 把回复截在半句。
// 心跳的半截 JSON 无法通过合约，原地纠正可能被同一站再次截断，因此按内容过滤切换候选渠道。
// 心跳、群聊的半截输出不能直接投递，按「被拦」处理、换站重抽；私聊自然文字不动
//（那里有续写，半截也能接上）。不改他写什么，只换一条线。
function isFilterCutCandidate(candidate, context) {
  if (!isSafetyBlockedFinishReason(candidate?.finishReason)) return false;
  if (!String(candidate?.text || '').trim()) return false; // 空回走原有的空回换站
  if (heartbeatRuntime(context)) return true;
  const contract = String(context?.responseContract || '');
  return Boolean(contract) && contract !== 'dm_natural_text_v1';
}

function addTransientControl(messages, controlText) {
  return messages.map((message, index) => {
    if (index !== 0 || message.role !== 'system' || typeof message.content !== 'string') {
      return { ...message };
    }
    return { ...message, content: `${message.content}\n\n${controlText}` };
  });
}

function requestReplacement(messages, context, rerollNumber, phase, port) {
  const retryMessages = addTransientControl(
    messages,
    `【候选重采样·不持久化】上一候选被桥判定为与 ${runtimeName('agentDisplay')} 无关的上游模板，已在桥内销毁。`
    + '只根据本轮原始对话继续完成回应；不要提及、解释或复述被销毁的候选。',
  );
  // 第 3、4 次换到链上的下一个站（不是当前站），同一个池的安全策略一样，原站再撞也是白撞。
  let safetyAlternateProvider = null;
  if (rerollNumber > SAME_STATION_SAFETY_REROLLS) {
    const order = port.order({
      disabledProviderNames: followsPrivateChain(context) ? port.disabledProviders() : null,
    });
    // 被内容过滤切半截的：第一次重抽就换站，再被切就换到再下一站（同一站的过滤策略一样，原地再撞没用）
    const hop = context?.filterCutReroll && rerollNumber > SAME_STATION_SAFETY_REROLLS + 1 && order.length > 2 ? 2 : 1;
    safetyAlternateProvider = order.length > hop ? port.providers()[order[hop]]?.name || null : null;
    port.log(`[candidate] SAFETY_BLOCK_RETRY 换站 alternate=${safetyAlternateProvider || 'none'}`);
    noteProviderDecision(context, 'safety-switch-station', { reroll: rerollNumber, alternate: safetyAlternateProvider });
  }
  return port.request(retryMessages, null, [], {
    ...context,
    ...(safetyAlternateProvider ? { safetyAlternateProvider } : {}),
    usagePurpose: 'safety-reroll',
    safetyRerollAttempt: rerollNumber,
    candidatePhase: phase,
  });
}

async function reviewProviderCandidate(messages, candidate, context, state, phase, port) {
  let current = candidate;
  const inGroup = context?.trustZone === 'family_group' || context?.trustZone === 'external_group'
    || context?.responseContract === 'tg_group_replies_v1';
  const options = {
    isGroup: inGroup,
    isHeartbeat: Boolean(heartbeatRuntime(context)),
    isOwnerDm: context?.trustZone === 'dm',
  };
  while (true) {
    let verdict = describeInjectedSafetyTemplate(current.text, options);
    if (!verdict.matched) {
      const stripped = stripProviderWrapperCandidate(port.log, current, phase);
      if (stripped !== current) {
        state.changed = true;
        current = stripped;
        verdict = describeInjectedSafetyTemplate(current.text, options);
      }
    }
    const filterCut = !verdict.matched && isFilterCutCandidate(current, context);
    if (!verdict.matched && !filterCut) break;
    // 被切半截的直接从「换站」那一档开始数（跳过原站再抽两次）
    if (filterCut && state.safetyRerolls < SAME_STATION_SAFETY_REROLLS) state.safetyRerolls = SAME_STATION_SAFETY_REROLLS;
    const blockedRoute = (current.outputRoutes || []).at(-1) || null;
    noteProviderDecision(context, 'safety-block', {
      phase,
      reroll: state.safetyRerolls >= MAX_SAFETY_REROLLS ? null : state.safetyRerolls + 1,
      exhausted: state.safetyRerolls >= MAX_SAFETY_REROLLS,
      rule: filterCut ? 'finish-reason-filter-cut' : verdict.rule,
      axes: filterCut ? { finishReason: String(current.finishReason || '') } : verdict.axes,
      station: blockedRoute?.station || null,
      stationLabel: blockedRoute?.stationLabel || null,
      model: blockedRoute?.model || null,
      text: String(current.text || '').slice(0, SAFETY_BLOCK_TEXT_MAX),
      textChars: String(current.text || '').length,
    });
    if (!inGroup && filterCut && state.safetyRerolls >= MAX_SAFETY_REROLLS) {
      // 换过两站还是被切：不抛「模板用尽」，把这半截交回原来的合约检查去判（和修之前一样的结局，不会更糟）
      port.log(`[candidate] FILTER_CUT_RETRY phase=${phase} exhausted=1 finish_reason=${current.finishReason} body_logged=0`);
      break;
    }
    if (state.safetyRerolls >= MAX_SAFETY_REROLLS) {
      port.log(`[candidate] SAFETY_BLOCK_RETRY 安全拒绝 phase=${phase} exhausted=1 body_logged=0`);
      const error = new Error('上游连续返回安全模板（安全拒绝），本轮候选已全部销毁，生成暂停等待人工重试');
      error.code = 'SAFETY_TEMPLATE_EXHAUSTED';
      error.manualRetryOnly = true;
      // 群消息由桥按冻结批次通知，带群名、原消息和人工处理方式。
      if (inGroup) throw error;
      const receipt = await Promise.resolve(port.notify(
        requirePersonaSection('ui').SAFETY_TEMPLATE_NOTICE,
      )).catch(() => false);
      if (receipt?.durable) {
        error.operatorNotificationPending = receipt.durable;
        void receipt.durable.then(() => { error.operatorNotified = true; });
      } else if (receipt !== false) error.operatorNotified = true;
      throw error;
    }
    state.safetyRerolls += 1;
    state.changed = true;
    port.log(
      `[candidate] SAFETY_BLOCK_RETRY 安全拒绝 phase=${phase} attempt=${state.safetyRerolls}/${MAX_SAFETY_REROLLS} `
      + 'body_logged=0',
    );
    if (filterCut) {
      port.log(`[candidate] FILTER_CUT_RETRY phase=${phase} finish_reason=${current.finishReason} chars=${String(current.text || '').length} 换站重抽`);
      // 心跳：被切的这一稿也是他写的。记成候选稿，后面「保住第一稿正文」「出错时捞正文」才看得见它
      //（换站重抽发生在合约检查之前，不记的话他这一稿里给主人的话就无处可保）。
      heartbeatRuntime(context)?.recordContractCandidate?.({
        phase: context?.contractRepairAttempt ? 'repair' : 'initial',
        attempt: context?.contractRepairAttempt || (state.filterCutRecorded ? state.safetyRerolls + 1 : 0),
        valid: false, code: 'filter_cut', text: String(current.text || ''),
      });
      state.filterCutRecorded = true;
    }
    current = await port.retry(
      messages,
      filterCut ? { ...context, filterCutReroll: true } : context,
      state.safetyRerolls,
      phase,
    );
  }
  return current;
}

module.exports = { requestReplacement, reviewProviderCandidate };
