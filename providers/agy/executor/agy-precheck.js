// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-precheck.js —— 预检：在一个「试跑替身」上空跑 ask 后半段，看 agy 的第一稿过不过得去（从 agy-main-executor.js 拆出，行为不变）
 *
 * 输入：宿主（OpenRouterClient 实例，用它的 _stabilizeCandidate / _repairResponseContract）、候选稿、这一轮的 input。
 * 输出：{ ok, reason }。没有状态。执行器的 _precheck 是测试和试车脚本会替换的钩子，它委托到这里。
 */

const { heartbeatRuntime, bindHeartbeatContext, carryHeartbeatContext } = require('../../../core/turn/heartbeat-context.js');
const { DRY_RUN_CODE } = require('./agy-main-config.js');

async function precheckDraft(host, candidate, input) {
  if (!host || typeof host._stabilizeCandidate !== 'function' || typeof host._repairResponseContract !== 'function') {
    return { ok: false, reason: 'precheck-unavailable' };
  }
  const dry = Object.create(host);
  dry.log = () => {};
  dry.notify = async () => {};
  dry._runToolLoop = async (_messages, _onContent, _tools, requestContext) => {
    const error = new Error('agy 第一稿要再问一次模型');
    error.code = DRY_RUN_CODE;
    error.purpose = requestContext?.usagePurpose || 'unknown';
    throw error;
  };
  dry._providerOrder = () => [];
  const ctx = { ...(input.loopContext || input.context || {}), providerAttemptTimeline: null };
  // 心跳拍：预检换一个「静默」的心跳能力——候选稿不写心跳账本、不进 contractCandidateTexts、不设第一稿，
  // 免得 agy 稿被丢、交给 API 之后 keepFirstPublicText 把 agy 稿的正文换进 API 稿。agy 稿被采用时，ask() 后半段那次真跑照常记一次。
  const live = heartbeatRuntime(ctx);
  if (live) {
    const silent = Object.create(live);
    silent.recordContractCandidate = () => null;
    silent.recordProvider = () => {};
    silent.recordProviderTransport = () => null;
    carryHeartbeatContext(bindHeartbeatContext({}, silent), ctx);
  }
  const messages = Array.isArray(input.messages) ? input.messages.slice() : [];
  try {
    const stabilized = await host._stabilizeCandidate.call(dry, messages, candidate, ctx);
    await host._repairResponseContract.call(dry, messages.slice(), stabilized, ctx);
    return { ok: true, reason: null };
  } catch (error) {
    if (error?.code === DRY_RUN_CODE) {
      const reason = error.purpose === 'safety-reroll' ? 'safety-template'
        : error.purpose === 'continuation' ? 'needs-continuation'
          : error.purpose === 'contract-repair' ? 'contract-invalid' : `needs-model:${error.purpose}`;
      return { ok: false, reason };
    }
    return { ok: false, reason: `precheck-error:${error?.code || error?.message || 'unknown'}` };
  }
}

module.exports = { precheckDraft };
