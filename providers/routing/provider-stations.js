// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const trimUrl = (url) => url.replace(/\/$/, '');
const v1ChatUrl = (url) => `${trimUrl(url)}/v1/chat/completions`;
const chatUrl = (url) => `${trimUrl(url)}/chat/completions`;
const opencodeChatUrl = (url) => `${trimUrl(url).replace(/\/zen\/v1$/, '/zen/go/v1')}/chat/completions`;

function configuredStation(identity, rules) {
  return Object.freeze({
    get name() { return runtimeName(identity); },
    get stationKey() { return runtimeName(identity); },
    get keyEnv() { return runtimeName(identity + 'KeyEnv'); },
    get urlEnv() { return runtimeName(identity + 'UrlEnv'); },
    ...rules,
  });
}

// 后台站兼容空地址的旧调用，聊天站仍沿用各自的 URL 函数。
function backgroundStation(letter, rules) {
  return configuredStation('backgroundStation' + letter, {
    ...rules,
    url: (value) => rules.url(String(value || '')),
  });
}

// 后台四站集中定义，卡片与引擎共用。
// 链里写「站key:模型名」，模型以链里写的为准；这里的 model/foldModel 只是配电室单独选站时的默认值。
const backgroundProviderStations = Object.freeze([
  // 第 1 站的订阅通道使用独立路径 /zen/go/v1 与 x-opencode-session。
  backgroundStation('A', {
    url: opencodeChatUrl,
    extraHeaders: ({ session }) => ({ 'x-opencode-session': session }),
    model: (config) => config.opencodeModel || 'deepseek-v4-flash',
    foldModel: (config) => config.opencodeFoldModel || 'deepseek-v4-flash',
    extraBody: () => ({}),
  }),
  // 第 2 站只提供 GPT 模型。地址已带 /v1。
  backgroundStation('B', {
    url: chatUrl,
    model: () => 'gpt-5.6-sol',
    foldModel: () => 'gpt-5.6-sol',
    extraBody: () => ({ reasoning_effort: 'low' }),
  }),
  // 第 3 站的地址已带 /v1；关思考的写法是 enable_thinking:false。
  backgroundStation('C', {
    url: chatUrl,
    model: (config) => config.siliconflowModel || 'deepseek-ai/DeepSeek-V4-Flash',
    foldModel: (config) => config.siliconflowFoldModel || 'deepseek-ai/DeepSeek-V4-Flash',
    extraBody: () => ({ enable_thinking: false }),
  }),
  // 第 4 站沿用聊天站的地址，使用单独的后台凭据。
  backgroundStation('D', {
    url: v1ChatUrl,
    model: () => 'deepseek-v4.1-flash',
    foldModel: () => 'deepseek-v4.1-flash',
    extraBody: () => ({}),
  }),
]);

// 后端按接入配置优先、官方直连其次、聚合接口最后的顺序选择。
// 兼容输入：旧站键仍用于查找配置中的路由和预设，对应的环境变量名与模型字段也沿用原名。
const providerStations = Object.freeze([
  {
    name: 'newapi',
    stationKey: 'newapi',
    keyEnv: 'NEWAPI_KEY',
    urlEnv: 'NEWAPI_URL',
    url: v1ChatUrl,
    model: (config, { baseModel }) => config.model || baseModel,
    foldModel: (config, { baseFoldModel }) => config.foldModel || baseFoldModel,
  },
  // 主链备用站的模型名可能与首选站不同，因此各站绑定自己的模型名。
  {
    name: 'kongbeiqie',
    stationKey: 'kongbeiqie',
    keyEnv: 'KONGBEIQIE_KEY',
    urlEnv: 'KONGBEIQIE_URL',
    url: v1ChatUrl,
    model: (config) => config.kongbeiqieModel || '[企业次cli]gemini-3.1-pro-preview',
    foldModel: (config) => config.kongbeiqieFoldModel || '[企业次cli]gemini-3.5-flash',
  },
  configuredStation('chatStationA', {
    url: v1ChatUrl,
    model: (config) => config.modelPresets?.[runtimeName('chatStationA')]?.main || '【克按量2-CCMax-6.4/32】Claude-opus-5-5',
    foldModel: (config) => config.modelPresets?.[runtimeName('chatStationA')]?.main || '【克按量2-CCMax-6.4/32】Claude-opus-5-5',
  }),
  // 用户给的 jiushi 站：只登记成配电室可选站，不进主链。
  // 实测 [满血]gemini-3.1-pro-preview 能带工具、上下文不截；[Bu满血] 两条一带函数工具就 400，别选。
  {
    name: 'jiushi',
    stationKey: 'jiushi',
    keyEnv: 'JIUSHI_KEY',
    urlEnv: 'JIUSHI_URL',
    url: v1ChatUrl,
    model: (config) => config.modelPresets?.jiushi?.main || '[满血]gemini-3.1-pro-preview',
    foldModel: (config) => config.modelPresets?.jiushi?.main || '[满血]gemini-3.1-pro-preview',
  },
  // 用户给的 wanwanzhou 站：只登记成配电室可选站，不进主链。
  // 实测 gemini-3.8-flash：模型清单里有，普通回复和带函数工具都正常。
  {
    name: 'wanwanzhou',
    stationKey: 'wanwanzhou',
    keyEnv: 'WANWANZHOU_KEY',
    urlEnv: 'WANWANZHOU_URL',
    url: v1ChatUrl,
    model: (config) => config.modelPresets?.wanwanzhou?.main || 'gemini-3.8-flash',
    foldModel: (config) => config.modelPresets?.wanwanzhou?.main || 'gemini-3.8-flash',
  },
  // 用户给的 jiuzhan 站：只登记成配电室可选站，不进主链；用哪个模型主人在配电室里挑。
  {
    name: 'jiuzhan',
    stationKey: 'jiuzhan',
    keyEnv: 'JIUZHAN_KEY',
    urlEnv: 'JIUZHAN_URL',
    url: v1ChatUrl,
    model: (config) => config.modelPresets?.jiuzhan?.main || '[WY]gemini-3.1-pro-antigravity',
    foldModel: (config) => config.modelPresets?.jiuzhan?.main || '[WY]gemini-3.1-pro-antigravity',
  },
  // 此按量渠道只登记到可选站列表，不进入主链。已验证当前使用的客户端可以请求，无须追加请求头。
  configuredStation('chatStationB', {
    url: v1ChatUrl,
    model: (config) => config.modelPresets?.[runtimeName('chatStationB')]?.main || 'gemini-4-argon',
    foldModel: (config) => config.modelPresets?.[runtimeName('chatStationB')]?.main || 'gemini-4-argon',
  }),
  // 后台折叠、语义核验和状态卡使用独立渠道链计费，不进入对话主链。
  // 订阅渠道优先，按量渠道兜底。选模型时分别验证折叠能保留原文措辞，以及核验和状态卡能按合同输出。
  // 同一模型完成核验与生成摘要的行为可能不同。
  {
    name: 'commandcode',
    stationKey: 'commandcode',
    keyEnv: 'COMMANDCODE_KEY',
    urlEnv: 'COMMANDCODE_URL',
    url: chatUrl,
    model: (config) => config.commandcodeModel || 'deepseek/deepseek-v4.1-flash',
    foldModel: (config) => config.commandcodeFoldModel || 'deepseek/deepseek-v4.1-flash',
    extraBody: () => ({}),
  },
  // 独立聊天站复用 Go 凭据，不改变 opencode 后台链的模型或请求头。
  {
    name: 'opencode-argon',
    stationKey: 'opencode-argon',
    keyEnv: 'OPENCODE_KEY',
    urlEnv: 'OPENCODE_URL',
    url: opencodeChatUrl,
    extraHeaders: () => ({ 'x-opencode-session': runtimeName('chatSessionHeader'), 'User-Agent': runtimeName('chatUserAgent') }),
    model: (config) => config.modelPresets?.['opencode-argon']?.main || 'gemini-4-argon',
    foldModel: (config) => config.modelPresets?.['opencode-argon']?.main || 'gemini-4-argon',
  },
  // 折叠按成本从低到高安排，最贵一档仅兜底，保持配置顺序。该链独立计费，只处理折叠和记忆。
  // 当前站的 base 已带接口版本前缀，只拼接 /chat/completions。
  {
    name: 'zhipu',
    stationKey: 'zhipu',
    keyEnv: 'ZHIPU_KEY',
    urlEnv: 'ZHIPU_URL',
    url: chatUrl,
    model: (config) => config.zhipuModel || 'glm-5.3-flash',
    foldModel: (config) => config.zhipuFoldModel || 'glm-5.3-flash',
    extraBody: () => ({}),
  },
  // 向兜底继续降级前，可先使用按次计费的后台渠道。使用独立后台配置，避免与对话混用账目。
  {
    name: 'kbqmem',
    stationKey: 'kbqmem',
    keyEnv: 'KONGBEIQIE_MEMORY_KEY',
    urlEnv: 'KONGBEIQIE_URL',
    url: v1ChatUrl,
    model: () => '[次]deepseek-v4.1-flash',
    foldModel: () => '[次]deepseek-v4.1-flash',
    extraBody: () => ({}),
  },
  // 备用站（按日签到赠额度）：只做后台折叠链的最后一档备用。
  // 实测 deepseek-v4.1 不报 content_filter，但会软化敏感原词、
  // 丢细节，所以压在最后兜底，别往前挪。同 key 并发打会 503，后台链本来就是串行的。
  {
    name: 'vyce',
    stationKey: 'vyce',
    keyEnv: 'VYCE_KEY',
    urlEnv: 'VYCE_URL',
    url: chatUrl,
    model: () => 'deepseek-v4.1',
    foldModel: () => 'deepseek-v4.1',
    extraBody: () => ({}),
  },
  // 后台四站共用一份定义，供折叠链、核验链、状态卡与事件卡使用。
  ...backgroundProviderStations,
  // 此站的群聊分路和备用额度来自上游，可随时收紧，因此不进入默认主链。
  configuredStation('chatStationC', {
    url: v1ChatUrl,
    model: (config) => config[runtimeName('chatStationCModelField')] || 'gemini-3.6-flash',
    foldModel: (config) => config[runtimeName('chatStationCFoldModelField')] || 'gemini-3.6-flash',
  }),
  {
    name: 'google',
    stationKey: 'google',
    keyEnv: 'GOOGLE_API_KEY',
    endpoint: 'googleChat',
    model: (config, { baseModel }) => config.googleModel || baseModel,
    foldModel: (config, { baseFoldModel }) => config.googleFoldModel || baseFoldModel,
  },
  {
    name: 'openrouter',
    stationKey: 'openrouter',
    keyEnv: 'OPENROUTER_API_KEY',
    endpoint: 'openRouterChat',
    model: (config, { baseModel }) => config.openRouterModel || `google/${baseModel}`,
    foldModel: (config, { baseFoldModel }) => config.openRouterFoldModel || `google/${baseFoldModel}`,
  },
].map(Object.freeze));

function buildProviders(stations, { env, config, stationLabel, session, baseModel, baseFoldModel, root, unavailableLibrary }) {
  const providers = [];
  const defaults = { baseModel, baseFoldModel };
  for (const station of stations) {
    const { keyEnv, urlEnv } = station;
    const apiKey = env[keyEnv];
    if (!apiKey) continue;
    const baseUrl = urlEnv ? env[urlEnv] : null;
    if (urlEnv && !baseUrl) continue;
    providers.push({
      name: station.name,
      stationKey: station.stationKey,
      stationLabel: stationLabel(station.stationKey),
      apiKey,
      url: station.endpoint ? requireDeploySection('endpoints')[station.endpoint] : station.url(baseUrl),
      ...(station.extraHeaders ? { extraHeaders: station.extraHeaders({ session }) } : {}),
      model: station.model(config, defaults),
      foldModel: station.foldModel(config, defaults),
      ...(station.extraBody ? { extraBody: station.extraBody() } : {}),
    });
  }
  if (stations === providerStations || stations === backgroundProviderStations) {
    const { libraryProviders } = require('./station-library/engine-providers.js');
    const backgroundOnly = stations === backgroundProviderStations;
    for (const provider of libraryProviders({ root, config, backgroundOnly, baseModel, baseFoldModel, unavailableLibrary })) {
      if (!providerStations.some(({ name }) => name === provider.name)) providers.push(provider);
    }
  }
  return providers;
}

module.exports = { backgroundProviderStations, buildProviders, providerStations };
