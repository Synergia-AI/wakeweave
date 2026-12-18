// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { observeProviderFetch, markProviderFetchOutcome } = require('../../core/turn/heartbeat-usage-context');
const { providerErrorText, providerResponseError } = require('../openai-compatible/provider-http-diagnostics.js');
const { currentModelOutbound } = require('../../core/transport/model-outbound.js');

function failure(provider, status, data) {
  return { ok: false, error: providerResponseError({ station: provider.stationKey || provider.name,
    status, message: providerErrorText(status, data) }).message };
}

// /models is a fresh administrative read; it never changes the active chain or invents usage.
async function listProviderModels(stationKey, { providers, providerRegistry }) {
  const key = String(stationKey || '').trim().toLowerCase();
  // 后台专用站（首选中转站/opencode/硅基流动）只在 registry 里、不在
  // 主链 providers 里——只查 providers 会让配电室体检对整条折叠/核验链报「没有这个站」
  const provider = key
    ? (providers.find((p) => String(p.name).toLowerCase() === key)
      || providerRegistry?.get(key))
    : providers[0];
  if (!provider) return { ok: false, error: `没有这个站：${stationKey}` };
  const modelsUrl = String(provider.url).replace(/\/chat\/completions\/?$/, '/models');
  if (modelsUrl === provider.url) return { ok: false, error: '无法从渠道 URL 推导 /models 端点' };
  try {
    const res = await observeProviderFetch(modelsUrl, {
      headers: { Authorization: `Bearer ${provider.apiKey}`, ...provider.extraHeaders },
      signal: AbortSignal.timeout(20000),
    });
    const data = await readProbeResponse(res);
    markProviderFetchOutcome(res, { outcome: res.ok && !data?.error ? 'body_received' : 'provider_error', usage: data?.usage, usagePresent: Boolean(data?.usage) });
    if (!res.ok || !Array.isArray(data?.data)) {
      return failure(provider, res.status, data);
    }
    const models = data.data.map((m) => String(m?.id || '')).filter(Boolean);
    return { ok: true, station: provider.name, models };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function probeProviderModel(model, purpose, { mainProvider, foldEndpoint, resolveCrossStation, logUsage }) {
  // 支持 "站名:模型名"：探活必须打到真正会被使用的那个站，
  // 否则跨站渠道会拿主站的结果冒充"通了"。
  const foldEndpointMatch = String(model || '').trim().match(/^fold-endpoint\s*:\s*(.+)$/i);
  const crossStation = foldEndpointMatch ? null : resolveCrossStation(model);
  const provider = foldEndpointMatch
    ? foldEndpoint
    : crossStation ? crossStation.provider : mainProvider;
  const probeModelName = foldEndpointMatch
    ? foldEndpointMatch[1].trim()
    : crossStation ? crossStation.model : String(model);
  if (!provider?.url || !provider?.apiKey) {
    return { ok: false, error: foldEndpointMatch ? '专用折叠端点未配置凭证' : '目标站未配置凭证' };
  }
  try {
    const res = await observeProviderFetch(provider.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json', ...provider.extraHeaders },
      body: JSON.stringify({
        model: probeModelName,
        messages: [{ role: 'user', content: '回复一个字：好' }],
        // 从 200 提到 2000：思考型模型（一个中转站的 gemini-3.6-flash
        // 实测）会先把预算花在思考上，200 时返回空 content 甚至没有 content
        // 字段，探活会把好渠道误判成坏的。
        max_tokens: 2000,
      }),
      // 从 20s 提到 45s：思考型模型对"回复一个字"这种指令反而想得
      // 更久（实测一个中转站 gemini-3.6-flash 15.8s，波动就会撞上 20s 上限，
      // 把好渠道误判成不通）。
      signal: AbortSignal.timeout(45000),
    });
    const data = await readProbeResponse(res);
    markProviderFetchOutcome(res, { outcome: res.ok && !data?.error ? 'body_received' : 'provider_error', usage: data?.usage, usagePresent: Boolean(data?.usage) });
    logUsage(data?.usage, { purpose, provider: provider.name || 'fold-endpoint', model: probeModelName });
    if (!res.ok || data?.error || !data?.choices?.[0]?.message) {
      return failure(provider, res.status, data);
    }
    const content = String(data.choices[0].message.content || '').trim();
    if (!content) return { ok: false, error: '渠道通了但返回空内容（可能思考吃光预算或渠道异常）' };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function readProbeResponse(response) {
  return currentModelOutbound().readJson(response).catch(error => {
    if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') throw error;
    return null;
  });
}

module.exports = { listProviderModels, probeProviderModel };
