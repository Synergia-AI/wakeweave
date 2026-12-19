// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { installedDeployProfile, requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const { createModelOutbound } = require('../../core/transport/model-outbound.js');
const path = require('node:path');
const os = require('node:os');
const { deployRoot, deployPath, codeRoot, workspaceRoot } = require('../../core/config/deploy-root.js');
const { createMemoryService } = require('../../memory/recall/memory-service.js');
const { tetherMemoryPaths } = require('../../core/config/memory-backend.js');
const { resolveProviderConfiguration } = require('../../providers/routing/engine-provider-registry.js');

function createOpenRouterBackend({ config, env, files, memoryRuntimeRole, memoryContextSnapshotFile,
  memoryLookupResultDir, memoryJobs, notify, onThoughtDelivery, log }) {
  // 懒加载：选中此后端后才加载它的依赖。
  const { OpenRouterClient } = require('./composition/openrouter-client');
  const { providers, availableProviders, foldModelChain, semanticVerifierChain, groupRoutes } =
    resolveProviderConfiguration(config, env, { log });
  const memoryService = createMemoryService(config);
  const memoryPaths = tetherMemoryPaths(config);
  const deployPaths = requireDeploySection('paths');
  const wsRoot = workspaceRoot();
  const safeWsRoot = ['/', '/home', '/Users', '/srv', '/opt', '/var', '/tmp'].includes(wsRoot) ? null : wsRoot;
  const defaultReadRoots = safeWsRoot
    ? [safeWsRoot, path.join(os.homedir(), '.gemini', 'GEMINI.md')]
    : [deployRoot(), codeRoot()];
  const defaultWorkRoots = [deployPaths.worksDir];
  return new OpenRouterClient({
    personaPath: config.personaPath,
    modelOutbound: createModelOutbound(installedDeployProfile()?.modelOutbound, { env: { ...process.env, ...env }, log }),
    providers,
    allowProviderFailover: config.enableProviderFailover === true || providers.length > 1,
    providerMaxAttempts: Number(config.providerMaxAttempts) || 2,
    dmDisabledProviders: Array.isArray(config.dmDisabledProviders)
      ? config.dmDisabledProviders
      : [],
    apiKey: providers[0].apiKey,
    model: providers[0].model,
    backendUrl: providers[0].url,
    // 折叠模型改为 config 可配（反重力量3渠道整体下架事故后，
    // 主模型/折叠模型都不再写死渠道前缀，站子渠道变动只改 config.json）
    foldModel: providers[0].foldModel,
    // 群聊模型分路：群聊快模型、私聊主模型
    groupModel: groupRoutes ? groupRoutes.primary : config.groupModel || null,
    // 私聊可关闭流式读取，给只在非流式请求中稳定的渠道保留回退路径。
    privateStreaming: config.privateStreaming,
    // 群聊降级链。首选挂了在链上换渠道，全挂才回主模型链。
    groupModelChain: groupRoutes?.fallback ?? (Array.isArray(config.groupModelChain) ? config.groupModelChain : []),
    // 群聊首选 Flash 达到专用时限时转入既有快速降级链，避免阻塞群聊节奏。私聊和备用模型的超时各自独立。
    groupSlowTimeoutMs: Number(config.groupSlowTimeoutMs) || 20_000,
    // 折叠专用端点的熔断参数（原为代码内硬编码 3 次 / 30 分钟）
    foldEndpointFailureThreshold: Number(config.foldEndpointFailureThreshold) || undefined,
    foldEndpointCooldownMs: Number(config.foldEndpointCooldownMs) || undefined,
    foldEndpointMaxConcurrency: Number(config.foldEndpointMaxConcurrency) || 1,
    // 折叠链与主链／群聊一样由配电室显式逐档编排。
    // 保留 fold-endpoint 这条独立凭证入口；普通站使用 providerRegistry。
    foldModelChain,
    thoughtTranslateModelChain: Array.isArray(config.thoughtTranslateModelChain) ? config.thoughtTranslateModelChain : [],
    thoughtTranslateEndpoint: (env.THOUGHT_TRANSLATE_URL && (env.THOUGHT_TRANSLATE_MODEL || config.thoughtTranslateEndpoint?.model)) ? {
      url: `${env.THOUGHT_TRANSLATE_URL.replace(/\/$/, '')}/v1/chat/completions`,
      apiKey: env.THOUGHT_TRANSLATE_API_KEY || config.thoughtTranslateEndpoint?.apiKey || '',
      model: env.THOUGHT_TRANSLATE_MODEL || config.thoughtTranslateEndpoint.model,
    } : (config.thoughtTranslateEndpoint?.url && config.thoughtTranslateEndpoint?.model ? {
      url: String(config.thoughtTranslateEndpoint.url),
      apiKey: env.THOUGHT_TRANSLATE_API_KEY || config.thoughtTranslateEndpoint.apiKey || '',
      model: String(config.thoughtTranslateEndpoint.model),
    } : null),
    helperQuotaFile: config.helperQuotaFile || process.env.HELPER_QUOTA_FILE || path.join(path.dirname(files.historyFile), 'helper-quota.sqlite3'),
    semanticVerifierChain,
    // 跨站渠道注册表：groupModel / 探活支持 "站名:模型名" 前缀，
    // 让群聊分路能打到主链之外的站（如一个中转站的免费 gemini-3.6-flash）。
    // 不带前缀的模型名行为不变，仍走主 provider——向后兼容。
    providerRegistry: availableProviders,
    // 折叠专用端点（用户的 DeepSeek 官方 key，.env.openrouter）
    // 部分渠道在模型执行前就过滤折叠输入，换同站的模型无法恢复。
    // 折叠端点使用单独的密钥和计费账户，避免折叠用量与对话相互影响。
    foldEndpoint: (env.FOLD_API_KEY && env.FOLD_URL) ? {
      url: `${env.FOLD_URL.replace(/\/$/, '')}/v1/chat/completions`,
      apiKey: env.FOLD_API_KEY,
      // 折叠端点可用的模型由密钥所属分组决定。配置丢失时沿用当前模型，避免静默回落到已下线的固定型号。
      model: config.foldEndpointModel || 'glm-5.3-flash',
    } : (env.BAILIAN_API_KEY && env.BAILIAN_URL) ? {
      url: `${env.BAILIAN_URL.replace(/\/$/, '')}/chat/completions`,
      apiKey: env.BAILIAN_API_KEY,
      model: config.foldEndpointModel || 'deepseek-v4-pro',
    } : (env.DEEPSEEK_API_KEY ? {
      url: config.foldEndpointUrl || requireDeploySection('endpoints').deepseekFold,
      apiKey: env.DEEPSEEK_API_KEY,
      model: config.foldEndpointModel || 'deepseek-v4-pro',
    } : null),
    diaryDir: config.diaryDir || null,
    // 活动原文由 token 软水位触发，回落到目标水位；轮数只做异常上限。
    // summaryHistoryLimit 在分层上下文启用后不再决定日内语义，只是异常护栏。
    roundsBudget: Number(config.historyRoundsBudget) || 30,
    historyHardTokenCap: Number(config.historyHardTokenCap) || 150000,
    historyActiveSoftTokens: Number(config.historyActiveSoftTokens) || 36000,
    historyActiveTargetTokens: Number(config.historyActiveTargetTokens) || 24000,
    historyRoundHardLimit: Number(config.historyRoundHardLimit) || 120,
    historyMinimumRawTailRounds: Number(config.historyMinimumRawTailRounds) || 8,
    summaryHistoryLimit: Number(config.historySummaryLimit) || 64,
    // 这是写进折叠 prompt 的「长度上限 N 字」，不是硬截断。
    // 1500 是原始默认，而真实摘要长期在 3.4k-5.9k 字——等于每轮都在叫模型
    // 压得更狠，它压不动只好硬扛。改成 6000 让指令贴近实际，不再逼它丢东西。
    foldSummaryMaxChars: Number(config.historyFoldSummaryMaxChars) || 6000,
    memoryCardDir: config.memoryCardDir || null,
    memoryFoldLogDir: config.memoryFoldLogDir || null,
    memoryIntimacyPolicy: config.memoryIntimacyPolicy || 'pending',
    memoryCardAutoGenerate: config.memoryCardAutoGenerate !== false,
    memoryEventsInSeparateWorker: config.memoryEventsInSeparateWorker === true,
    memoryDayCardWriter: config.memoryDayCardWriter || 'default',
    memoryDayCardWriterFallback: config.memoryDayCardWriterFallback || null,
    miyaipCardWriter: env.MIYAIP_KEY && env.MIYAIP_URL
      ? { url: env.MIYAIP_URL, key: env.MIYAIP_KEY, model: config.miyaipCardModel || 'gpt-5.6-sol' }
      : null,
    memoryPeriodCardWriter: config.memoryPeriodCardWriter || 'default',
    opusCardDir: config.opusCardDir || null,
    memoryFollowupLedger: config.memoryFollowupLedger === true,
    solCardDir: config.solCardDir || null,
    memoryContextTokenBudget: Number(config.memoryContextTokenBudget) || 180000,
    memoryRecentWeekCount: Number(config.memoryRecentWeekCount) || 4,
    // 可核验层带几周周投影，缺省 0（不带）；设成 4 可恢复旧行为。
    semanticVerifiedRecentWeekCount: Number(config.semanticVerifiedRecentWeekCount) || 0,
    // 本周的日投影缺省不传入可核验层，显式设 true 可恢复。
    semanticVerifiedCurrentWeekDays: config.semanticVerifiedCurrentWeekDays === true,
    semanticMemoryMode: config.semanticMemoryMode || 'off',
    // 用户状态卡目录（单写者=chat 角色）。生产显式配状态卡目录
    statusCardDir: config.statusCardDir
      || path.join(path.dirname(files.historyFile), 'status-card'),
    semanticMemoryDir: config.semanticMemoryDir
      || path.join(path.dirname(files.historyFile), runtimeName('semanticMemoryDir')),
    ...memoryPaths,
    tetherLocalRecall: Boolean(memoryPaths.memoryCardDir),
    tetherDefaultCardLayout: Boolean(memoryPaths.memoryCardDir && !config.memoryCardDir),
    semanticConversationId: config.semanticConversationId
      || runtimeName('mainConversationId'),
    semanticVerifierModel: config.semanticVerifierModel || null,
    semanticVerifierMode: config.semanticVerifierMode || 'serial',
    semanticBatchMaxClaims: Number(config.semanticBatchMaxClaims) || 4,
    semanticBatchMaxVerdictFields: Number(config.semanticBatchMaxVerdictFields) || 20,
    semanticBatchHighRisk: config.semanticBatchHighRisk === true,
    // on-demand 只在 memory_lookup_verified 查询到具体段时核验该段，
    // 缺省 eager 会立即消化积压，保留旧调用方的核验方式。
    semanticVerifyPolicy: config.semanticVerifyPolicy === 'on-demand' ? 'on-demand' : 'eager',
    semanticFoldVerify: config.semanticFoldVerify !== false,
    memoryRuntimeRole,
    memoryContextSnapshotFile,
    memoryContextSnapshotMaxBytes: Number(config.memoryContextSnapshotMaxBytes) || undefined,
    memoryLookupResultDir,
    enqueueMemoryJob: (job) => memoryJobs.enqueue(job),
    // 主回复后端开关的配置（缺省 null＝关闭，ask 原路不变）。只给聊天进程；记忆 worker 不建 agy 执行器。
    agyMain: memoryRuntimeRole === 'chat' ? (config.agyMain || null) : null,
    historyFile: files.historyFile,
    circuitFile: files.circuitFile,
    usageLogFile: files.usageLogFile,
    readFileRoots: Array.isArray(config.readFileRoots) ? config.readFileRoots : defaultReadRoots,
    attachmentDir: deployPath('telegram-files'),
    agentWorkspaceRoots: Array.isArray(config.agentWorkspaceRoots)
      ? config.agentWorkspaceRoots
      : defaultWorkRoots,
    familyGroupId: Object.entries(config.allowedGroups || {})
      .find(([, group]) => group?.title === runtimeName('familyDisplay'))?.[0] || null,
    // search_memory（搜索后端 MCP 子进程）：两个键都配了才启用。
    // command 指到独立 prefix 安装的 baoer_signal_grep_mcp，cwd 锁记忆 VFS 根。
    // 阶段 2：工具权限规则和 search_code 的根，从引擎配置直接转传（没配就是 undefined，openrouter-client 照旧自己读 config.json 兜底）
    toolPolicy: config.toolPolicy,
    searchCodeCwd: config.searchCodeCwd,
    searchMemoryCommand: config.searchMemoryCommand || null,
    searchMemoryCwd: config.searchMemoryCwd || null,
    searchMemoryToolCwd: config.searchMemoryToolCwd || null,
    searchMemoryRawCwd: config.searchMemoryRawCwd || null,
    searchMemoryTimeoutMs: Number(config.searchMemoryTimeoutMs) || undefined,
    ownerIds: config.privateUserIds || [],
    // 缺省与 agy 分支、README 一致取 120000：角色人格冗长 + reasoning 模型
    // 常顶到 60s+，缺省 60000 会在 config 键丢失时静默把超时减半。
    timeoutMs: Number(config.timeoutMs) || 120000,
    // 非流请求的总超时，与上面那个「流式空闲超时」分开。
    // 缺省是 timeoutMs 的两倍；不够时只调这一个，不会拖慢流式卡死判定。
    requestTimeoutMs: Number(config.requestTimeoutMs) || undefined,
    // 后台活（折叠 / 日卡周卡 / 语义抽取）的独立超时，默认
    // 10 分钟；对话的 timeoutMs 不受影响。折叠慢不伤人，白烧才伤人。
    backgroundTimeoutMs: Number(config.backgroundTimeoutMs) || undefined,
    // 折叠输出上限。**缺省不发 max_tokens**，让模型写完自己停；
    // 只有站点硬要求这个字段时才在 config 里配一个数。三站均已实测不发也正常
    // 返回 finish_reason=stop（智谱 40.6s／一个中转站 52.2s／硅基流动 8.1s）。
    foldMaxTokens: Number(config.foldMaxTokens) || undefined,
    // 整条折叠链的总时长上限（缺省 15 分钟）。单档给足时间，
    // 但一次折叠不该把后台通道占满一小时。
    foldChainBudgetMs: Number(config.foldChainBudgetMs) || undefined,
    // 折叠请求的思考档位，缺省 'low'。设成 'default' 或 null
    // 则不发这个参数。见 openrouter-client.js 里 FOLD_REASONING_EFFORT 的
    // 长注释——不发它会让模型在真实材料上一路想到站点上限，正文为 0。
    foldReasoningEffort: config.foldReasoningEffort === undefined
      ? undefined
      : config.foldReasoningEffort,
    memoryService,
    hubBase: memoryService.base,
    // chat 只在达到全局压缩水位时投递不可变 fold-request；真正的折叠、校对和
    // 记忆整理全部由记忆服务-worker 完成，不保留同进程回调兜底。
    onFoldRequested: (info) => {
      if (memoryRuntimeRole !== 'chat') return;
      const queued = memoryJobs.enqueue({
        type: 'fold-request',
        idempotencyKey: info.idempotencyKey,
        rounds: info.rounds || [],
      });
      log(`[memory] 达到全局压缩水位，已交给 worker job=${queued.jobId}${queued.duplicate ? ' duplicate' : ''}`);
    },
    notify,
    onThoughtDelivery,
    log,
  });
}

module.exports = { createOpenRouterBackend };
