// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { backgroundFetchInit } = require('./provider-background-transport.js');
const { isQuotaExhausted, stationForUrl } = require('./helper-quota-store.js');
const { backgroundChainTiers } = require('../routing/background-stations.js');
const { providerResponseError } = require('../openai-compatible/provider-http-diagnostics.js');
const { requestSignal } = require('../../core/transport/worker-stop.js');
const { currentModelOutbound } = require('../../core/transport/model-outbound.js');

const SAFETY_FINISH = new Set(['content_filter', 'safety', 'blocklist', 'prohibited_content', 'recitation']);

function createStatusCardProvider({ env, config, session, log, stationLog, sharedHelperQuota, parseProposalText, request }) {
  // 档位按 config.foldModelChain 的顺序从 background-stations.js 取。
  const legacyKeys = ['statusCardModel', 'statusCardOpencodeModel'].filter(key => Object.hasOwn(config ?? {}, key));
  if (legacyKeys.length) log(`[status-card] 可移除未使用的配置 ${legacyKeys.join('、')}，状态卡模型取自 foldModelChain`);
  const tiers = backgroundChainTiers({ env, config, session, log: stationLog }).map((tier) => ({
    name: tier.name, url: tier.url, key: tier.apiKey, model: tier.model, extraHeaders: tier.extraHeaders, extra: tier.extraBody,
  }));

  async function generate(messages, { quotaStore = null, fetchImpl = request, signal } = {}) {
    signal?.throwIfAborted();
    const outbound = currentModelOutbound();
    const doRequest = fetchImpl || ((url, init) => outbound.request(url, init));
    let lastError = null, badOutput = false;
    for (const tier of tiers) {
      let quota; let station;
      try {
        quota = quotaStore || sharedHelperQuota();
        station = stationForUrl(tier.url, tier.key);
        const admission = quota.admission(station);
        if (!admission.allowed) {
          const error = new Error('helper station quota unavailable until recovery probe');
          error.code = 'HELPER_QUOTA_WAIT'; error.retryAt = admission.until;
          throw error;
        }
        const res = await doRequest(tier.url, backgroundFetchInit({
          method: 'POST',
          headers: { Authorization: `Bearer ${tier.key}`, 'Content-Type': 'application/json', ...tier.extraHeaders },
          body: JSON.stringify({ model: tier.model, messages, max_tokens: 6000, ...tier.extra }),
          signal: requestSignal(60_000, signal),
        }, 60_000));
        // 先按 HTTP 结果选择读法。错误响应的正文只补充诊断，空正文也须保留状态码。
        const data = res.ok
          ? await outbound.readJson(res).catch((cause) => {
            if (!(cause instanceof SyntaxError)) throw cause;
            const error = providerResponseError({ station: tier.name, status: res.status,
              message: '状态卡响应不是合法 JSON', cause });
            error.code = 'STATUS_RESPONSE_NON_JSON';
            throw error;
          })
          : await outbound.readJson(res).catch(() => null);
        signal?.throwIfAborted();
        if (!res.ok || data?.error) {
          throw providerResponseError({ station: tier.name, status: res.status,
            message: data?.error?.message || `HTTP ${res.status}`, providerCode: data?.error?.code });
        }
        const finish = String(data?.choices?.[0]?.finish_reason || '').toLowerCase();
        if (SAFETY_FINISH.has(finish)) throw providerResponseError({ station: tier.name, status: res.status,
          message: `finish_reason=${finish}（审核顶替，换档）`, attachStatus: false });
        // 思考吃光预算=这一档对本请求不可用：正文空必须换档，不能把空当结果
        // 交给裁决门（会记成 proposals_not_array，真信号被白白消费掉）
        if (!String(data?.choices?.[0]?.message?.content || '').trim()) {
          badOutput = true;
          throw providerResponseError({ station: tier.name, status: res.status,
            message: `正文为空（finish_reason=${finish}，疑似思考耗尽预算），换档`, attachStatus: false });
        }
        if (finish === 'length' || !Array.isArray(parseProposalText(data.choices[0].message.content))) {
          badOutput = true;
          throw new Error('状态提案协议不完整，不能消费');
        }
        return data;
      } catch (error) {
        signal?.throwIfAborted();
        if (station && quota && isQuotaExhausted(error)) {
          try { error.retryAt = quota.disable(station); error.code = 'HELPER_QUOTA_WAIT'; }
          catch (stateError) { log(`[helper-quota] 状态落盘失败：${diagnosticError(stateError)}`); }
        }
        lastError = error;
        log(`[provider] ${tier.name} 失败：${diagnosticError(error)}`);
      }
    }
    if (badOutput && lastError) lastError.code = 'STATUS_PROTOCOL_INCOMPLETE';
    throw lastError || new Error('无可用状态判定档位');
  }

  return { tierNames: tiers.map((tier) => tier.name), generate };
}

module.exports = { createStatusCardProvider };
