// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { buildProviders, providerStations } = require('./provider-stations.js');
const { allowsLibraryBackground } = require('./station-library/engine-providers.js');

function resolveProviderConfiguration(config, env, { root, log = () => {} } = {}) {
  const extractGeminiModel = (value, fallback) => {
    const match = String(value || '').match(/gemini-[a-z0-9._-]+/i);
    return match ? match[0] : fallback;
  };
  const baseModel = extractGeminiModel(config.model, 'gemini-3.1-pro-preview');
  const baseFoldModel = extractGeminiModel(config.foldModel, 'gemini-3.5-flash');
  const stationLabel = (stationKey) => String(
    config.modelPresets?.[stationKey]?.label || stationKey,
  );

  const unavailableLibrary = new Map();
  const availableProviders = buildProviders(providerStations, {
    env, config, stationLabel, root, session: runtimeName('foldSessionHeader'), baseModel, baseFoldModel, unavailableLibrary,
  });
  const byName = new Map(availableProviders.map((provider) => [provider.name, provider]));
  // 控制台从第一次保存起给三链配置写入 revision，手工维护的旧链沿用原校验。
  const savedConsoleChains = Number.isSafeInteger(config.revision) && config.revision > 0;
  function unavailableReason(station) {
    return unavailableLibrary.get(station)
      ?? (savedConsoleChains ? '没有已配置的可用线路' : undefined);
  }
  const privateModelChain = Array.isArray(config.privateModelChain)
    ? config.privateModelChain.map((spec) => String(spec || '').trim())
    : [];
  if (!availableProviders.length && (!privateModelChain.length || (!unavailableLibrary.size && !savedConsoleChains))) {
    throw new Error('backendMode=openrouter 但缺少 NEWAPI_KEY/GOOGLE_API_KEY/OPENROUTER_API_KEY');
  }
  if (privateModelChain.some((spec) => !spec) || privateModelChain.length > 8) {
    throw new Error('privateModelChain 必须包含 1–8 个非空档位');
  }
  const privateRoutes = privateModelChain.map((spec) => {
    const match = spec.match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
    if (!match) throw new Error(`privateModelChain 格式错误（应为 站key:模型名）：${spec}`);
    const station = match[1].toLowerCase();
    const provider = byName.get(station);
    if (!provider && !unavailableReason(station)) {
      throw new Error(`privateModelChain 包含未配置凭证的站点：${station}`);
    }
    const preset = config.modelPresets?.[station];
    if (!preset || !String(preset.main || '').trim()) {
      throw new Error(`privateModelChain 包含非聊天线路：${station}`);
    }
    const model = match[2].trim();
    if (!model) throw new Error('privateModelChain 模型名不能为空');
    return { station, model, provider };
  });
  if (new Set(privateRoutes.map(({ station, model }) => `${station}\0${model}`)).size !== privateRoutes.length) {
    throw new Error('privateModelChain 不能重复同一站点与模型组合');
  }
  const foldModelChain = Array.isArray(config.foldModelChain)
    ? config.foldModelChain.map((spec) => String(spec || '').trim()).filter(Boolean)
    : [];
  for (const spec of foldModelChain) {
    const match = spec.match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
    if (!match) throw new Error(`foldModelChain 格式错误（应为 站key:模型名）：${spec}`);
    const station = match[1].toLowerCase();
    if (station !== 'fold-endpoint' && (!(byName.has(station) || unavailableReason(station))
        || (!allowsLibraryBackground() && !providerStations.some(({ name }) => name === station)))) {
      throw new Error(`foldModelChain 包含未配置凭证的站点：${station}`);
    }
  }
  if (foldModelChain.filter((spec) => /^fold-endpoint\s*:/i.test(spec)).length > 1) {
    throw new Error('foldModelChain 的专用折叠端点最多只能出现一次');
  }
  // 语义核验链独立于主对话站，避免切主站时大量后台请求意外进入按量渠道。格式同折叠链。
  const semanticVerifierChain = Array.isArray(config.semanticVerifierChain)
    ? config.semanticVerifierChain.map((spec) => String(spec || '').trim()).filter(Boolean)
    : [];
  for (const spec of semanticVerifierChain) {
    const match = spec.match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
    if (!match) throw new Error(`semanticVerifierChain 格式错误（应为 站key:模型名）：${spec}`);
    if (!byName.has(match[1].toLowerCase()) && !unavailableReason(match[1].toLowerCase())) {
      throw new Error(`semanticVerifierChain 包含未配置凭证的站点：${match[1]}`);
    }
  }
  const head = privateRoutes[0];
  const primaryName = String(config.primaryProvider
    || (head && !head.provider ? head.station : availableProviders[0]?.name)).toLowerCase();
  const primaryProvider = byName.get(primaryName);
  if (!primaryProvider && head?.station !== primaryName) {
    throw new Error(`primaryProvider=${primaryName} 没有对应的已配置凭证`);
  }
  let providers = [primaryProvider];
  if (privateRoutes.length) {
    if (head.station !== primaryName) {
      throw new Error('privateModelChain 第一档必须等于 primaryProvider');
    }
    const availableRoutes = privateRoutes.filter(({ station, provider }, index) => {
      if (provider) return true;
      log(`[provider-registry] privateModelChain 第 ${index + 1} 档 ${station} 不可用（${unavailableReason(station)}），跳过`);
      return false;
    });
    if (!availableRoutes.length) throw new Error('privateModelChain 没有可用档位');
    const activeRoutes = config.enableProviderFailover === true
      ? availableRoutes
      : availableRoutes.slice(0, 1);
    providers = activeRoutes.map(({ provider, model }) => ({ ...provider, model }));
  } else if (config.enableProviderFailover === true) {
    if (!Array.isArray(config.providerFailoverOrder) || config.providerFailoverOrder.length < 2) {
      throw new Error('启用跨供应商 failover 必须显式配置 providerFailoverOrder（至少两个 provider）');
    }
    providers = config.providerFailoverOrder.map((name) => {
      const provider = byName.get(String(name).toLowerCase());
      if (!provider) throw new Error(`providerFailoverOrder 包含未配置凭证的 provider: ${name}`);
      return provider;
    });
    if (providers[0].name !== primaryName) {
      throw new Error('providerFailoverOrder 第一项必须等于 primaryProvider');
    }
  }
  // 渠道链（用户需求"自动换渠道"）：同一站子的多个渠道名展开
  // 成 provider 链——主渠道报渠道级错误（quota/无渠道/5xx）时自动滑到下一个，
  // 复用现有 failover 循环和断路器。与跨供应商 failover 互斥（后者优先）。
  // 约定：modelChain[0] 必须等于 config.model，防止两处配置打架。
  if (config.enableProviderFailover !== true && (!head || head.provider)
      && Array.isArray(config.modelChain) && config.modelChain.length > 1) {
    if (String(config.modelChain[0]) !== String(config.model)) {
      throw new Error(`modelChain[0]（${config.modelChain[0]}）必须等于 config.model（${config.model}）`);
    }
    const base = providers[0];
    providers = config.modelChain.map((chainModel, index) => ({
      ...base,
      name: index === 0 ? base.name : `${base.name}#链${index + 1}`,
      model: String(chainModel),
    }));
  }
  const result = { providers, availableProviders, foldModelChain, semanticVerifierChain };
  if (unavailableLibrary.size || savedConsoleChains) {
    // 控制台保存的群链一律是「站:模型」，站不在可用注册表里就收敛，含仅供群聊、整站缺失的站；
    // 手写旧配置里带冒号的普通模型名仍按原语义。
    const inactiveStation = (spec) => {
      const match = String(spec || '').trim().match(/^([A-Za-z][\w-]*)\s*:\s*(.+)$/);
      const station = match?.[1].toLowerCase();
      return match && !byName.has(station) && (unavailableLibrary.has(station) || savedConsoleChains) ? station : null;
    };
    const group = [config.groupModel, ...(Array.isArray(config.groupModelChain) ? config.groupModelChain : [])];
    const skipped = group.filter(spec => spec && inactiveStation(spec));
    if (skipped.length) {
      for (const spec of skipped) {
        log(`[provider-registry] 群聊链 ${spec} 不可用（${unavailableReason(inactiveStation(spec))}），跳过`);
      }
      const [primary = null, ...fallback] = group.filter(spec => spec && !inactiveStation(spec));
      result.groupRoutes = { primary, fallback };
    }
  }
  return result;
}

module.exports = { resolveProviderConfiguration };
