// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { describeProviderError } = require('../openai-compatible/provider-error-classification.js');

async function callConfiguredFoldChain(messages, maxTokens, usagePurpose, chain, port) {
  let lastError;
  let quotaWait;
  // 给整条链一个总预算。
  //
  // 起因：把单档超时放宽到 600 秒之后，最坏情况变成 3 档 × 2 次重试 × 600 秒
  // ≈ 60 分钟，而这段时间里日卡/折叠/语义抽取共用的那个单通道全被占着。
  // 单档给足时间是对的（大 payload 真的要跑五六分钟），但整条链不该没有上限。
  //
  // 预算耗尽就如实失败，交给上层的退避重试，而不是继续往下一档空耗。
  // ⚠️ 不改用户定的档位顺序（按成本排，便宜的在前）——只限制总时长。
  const chainDeadline = Date.now() + port.budgetMs;
  const allTiersCooling = chain.length > 0
    && chain.every((spec) => port.isCooling(spec));
  if (allTiersCooling) {
    port.log('[provider] 折叠链所有档都在冷却，本轮忽略冷却照常尝试');
  }
  for (let index = 0; index < chain.length; index++) {
    if (Date.now() >= chainDeadline) {
      const error = lastError || quotaWait || new Error('折叠链总预算耗尽');
      port.log(
        `[provider] 折叠链总预算 ${Math.round(port.budgetMs / 1000)}s 耗尽，`
        + `剩余 ${chain.length - index} 档不再尝试：${describeProviderError(error)}`,
      );
      throw error;
    }
    const spec = chain[index];
    const candidate = port.resolve(spec);
    if (!candidate) {
      lastError = new Error(`折叠链第 ${index + 1} 档无效：${spec}`);
      port.log(`[provider] ${diagnosticError(lastError)}，跳到下一档`);
      continue;
    }
    // 单档连败到阈值后冷却一段时间。zhipu 那一档当天每次折叠都要
    // 空耗自己那份预算（实测 HTTP 500 / 超时），而它是第 1 档，等于每次折叠先
    // 交五分钟过路费。冷却让它暂时让位，到期自动放行一次探测，自愈不需要人管。
    // ⚠️ 若所有档都在冷却，忽略冷却照跑——冷却是省时间的，不是用来把折叠彻底
    // 关掉的；宁可慢也不能变成「一档都不试」。
    if (!allTiersCooling && port.isCooling(spec)) {
      port.log(`[provider] 折叠链第 ${index + 1} 档 ${spec} 正在冷却，跳过`);
      continue;
    }
    try {
      // 只有总预算仍可能让前两档吃完额度和等待时间，
      // 各自耗掉一大段，900 秒预算在到达第 3 档之前就见底了——而当时**只有
      // 第 3 档是活的**（zhipu 500、一个中转站连不上、硅基流动 5.9s 正常）。
      // 一条链里坏档把好档饿死，等于没有降级。
      //
      // 改成按「剩余预算 ÷ 剩余档数」分配：坏档最多吃掉自己那一份，后面的档
      // 一定还有机会；前面的档若很快失败，剩下的时间自动让给后面的档。
      // 仍不改用户定的顺序，只保证每一档都轮得到。
      const tiersLeft = chain.length - index;
      const markOk = () => port.markSucceeded(spec);
      const budgetLeft = Math.max(1, chainDeadline - Date.now());
      const remaining = Math.max(1, Math.floor(budgetLeft / Math.max(1, tiersLeft)));
      const data = candidate.kind === 'endpoint'
        ? await port.callEndpoint(
          candidate, messages, maxTokens, usagePurpose, remaining,
        )
        : await port.callProvider(
          candidate, messages, maxTokens, usagePurpose, remaining,
        );
      markOk();
      return data;
    } catch (error) {
      if (error?.code === 'HEARTBEAT_YIELD') throw error;
      if (error?.code === 'HELPER_QUOTA_WAIT') {
        quotaWait = !quotaWait || error.retryAt < quotaWait.retryAt ? error : quotaWait;
      } else {
        lastError = error;
        port.markFailed(spec);
      }
      port.log(
        `[provider] 折叠链第 ${index + 1} 档 ${candidate.station}:${candidate.model} `
        + `失败${error.foldCandidateSkipped ? '（已跳过）' : ''}，`
        + `${index + 1 < chain.length ? '尝试下一档' : '显式链已耗尽'}：${describeProviderError(error)}`,
      );
    }
  }
  // 只要有实际请求失败，就回报它；早先某档的额度等待不能盖住后续可用档的真实错误。
  throw lastError || quotaWait || new Error('没有可用折叠模型档位');
}

module.exports = { callConfiguredFoldChain };
