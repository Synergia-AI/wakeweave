// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const { DEFAULT_BACKGROUND_TIMEOUT_MS } = require('../helpers/provider-background-transport.js');

const OPENROUTER_URL = requireDeploySection('endpoints').openRouterChat;

// 旧熔断策略在短暂网络抖动时会过早切走可用渠道。允许配置连败阈值和冷却时长，
// 掉进冷却，而冷却期内折叠只能走渠道链凑合。改默认为 5 次 / 10 分钟，并允许 config
// 覆盖——硬编码的阈值是今天那个 Math.min(x, 90000) 陷阱的同类：配置里改不动的数字，
// 出事时没人想得起来它在代码里。
const FOLD_ENDPOINT_FAILURE_THRESHOLD = 5;
const FOLD_ENDPOINT_COOLDOWN_MS = 10 * 60 * 1000;
const GROUP_SLOW_TIMEOUT_MS = 20_000;
// 群聊链整条挂掉、退到私聊主链以后，不在主链上干等满 5 分钟：隔这么久在后台用一句
// 短话把群聊链按顺序试一遍，哪一环通了，下一批群消息就回到它。5 分钟只剩上限的作用。
// 试探说通了、真消息却又整链失败（短话能过、长对话过不去），间隔翻倍，最多翻到 5 分钟。
const GROUP_RECOVERY_PROBE_MS = 30_000;
const DEFAULT_PRIVATE_HEDGE_AFTER_MS = 120_000;

function normalizeFoldEndpointThinking(value, configured = false) {
  if (!configured) return { type: 'disabled' };
  if (value === null || value === 'omit') return null;
  if (value === true || value === 'enabled') return { type: 'enabled' };
  if (value === false || value === 'disabled' || value === undefined) return { type: 'disabled' };
  if (value && typeof value === 'object') {
    const type = String(value.type || '').trim().toLowerCase();
    if (type === 'enabled' || type === 'disabled') return { type };
  }
  throw new Error('foldEndpoint.thinking 只接受 enabled/disabled、boolean、null 或 omit');
}
// 整条折叠链的总时长上限（缺省 30 分钟 = 3 档 × 单档 10 分钟）。
//
// ⚠️ 这个数是**从生产数据反推**的，不能拍脑袋往小了调。 统计
// 6817 次 outcome=success：中位数 11.8s、p90 69.8s，但**最大 462s**，
// 最近十次大任务是 276/285/296/338/340/462 秒。
// 我一度把它设成 900 秒并按档平分（每档 300 秒），结果正好切在真实工作时长的
// 下沿上——三档全部在干正事的途中被自己砍掉，一次都成不了。
// 单档份额必须容得下 462 秒那种真活，所以每档给足 backgroundTimeoutMs（600s）。
// 长尾由「单档连败冷却」收敛：坏档试 3 次就被跳过 10 分钟，不会每次都收过路费。
const DEFAULT_FOLD_CHAIN_BUDGET_MS = 1800000;
// 单档连败多少次后暂时跳过它，以及跳多久。和折叠专用端点早就有的那套熔断同型，
// 只是把它推广到显式折叠链的每一档。自愈：冷却到期自动放行一次探测。
// 折叠请求的思考档位。
//
// 实测长输入在默认推理档可能耗尽输出预算，也可能长时间无响应。仅提高输出上限会延长无结果的等待。
// 显式使用低推理档能给摘要正文留出预算。几个后台渠道均支持该参数。
const FOLD_REASONING_EFFORT = 'low';
const FOLD_TIER_TRIP_THRESHOLD = 3;
const FOLD_TIER_COOLDOWN_MS = 600000;

// Resolve the configured routes and provider settings without starting transport or touching state files.
function readProviderTopology(opts) {
  const settings = {};
  const configuredProviders = Array.isArray(opts.providers) && opts.providers.length
    ? opts.providers.map((provider, index) => ({
      name: String(provider.name || `provider-${index + 1}`),
      stationKey: String(provider.stationKey || provider.name || `provider-${index + 1}`),
      stationLabel: String(provider.stationLabel || provider.stationKey || provider.name || `provider-${index + 1}`),
      apiKey: String(provider.apiKey || ''),
      extraHeaders: { ...provider.extraHeaders },
      ...(provider.extraBody && typeof provider.extraBody === 'object' ? { extraBody: { ...provider.extraBody } } : {}),
      url: String(provider.url || OPENROUTER_URL),
      model: String(provider.model || opts.model || 'google/gemini-3.5-flash'),
      foldModel: String(provider.foldModel || opts.foldModel || provider.model || opts.model || 'google/gemini-3.5-flash'),
    }))
    : [{
      name: 'primary',
      stationKey: 'primary',
      stationLabel: 'primary',
      apiKey: String(opts.apiKey || ''),
      url: String(opts.backendUrl || OPENROUTER_URL),
      model: String(opts.model || 'google/gemini-3.5-flash'),
      foldModel: String(opts.foldModel || opts.model || 'google/gemini-3.5-flash'),
    }];
  settings.providers = opts.allowProviderFailover === true ? configuredProviders : configuredProviders.slice(0, 1);
  if (settings.providers.some((provider) => !provider.apiKey)) throw new Error('OpenRouterClient provider 缺少 apiKey');
  // 备选渠道只粘滞一段时间。原先 activeProviderIndex 一旦滑到备选就永久留在
  // 那里（_providerOrder 从它开始轮转），主渠道退化成最后候选——
  // 旧站额度耗尽那次，主渠道连续失败把它推到了链 2，用户充值后主渠道早已
  // 恢复，角色却继续跑在另一个池的模型实例上，说话风格整个变了，而日志层面
  // 一切"正常"。粘滞是为了故障期间不必每次都先撞一次坏渠道；过期后必须回到
  // 首选，否则一次网络抖动就能把人格换掉。
  settings.providerStickyMs = Math.max(0, Number(opts.providerStickyMs) || 5 * 60 * 1000);
  settings.providerMaxAttempts = Math.max(1, Math.min(Number(opts.providerMaxAttempts) || 2, 3));
  settings.dmDisabledProviders = new Set(
    (Array.isArray(opts.dmDisabledProviders) ? opts.dmDisabledProviders : [])
      .map((name) => String(name).trim().toLowerCase())
      .filter(Boolean),
  );
  settings.apiKey = settings.providers[0].apiKey;
  settings.model = settings.providers[0].model;
  settings.backendUrl = settings.providers[0].url;
  // 折叠模型换 gemini-3-flash——当前聚合服务的API 没有 2.5-flash-lite 渠道
  // 否则折叠链会反复报告没有可用渠道。
  // 反重力量3渠道整体下架，默认值换活渠道；生产以 config.foldModel 为准
  settings.foldModel = opts.foldModel || (opts.backendUrl ? '[三方1][次] gemini-3.5-flash [不补]' : 'google/gemini-3.1-flash-lite');
  // 群聊模型分路（会诊共识：群聊换 Flash 保速度、私聊保 Pro 保深度）：
  // 配置了就对 family_group/external_group 请求覆盖模型；不配 = 全部走主模型
  settings.groupModel = String(opts.groupModel || '').trim() || null;
  // 某些渠道的流式请求反复返回 400 upstream_error。关闭私聊流式读取时只改变上游取字方式，正文仍整体检查，随后分段投递。
  // config.json 写 "privateStreaming": false 才关；不写或 true 照旧流式。
  settings.privateStreaming = opts.privateStreaming !== false;
  // 群聊优先在同级降级链换渠道，全部不可用时才回到主模型链。这既保留快模型的响应时长，也避免过早回落到较贵的模型。
  // 每项可用站名前缀选择注册表里的渠道。
  settings.groupModelChain = (Array.isArray(opts.groupModelChain) ? opts.groupModelChain : [])
    .map((model) => String(model || '').trim())
    .filter(Boolean);
  // 群聊首选超过专用时限未完成时，
  // 不继续等到全局请求上限，立即进入既有异站降级链。
  // 时限绑定“当前配置的群聊首选”而非某个写死的模型版本；私聊主模型不受影响。
  settings.groupSlowTimeoutMs = Math.max(
    1,
    Number(opts.groupSlowTimeoutMs) || GROUP_SLOW_TIMEOUT_MS,
  );
  // 0 = 关掉恢复试探，回到整链失败后在主链上停满 5 分钟的老样子。
  settings.groupRecoveryProbeMs = opts.groupRecoveryProbeMs == null
    ? GROUP_RECOVERY_PROBE_MS
    : Math.max(0, Number(opts.groupRecoveryProbeMs) || 0);
  // 跨站渠道注册表：所有已配置凭证的站，按名字索引。模型名写成
  // "站名:模型名"（如一个中转站:gemini-3.6-flash）时，这一次请求打到那个站；
  // 前缀必须精确命中注册表，否则整串当普通模型名走主链——一个中转站的
  // "[反重力量] gemini-3.5-flash [不补]" 这类名字因此不会被误判。
  settings.providerRegistry = new Map(
    (Array.isArray(opts.providerRegistry) ? opts.providerRegistry : [])
      .filter((provider) => provider?.name && provider?.url && provider?.apiKey)
      .map((provider) => [String(provider.name).toLowerCase(), provider]),
  );
  // 配电室显式折叠链。每项为「站key:模型名」；fold-endpoint 是保留的
  // 独立折叠凭证入口，其他 key 从 providerRegistry 精确取站。
  // 空数组继续走旧的「专用端点 → provider fold 链」，保持老配置兼容。
  settings.foldModelChain = (Array.isArray(opts.foldModelChain) ? opts.foldModelChain : [])
    .map((spec) => String(spec || '').trim())
    .filter(Boolean);
  // 语义核验独立链（站key:模型名）。空 = 旧行为（跟主对话站走）。
  settings.semanticVerifierChain = (Array.isArray(opts.semanticVerifierChain) ? opts.semanticVerifierChain : [])
    .map((spec) => String(spec || '').trim())
    .filter(Boolean);
  // 思考链翻译独立链与本地/自建端点（可选，未配则回退 foldModelChain）。
  settings.thoughtTranslateModelChain = (Array.isArray(opts.thoughtTranslateModelChain) ? opts.thoughtTranslateModelChain : [])
    .map((spec) => String(spec || '').trim())
    .filter(Boolean);
  settings.thoughtTranslateEndpoint = opts.thoughtTranslateEndpoint?.url && opts.thoughtTranslateEndpoint?.model
    ? {
      url: String(opts.thoughtTranslateEndpoint.url),
      apiKey: String(opts.thoughtTranslateEndpoint.apiKey || ''),
      model: String(opts.thoughtTranslateEndpoint.model),
    }
    : null;
  // 折叠专用端点单独配置 url、apiKey 和 model。对话渠道无法产出正式摘要时，折叠仍可交给独立端点。
  settings.foldEndpoint = opts.foldEndpoint?.url && opts.foldEndpoint?.apiKey
    ? {
      url: String(opts.foldEndpoint.url),
      apiKey: String(opts.foldEndpoint.apiKey),
      model: String(opts.foldEndpoint.model || 'deepseek-v4-pro'),
      // DeepSeek V4 默认开启 thinking；摘要/抽取是结构化压缩任务，显式关闭可避免
      // 推理预算挤占正文与超时。非 DeepSeek/OpenAI-compatible 端点可配置 null/omit
      // 省略该扩展字段，也可显式 enabled 做诊断。
      thinking: normalizeFoldEndpointThinking(
        opts.foldEndpoint.thinking,
        Object.prototype.hasOwnProperty.call(opts.foldEndpoint, 'thinking'),
      ),
    }
    : null;
  settings.foldEndpointMaxConcurrency = Number(opts.foldEndpointMaxConcurrency) || 1;
  // 可从 config 覆盖，见文件头常量处的说明
  settings.foldEndpointFailureThreshold = Math.max(
    1,
    Number(opts.foldEndpointFailureThreshold) || FOLD_ENDPOINT_FAILURE_THRESHOLD,
  );
  settings.foldEndpointCooldownMs = Math.max(
    0,
    Number(opts.foldEndpointCooldownMs) || FOLD_ENDPOINT_COOLDOWN_MS,
  );
  return settings;
}

function readProviderRequestLimits(opts) {
  const settings = {};
  settings.timeoutMs = Number(opts.timeoutMs) || 60000;
  // 非流请求的总超时与流式的「空闲超时」必须分开。原来两者共用
  // timeoutMs：调大它能救非流超时，却会让流式卡死后要等同样久才判定断线。
  // 实测角色的思考模型首字可达 24.7s、单轮 50s，120s 总超时会零星撞线，
  // 每撞一次都是白付一次钱（模型跑完了，本地已经 abort）。默认给 timeoutMs 的两倍。
  settings.requestTimeoutMs = Number(opts.requestTimeoutMs) || settings.timeoutMs * 2;
  // 私聊首选等待过久时并发请求下一个渠道（见 _callApiHedged）。
  // 触发时限兼顾重复计费和卡死时长。设为 0 时改为逐个等待。
  settings.privateHedgeAfterMs = opts.privateHedgeAfterMs === undefined || opts.privateHedgeAfterMs === null
    ? DEFAULT_PRIVATE_HEDGE_AFTER_MS : Math.max(0, Number(opts.privateHedgeAfterMs) || 0);
  // 后台活（折叠 / 日卡周卡 / 语义抽取）此前借用 timeoutMs×2、
  // 再被 300s 硬顶盖住，也就是 220s。但折叠是后台任务，慢一点不影响用户，
  // 真正伤人的是「跑完了、钱扣了、结果没落地」。给它独立超时，对话的
  // timeoutMs 一动不动——调宽后台不该拖慢对话的断线判定，反过来也一样。
  // 默认 10 分钟。后台活慢不伤人，「跑完了、钱扣了、结果没落地」才伤人——
  // 需要给后台任务更多时间时，只调整独立的后台超时。
  settings.backgroundTimeoutMs = Math.max(
    1000,
    Number(opts.backgroundTimeoutMs) || DEFAULT_BACKGROUND_TIMEOUT_MS,
  );
  // 实证（usage 日志 completion_tokens_details，连续 5 次）：
  // comp=6000 里 reasoning 占 5,888-5,951，正文只剩几十 token，日卡因此报
  // 「生成返回空正文」。glm-5.3-flash 是强制思考模型（关不掉，智谱 400
  // code 1210「请使用 low、high 或 max」），思考与正文抢同一个输出预算。
  //
  // 提高旧上限仍会让推理挤占正文。后台折叠允许较长输出，缺省省略 max_tokens，由模型自然结束。
  // 只有当某个站硬要求这个字段时，才在 config 里给它显式配一个数。
  // 整条折叠链的总预算。单档给足时间是对的（大 payload 真要跑五六分钟），
  // 但 3 档 × 2 次重试 × 600 秒 ≈ 60 分钟不该发生——那段时间后台通道全被占着。
  // 每一档自己的连败计数与冷却截止（key = 站key:模型名）
  settings.foldTierTripThreshold = Math.max(
    1,
    Number(opts.foldTierTripThreshold) || FOLD_TIER_TRIP_THRESHOLD,
  );
  settings.foldTierCooldownMs = Math.max(
    1000,
    Number(opts.foldTierCooldownMs) || FOLD_TIER_COOLDOWN_MS,
  );
  settings.foldChainBudgetMs = Math.max(
    1000,
    Number(opts.foldChainBudgetMs) || DEFAULT_FOLD_CHAIN_BUDGET_MS,
  );
  // null / 'default' = 不发这个参数（回到站点默认）；其余值原样发出。
  settings.foldReasoningEffort = opts.foldReasoningEffort === null
    || opts.foldReasoningEffort === 'default'
    ? null
    : String(opts.foldReasoningEffort || FOLD_REASONING_EFFORT);
  settings.foldMaxTokens = Number.isFinite(Number(opts.foldMaxTokens))
    && Number(opts.foldMaxTokens) > 0
    ? Math.trunc(Number(opts.foldMaxTokens))
    : null;
  return settings;
}

module.exports = { readProviderTopology, readProviderRequestLimits };
