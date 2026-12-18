// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { heartbeatRuntime } = require('./heartbeat-context');

function isBlankCompletionMessage(message) {
  return !(Array.isArray(message?.tool_calls) && message.tool_calls.length)
    && !(message?.content && String(message.content).trim());
}

// 本次 ask 的工具执行结果已经投影在 requestMessages 中，所有备选站沿用同一份。
async function recoverEmptyCompletion({
  res, requestMessages, effectiveTools, modelOverride, responseRouting,
  textOnlyEmptyRecovery, requestContext, iteration, main, isBlockedFinish,
}, requestFollowup, transport) {
  const firstFinishReason = res.choices?.[0]?.finish_reason ?? null;
  transport.log(
    `[provider] 模型返回空 completion（iteration=${iteration}, finish_reason=${firstFinishReason || 'null'}），`
    + (textOnlyEmptyRecovery ? '同一 ask 事务保留工具结果，仅正文 non-stream 恢复一次' : '同一 ask 事务改用 non-stream 重试一次'),
  );
  function logUsage(completion, callKind) {
    transport.logUsage(completion.usage, {
      ...(completion._providerMeta || {}),
      heartbeatRuntime: heartbeatRuntime(requestContext),
      purpose: `${requestContext?.usagePurpose || 'chat'}-${callKind}`,
      trustZone: requestContext?.trustZone || 'unknown',
      toolIteration: iteration + 1,
      controlTokensEstimate: requestContext?.controlTokensEstimate || 0,
      payloadTokensEstimate: requestContext?.payloadTokensEstimate || 0,
      contractRepairAttempt: requestContext?.contractRepairAttempt || null,
      safetyRerollAttempt: requestContext?.safetyRerollAttempt || null,
      continuationAttempt: requestContext?.continuationAttempt || null,
      candidatePhase: requestContext?.candidatePhase || null,
    });
  }
  const request = { requestMessages, effectiveTools, modelOverride, responseRouting };
  res = await requestFollowup('empty-fallback', request);
  logUsage(res, 'empty-fallback');
  let message = res.choices?.[0]?.message;
  if (!message) throw new Error('空 completion 兜底响应缺少 choices[0].message 字段');
  if (!isBlankCompletionMessage(message)) return { res, message };

  // 同渠道兜底仍是空时滑到备选渠道。
  // 原来只有安全类 finish_reason 才换站，普通空回（stop/null）就这样抛出去，
  // 外面的耐久队列不知道，整轮重放 6 次、每次两趟 15 万 token 的调用，最后进死信；省一次调用变成多烧十一次
  // 空回也需要换站，否则同一渠道连续返回空正文时没有恢复路径。
  // 只在这一轮还没执行过任何工具时换站：换站会把整份带工具的请求重发一遍，执行过写日记之类的工具后
  // 再发，可能把工具又执行一次。工具执行过的空回仍走原来的「仅正文恢复」路径（textOnlyEmptyRecovery）。
  // 安全类结束沿用既有换站条件；已执行过工具时，备选站也只收含工具结果的去工具化消息。
  const blockedReason = res.choices?.[0]?.finish_reason ?? firstFinishReason;
  if (!isBlockedFinish(blockedReason) && textOnlyEmptyRecovery) return { res, message };
  const currentModel = modelOverride || main.providers[main.activeProviderIndex]?.model || main.model;
  const alternates = main.providers.filter(provider => String(provider.model) !== String(currentModel));
  for (const alternate of alternates) {
    transport.log(
      `[provider] finish_reason=${blockedReason} 且兜底仍为空，改用备选渠道 `
      + `${alternate.name}（${alternate.model}）重试`,
    );
    // 钉在这个备选站上，只发它自己的模型名。以前不限站，
    // _callApi 会从当前活跃站轮转，把 A 站的模型名发给 B 站；而且第一个备选一
    // 抛错整轮就失败，后面能答的站一次都没试过。现在单站失败就换下一个备选。
    // 后续请求经 requestFollowup 发出，站点错误在这里逐站处理，不再进入常规候选降级。
    const pinned = {
      ...responseRouting,
      borrowOnce: true, // 空回换站也只借这一次，见 turn-tool-loop.js 的 safetyAlternateProvider
      disabledProviderNames: main.providers
        .filter(provider => provider.name !== alternate.name)
        .map(provider => String(provider.name).trim().toLowerCase()),
    };
    try {
      res = await requestFollowup('safety-failover', { ...request, modelOverride: alternate.model, responseRouting: pinned });
    } catch (error) {
      transport.log(`[provider] 备选渠道 ${alternate.name} 失败，继续下一个：${diagnosticError(error)}`);
      continue;
    }
    logUsage(res, 'safety-failover');
    const alternateMessage = res.choices?.[0]?.message;
    if (alternateMessage) message = alternateMessage;
    if (alternateMessage && !isBlankCompletionMessage(alternateMessage)) {
      transport.log(`[provider] 备选渠道 ${alternate.name} 取回了非空回复`);
      break;
    }
  }
  return { res, message };
}

module.exports = { recoverEmptyCompletion, isBlankCompletionMessage };
