// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { isProviderTimeoutError } = require('./provider-error-classification.js');

// 超时抛的是 DOMException，code 是数字 23，换站账里一直记成 "23"，配电室看不出是超时。
// 超时、中止记名字（TimeoutError / AbortError），其余照旧优先记 code。
function providerErrorCodeWord(error) {
  const name = String(error?.name || '');
  const word = name === 'TimeoutError' || name === 'AbortError' ? name : (error?.code || error?.status || name);
  return String(word || '').slice(0, 80) || null;
}

// Dispatch one iteration. The caller owns the prepared messages and any tools;
// retries must submit that same view, including a text-only closing iteration.
// The group port owns cooldown state and recovery scheduling across iterations.
async function requestToolTurn({
  requestMessages, effectiveTools, onContent, modelOverride, responseRouting,
  isGroupContext, requestedModelOverride, slowGroupPrimary,
}, callProvider, transport, group) {
  let res;
  try {
    res = onContent
      ? await callProvider('candidate-stream', () => transport.stream(
        requestMessages, effectiveTools, onContent, modelOverride, responseRouting,
      ))
      : await callProvider(
        isGroupContext && requestedModelOverride && !modelOverride
          ? 'group-main-cooldown'
          : 'candidate',
        () => transport.call(
          requestMessages,
          effectiveTools,
          modelOverride,
          slowGroupPrimary ? {
            ...responseRouting,
            requestTimeoutMs: group.timeoutMs(),
            failFastOnTimeout: true,
            timeoutKind: 'group_slow_primary',
          } : responseRouting,
        ),
      );
    if (isGroupContext && modelOverride) group.clearFailure(modelOverride);
  } catch (error) {
    // 群模型回退（用户需求"自动换渠道"）：群聊 flash 渠道失败时
    // 不让群批直接报错——清掉 override 用主模型链重试本次调用，群聊从"报错"
    // 降级成"变慢但能用"，并进入 5 分钟冷却期避免每批都先撞一次死渠道。
    // 仅限非流式（群聊路径）：流式重试会让 onContent 收到两轮内容混拼。
    if (!error?.providerFailure || !modelOverride || onContent) throw error;
    if (group.rememberFailure(modelOverride, error)) {
      group.note('cooldown-enter', {
        route: modelOverride, until: group.coolingUntil(modelOverride) || null,
        errorCode: providerErrorCodeWord(error),
      });
    }
    // 回主链之前先走完群聊降级链。
    // 直接退主链等于让群聊去用 Pro，又慢又贵，而同级的备用 flash 往往还活着。
    if (error?.timeoutKind === 'group_slow_primary') {
      group.log(
        `[provider] 群聊首选 ${modelOverride} 超过 ${group.timeoutMs()}ms，`
        + '立即切换异站 3.5 Flash',
      );
      group.note('group-slow-switch', { route: modelOverride, thresholdMs: group.timeoutMs() });
    }
    const timedOutPrimaryProvider = isProviderTimeoutError(error)
      ? group.resolveRoute(modelOverride)?.provider?.name
      : null;
    res = null;
    const groupRoutes = [...new Set([
      group.requestedRoute,
      ...group.modelChain(),
    ].filter(Boolean))];
    for (const alt of groupRoutes) {
      if (alt === modelOverride) continue;
      const altProvider = group.resolveRoute(alt)?.provider?.name;
      // 同一中转站已经把群聊首选卡满专用时限时，再请求这个站的另一模型
      // 通常只会把站点故障重复等待一遍。超时降级必须先跨站；HTTP 503 等
      // 明确失败仍保留原有同站 3.5 路径，避免把单模型故障误判成整站故障。
      if (timedOutPrimaryProvider && altProvider === timedOutPrimaryProvider) {
        group.log(
          `[provider] 群聊首选站点 ${timedOutPrimaryProvider} 已超时，`
          + `跳过同站候选 ${alt}`,
        );
        group.note('same-station-skip', { route: alt, station: timedOutPrimaryProvider });
        continue;
      }
      const coolingUntil = group.coolingUntil(alt);
      if (coolingUntil) {
        group.log(`[provider] 群聊备用仍在冷却期，跳过 ${alt}（until=${coolingUntil}）`);
        group.note('cooldown-skip', { route: alt, until: coolingUntil });
        continue;
      }
      try {
        group.log(`[provider] 群聊模型 ${modelOverride} 失败，改试 ${alt}：${diagnosticError(error)}`);
        // 专用时限如果只保护首选，而备用仍沿用全局上限并重试，
        // 整轮最坏会再卡 8 分钟。群聊降级链的每一环都必须 bounded：
        // 单候选超时即进下一环，不在已证明慢的同一候选上重试。
        res = await callProvider('group-fallback', () => transport.call(requestMessages, effectiveTools, alt, {
          ...responseRouting,
          requestTimeoutMs: group.timeoutMs(),
          failFastOnTimeout: true,
          timeoutKind: 'group_slow_fallback',
        }));
        // 备用站回 200 但没有 choices（一个中转站六次都这样）原来算成功，
        // 走到后面才抛「缺少 choices[0].message」，既不换下一站也不回主链，群消息会一直等到超时进入死信。
        if (!res?.choices?.[0]?.message) {
          res = null;
          const noChoices = new Error('备用站响应缺少 choices[0].message 字段');
          noChoices.code = 'MODEL_NO_CHOICES';
          throw noChoices;
        }
        group.clearFailure(alt);
        break;
      } catch (altError) {
        if (group.rememberFailure(alt, altError)) {
          group.note('cooldown-enter', {
            route: alt, until: group.coolingUntil(alt) || null,
            errorCode: providerErrorCodeWord(altError),
          });
        }
        group.log(`[provider] 群聊备用 ${alt} 也失败：${diagnosticError(altError)}`);
      }
    }
    if (!res) {
      group.exhausted(error);
      // 降级链和回主链跟首选发同一份消息（收口轮是去工具化的那份，原来发的是带工具往来的原数组）。
      res = await callProvider('group-main-fallback', () => (
        transport.call(requestMessages, effectiveTools, null, responseRouting)
      ));
    }
  }
  return res;
}

module.exports = { requestToolTurn };
