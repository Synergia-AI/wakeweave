// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { hedgeAbortedError } = require('./provider-request-timing.js');

// 私聊并行接力：链上第一节先问；它在 hedgeAfterMs 内报错，照旧逐节往下问（不在同一节再试）；
// 到点还没回，就把同一句同时交给后面那几节（它们自己仍按链序逐节试），哪边先拿到回复就用哪边，另一边当场掐掉。
// 这一层只拿模型回复，不执行工具，掐掉的那边没有副作用。两边都只借站（borrowOnce），不改「当前站」；
// 只有第一节真的报错、后面接上了，才像原来逐节失败那样把后面那节记成当前站。
async function callHedgedChat(messages, tools, routing, port) {
  const order = Array.isArray(routing.providerIndices) ? routing.providerIndices : port.order(routing);
  const base = { ...routing, hedgeAfterMs: 0, noSameStationRetry: true, validateHedgeCandidate: true };
  if (order.length < 2) return port.call(messages, tools, null, { ...base, providerIndices: order });
  const [first, ...rest] = order;
  const name = (index) => `${port.providers[index]?.name || index}（${port.providers[index]?.model || ''}）`;
  const lane = (indices) => {
    const controller = new AbortController();
    const promise = port.call(messages, tools, null, {
      ...base, providerIndices: indices, abortSignal: controller.signal, borrowOnce: true,
    });
    promise.catch(() => {});
    return { controller, promise };
  };
  const primary = lane([first]);
  let timer = null;
  const early = await Promise.race([
    primary.promise.then(data => ({ data }), error => ({ error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), Number(routing.hedgeAfterMs)); }),
  ]);
  clearTimeout(timer);
  if (early?.data) return early.data;
  if (early?.error) {
    if (early.error?.code === 'HEARTBEAT_YIELD') throw early.error;
    const data = await port.call(messages, tools, null, { ...base, providerIndices: rest, borrowOnce: true });
    const index = port.providers.findIndex(p => p.name === data?._providerMeta?.provider);
    if (index >= 0 && !routing.borrowOnce) port.markActive(index);
    return data;
  }
  port.log(`[provider] 私聊首选 ${name(first)} ${Math.round(Number(routing.hedgeAfterMs) / 1000)} 秒还没回，同时交给下一节 ${name(rest[0])}，谁先回用谁`);
  const backup = lane(rest);
  const settled = [primary, backup].map((entry, slot) => entry.promise.then(
    data => ({ slot, data }), error => ({ slot, error })));
  let outcome = await Promise.race(settled);
  if (outcome.error) {
    if (outcome.error?.code === 'HEARTBEAT_YIELD') {
      primary.controller.abort(hedgeAbortedError('心跳让位')); backup.controller.abort(hedgeAbortedError('心跳让位'));
      throw outcome.error;
    }
    const firstError = outcome.error;
    outcome = await settled[1 - outcome.slot];
    if (outcome.error) {
      const error = outcome.slot === 1 ? outcome.error : firstError;
      error.providerFailure = true;
      throw error;
    }
    if (outcome.slot === 1 && !routing.borrowOnce) {
      const index = port.providers.findIndex(p => p.name === outcome.data?._providerMeta?.provider);
      if (index >= 0) port.markActive(index);
    }
  }
  const loser = outcome.slot === 0 ? backup : primary;
  loser.controller.abort(hedgeAbortedError());
  port.log(`[provider] 私聊并行接力：${outcome.slot === 0 ? '首选' : '下一节'} ${outcome.data?._providerMeta?.provider || ''} 先回，掐掉另一边`);
  return outcome.data;
}

module.exports = { callHedgedChat };
