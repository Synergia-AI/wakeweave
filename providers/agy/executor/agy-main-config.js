// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

/*
 * agy-main-config.js —— agy 主回复执行器的配置缺省、规范化和跨块共用的常量（从 agy-main-executor.js 拆出，行为不变）
 *
 * 输入：config.agyMain 原样（来自 config.json）。输出：规范化后的配置对象（或 null = 整个功能关闭）。
 * 纯函数和常量，没有状态。
 */

const { requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
const handoff = require('../handoff/agy-handoff.js');
const { codeFile } = require('../../../core/config/deploy-root.js');
const { SEGMENT_OVERHEAD_BYTES } = require('../handoff/agy-prompt-split.js');
const { GROUP_ZONES } = require('./agy-lanes.js');

const DEFAULTS = Object.freeze({
  modelId: 'gemini-4-carbon-medium',
  scope: ['dm', 'terminal'],
  softLimit: 500000,
  hardRatio: 0.7,
  rawTokenTarget: 100000,
  ownerActiveWindowMs: 10 * 60 * 1000,
  turnTimeoutMs: 3 * 60 * 1000,
  handoffTimeoutMs: 5 * 60 * 1000,
  startTimeoutMs: 60 * 1000,
  requestTimeoutMs: 60 * 1000,
  quotaCooldownMs: 30 * 60 * 1000,
  maxConsecutiveFailures: 5,
  stopTimeoutMs: 10 * 1000,
  contextSizeHint: 1048576,
  // agy 会自动把整窗压缩成简短摘要，而且协议不报错。各模型的实测压缩线不同：
  // 3.8 Flash 在 24.4 万正常、送到 27.8 万那一句被压；Hydrogen 在 49.2 万正常、送到 52.6 万被压；Argon、Neon 垫到 30 万没压。
  // 关不掉也调不了，只能躲：换窗的软线、硬线都按「这个模型的压缩线」往下留余量；一轮送进去会越线就先换窗。
  compactLines: Object.freeze([Object.freeze({ match: 'flash', line: 262144 })]),
  compactLineDefault: 524288,
  compactSoftMargin: 100000,
  compactHardMargin: 60000,
  compactSendReserve: 30000,
  // 软线低于这个数的模型，窗装不下一次交接（人设加记忆卡加原文约 18 万）之后的正常聊天，这种模型不走 agy
  minUsableSoftLimit: 250000,
  connectTimeoutMs: 10 * 1000,
  // 真机（agy 1.5.10）：单条 prompt 约 191,655 字节（UTF-8，整条算）以上被静默丢掉，只留 <truncated N bytes>。
  // 留余量取 15 万字节；任何一条发给 agy 的 prompt 都不超过它，超了就拆。
  maxPromptBytes: 150000,
  // 截断自检：一条 prompt 发完，agy 报告的上下文增量至少要有「我们的 token 估算 × 这个比例」。
  // 估算按一个汉字一 token，真机约 0.8 token/汉字，所以下限取 0.6；截断样本的实测比例约 0.43。
  truncationMinRatio: 0.6,
  // 估算不到这么多 token 的小 prompt 不做比对（agy 自己每轮的开销会把比例搅乱）
  truncationCheckMinTokens: 2000,
  // agy 出字这条同步路径（起客户端、续接、前置资料段、本轮、等工具收尾）合起来的总预算
  turnBudgetMs: 4 * 60 * 1000,
  // 后台换窗失败后的退避：第 n 次失败后等 base × 2^(n-1)，最多 max
  reseedBackoffBaseMs: 60 * 1000,
  reseedBackoffMaxMs: 30 * 60 * 1000,
  // 「换窗不再落 API」：撞上后台换窗的那一轮（换窗在途，或这一轮判出要换窗）最多等这么久，
  // 新窗开好就交给 agy；0 = 不等，照旧走 API。线上一周换窗中位 21 秒、最长 62 秒。缺省关，线上配置打开（上限 10 分钟）。
  reseedWaitMs: 0,
  // 一轮写完历史、窗该换了，就在两轮之间当场后台换，不占下一轮；主人正聊着（可拖的换窗）就等主人停够 ownerActiveWindowMs 再换。
  // 缺省关（关着时和以前逐字一样），线上配置打开。
  reseedBetweenTurns: false,
  // 距上一次 agy 回合（或换窗）结束这么久、且没有回合或换窗在途，就停掉 agy 客户端省内存；会话留在 agy 磁盘上
  idleStopMs: 30 * 60 * 1000,
  // 连续这么多段拿不到 agy 的上下文用量（截断自检做不了），记一条醒目的警告
  unknownUsageWarnAfter: 3,
  // 阶段 2：/model 能选的模型（用户点名的四行：Carbon、Argon、Hydrogen、3.8 Flash 加各自档位）
  toolTurnTimeoutMs: 420 * 1000,
  toolTurnBudgetMs: 420 * 1000,
  modelRetryBaseMs: 60 * 1000,
  modelRetryMaxMs: 10 * 60 * 1000,
  models: Object.freeze([
    'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
    'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
    'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high',
    'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
    'gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high',
  ]),
  // 阶段 3 第一段：第一稿被判成拒绝（安全模板）时，把这一轮从窗里撤回、原样重发重抽，最多 maxRedraws 次；
  // 还被拒才交给 API。撤回靠小帮手进程（socketPath），一次约 10 秒；整轮预算剩不到 minBudgetMs 就不再重抽。
  rewind: Object.freeze({
    enabled: false,
    socketPath: requireDeploySection('paths').agyRewindSocket,
    timeoutMs: 45000,
    maxRedraws: 2,
    minBudgetMs: 60000,
  }),
  // 心跳走 CLI：心跳那一拍在 agy 上的整轮上限（含工具）。整拍只有 15 分钟，agy 吃太久，退回 API 后就不够写了
  // 连发使用与普通心跳相同的准入条件。过去拒稿只能重开整窗，因此连发走 API。
  // 现在被拒能撤回重抽、不合格能撤回交 API、输入被拦也认得出，所以做成开关单独试，缺省关（关着时和以前逐字一样）
  heartbeat: Object.freeze({
    turnBudgetMs: 300 * 1000,
    burst: false,
  }),
  // 群聊走 CLI：哪些群走（缺省只有内部群；外群先留在 API）、纯文字整轮上限、带工具整轮上限
  group: Object.freeze({
    zones: Object.freeze(['family_group']),
    turnBudgetMs: 120 * 1000,
    toolTurnBudgetMs: 180 * 1000,
  }),
  // 可用通信按栏只送变了的、群聊批的群规则送过同一版就换短提醒、这扇窗附过的图不再附；
  // 每 refreshEvery 轮整份重送一次。缺省关（关着时和以前逐字一样），线上配置打开。见 agy-turn-delta.js。
  turnDelta: Object.freeze({ enabled: false, refreshEvery: 30 }),
  // 带图的轮走 CLI：单张图解码后的字节上限、一轮最多几张。超了这一轮走 API（attachment-too-large / attachment-too-many）。
  // 真机（agy 1.5.10）4.3MB 的 PNG 也收；缺省取 4MB 留余量。图不计入 maxPromptBytes（那是文字的上限）。
  maxImageBytes: 4 * 1024 * 1024,
  maxImagesPerTurn: 8,
  // 多个小号自动换号：一个号额度用完换下一个。enabled 不是 true 时一切照旧。
  // 换号靠小帮手进程（socketPath），一次几秒到二十几秒；冷却恢复时间读不出来就按 accountCooldownMs
  // （从 5 小时改成 1 小时：5 小时没有依据，偏长；冷却现在按「号 × 模型组」记）；
  // 换号后新号的缓存是冷的，这一轮整轮预算剩不到 minBudgetMs 就不在新号上重发（这一轮走 API，下一轮起用新号）；
  // 换号要等回合和换窗结束，最多等 idleWaitMs。
  // 额度读数（usage）：小帮手在隔离目录里跑官方 agy 的 /usage，只查现役号。enabled 不是 true 时一切照旧（面板写「额度读数没开」）。
  //   freshMs：读数多久以内算新鲜（提前换号只认新鲜的）；earlySwitchBelow：当前模型所在组 5 小时和每周剩余里较小的那个低于它就提前换号；
  //   refreshMinutes：大于 0 时按这个间隔定时查（缺省 0 不定时，只在点「刷新额度」和撞到额度报错后查）；usageTimeoutMs：等小帮手回话的上限。
  accounts: Object.freeze({
    socketPath: requireDeploySection('paths').agyAccountSocket,
    timeoutMs: 45000,
    accountCooldownMs: 3600 * 1000,
    minBudgetMs: 150 * 1000,
    idleWaitMs: 120 * 1000,
    // 运行中加号：要挑号、列号、描述号池时顺手看一眼配置文件变了没有，两次之间至少隔这么久（变了才重读，只取号池名单那一段）
    rosterCheckMs: 10 * 1000,
    usage: Object.freeze({
      enabled: false,
      freshMs: 30 * 60 * 1000,
      earlySwitchBelow: 0.05,
      refreshMinutes: 0,
      usageTimeoutMs: 50 * 1000,
    }),
  }),
});
// 模型可用性探测：
//   带工具调用的轮（agy 侧 503 重试占大头，真机 167–360 秒）单独的时限和整轮预算；看到第一个工具调用时才从纯聊天的时限放宽到这个
//   选中的模型此刻不可用时，重试间隔从 base 起翻倍、最长 max

// ── 跨块共用的常量 ──

const STATE_FILE_NAME = '.agy-main-state.json';
const OUTPUT_STATION = 'agy';
const OUTPUT_STATION_LABEL = 'Antigravity（agy acp）';
const DRY_RUN_CODE = 'AGY_DRAFT_NEEDS_MODEL';
// 只是「窗旧了」的脏，可以等用户停下来再换；其余的脏（agy 里有一份没进历史的东西）下一轮必换。
// 'agy-compacted' 不再可拖——压缩过的窗里原文已经没了，只剩一段英文摘要，不能接着用。
const DEFERRABLE_DIRTY = new Set(['agy-version-changed']);
const INTERRUPTED_CODE = 'AGY_INTERRUPTED';
// agy 的稿子被采用的两种结局：一稿过、撤回重抽后过
const ADOPTED_OUTCOMES = new Set(['agy-accepted', 'agy-redraw-accepted']);

// ── W工具通道 ──
// 默认排除：引擎自己的写文件、跑命令两个代理工具，和 agy 自带搜索重复的引擎 web_search。
const DEFAULT_TOOL_EXCLUDE = Object.freeze(['run_command', 'write_file', 'web_search']);
const TOOL_DEFAULTS = Object.freeze({
  serverName: runtimeName('agentKey'),
  port: 0,
  callTimeoutMs: 120 * 1000,
  // 真机单条 prompt 约 19 万字节就被截；工具结果大概率也吃同一个口子（没验证），留余量取 4 万字（中文约 12 万字节）
  maxResultChars: 40000,
  maxCallsPerTurn: 64,
  maxConnections: 4,
  // 画图审图的图片（base64 字符数）超过这个就不随工具结果给 agy，只给文字说明
  maxImageBase64Chars: 4 * 1024 * 1024,
});

// ── 小工具 ────────────────────────────────────────────────────────────────

function sha256(text) {
  return require('node:crypto').createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function clampPositive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 「被我们自己中止」（引擎停机）的错误：不带 providerFailure，语义同心跳让位。 */
function interruptedError() {
  const error = new Error('agy 这一轮被中止（引擎停机）');
  error.code = INTERRUPTED_CODE;
  return error;
}

/** agyMain.turnDelta：{ enabled, refreshEvery }。enabled 只认 true；refreshEvery 取 1 到 500 的整数。 */
function normalizeTurnDeltaConfig(raw) {
  const d = DEFAULTS.turnDelta;
  const src = raw && typeof raw === 'object' ? raw : {};
  const every = Math.trunc(Number(src.refreshEvery));
  return { enabled: src.enabled === true, refreshEvery: every >= 1 && every <= 500 ? every : d.refreshEvery };
}

/** 规范化 config.agyMain。没配或 enabled 不是 true 返回 null（整个功能关闭，ask() 原路不变）。 */
function normalizeAgyMainConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return null;
  const transport = raw.transport && typeof raw.transport === 'object' ? { ...raw.transport } : { type: 'spawn' };
  if (transport.type !== 'unix') transport.type = 'spawn';
  const scope = Array.isArray(raw.scope) ? raw.scope.map(String).filter((s) => s === 'dm' || s === 'terminal') : DEFAULTS.scope.slice();
  const hardRatio = Number(raw.hardRatio);
  const accounts = normalizeAccountsConfig(raw.accounts);
  return {
    enabled: true,
    transport,
    modelId: typeof raw.modelId === 'string' && raw.modelId.trim() ? raw.modelId.trim() : DEFAULTS.modelId,
    scope,
    softLimit: clampPositive(raw.softLimit, DEFAULTS.softLimit),
    hardRatio: Number.isFinite(hardRatio) && hardRatio > 0 && hardRatio <= 1 ? hardRatio : DEFAULTS.hardRatio,
    rawTokenTarget: clampPositive(raw.rawTokenTarget, DEFAULTS.rawTokenTarget),
    ownerActiveWindowMs: clampPositive(raw.ownerActiveWindowMs, DEFAULTS.ownerActiveWindowMs),
    turnTimeoutMs: clampPositive(raw.turnTimeoutMs, DEFAULTS.turnTimeoutMs),
    handoffTimeoutMs: clampPositive(raw.handoffTimeoutMs, DEFAULTS.handoffTimeoutMs),
    startTimeoutMs: clampPositive(raw.startTimeoutMs, DEFAULTS.startTimeoutMs),
    requestTimeoutMs: clampPositive(raw.requestTimeoutMs, DEFAULTS.requestTimeoutMs),
    quotaCooldownMs: clampPositive(raw.quotaCooldownMs, DEFAULTS.quotaCooldownMs),
    maxConsecutiveFailures: Math.trunc(clampPositive(raw.maxConsecutiveFailures, DEFAULTS.maxConsecutiveFailures)),
    stopTimeoutMs: clampPositive(raw.stopTimeoutMs, DEFAULTS.stopTimeoutMs),
    contextSizeHint: clampPositive(raw.contextSizeHint, DEFAULTS.contextSizeHint),
    compactLines: normalizeCompactLines(raw.compactLines),
    compactLineDefault: clampPositive(raw.compactLineDefault, DEFAULTS.compactLineDefault),
    compactSoftMargin: clampPositive(raw.compactSoftMargin, DEFAULTS.compactSoftMargin),
    compactHardMargin: clampPositive(raw.compactHardMargin, DEFAULTS.compactHardMargin),
    compactSendReserve: clampPositive(raw.compactSendReserve, DEFAULTS.compactSendReserve),
    minUsableSoftLimit: clampPositive(raw.minUsableSoftLimit, DEFAULTS.minUsableSoftLimit),
    maxPromptBytes: Math.max(SEGMENT_OVERHEAD_BYTES * 4, Math.trunc(clampPositive(raw.maxPromptBytes, DEFAULTS.maxPromptBytes))),
    truncationMinRatio: Number(raw.truncationMinRatio) > 0 && Number(raw.truncationMinRatio) < 1
      ? Number(raw.truncationMinRatio) : DEFAULTS.truncationMinRatio,
    truncationCheckMinTokens: clampPositive(raw.truncationCheckMinTokens, DEFAULTS.truncationCheckMinTokens),
    stateFile: typeof raw.stateFile === 'string' && raw.stateFile ? raw.stateFile : null,
    tools: normalizeToolsConfig(raw.tools),
    turnBudgetMs: clampPositive(raw.turnBudgetMs, DEFAULTS.turnBudgetMs),
    reseedBackoffBaseMs: clampPositive(raw.reseedBackoffBaseMs, DEFAULTS.reseedBackoffBaseMs),
    reseedBackoffMaxMs: clampPositive(raw.reseedBackoffMaxMs, DEFAULTS.reseedBackoffMaxMs),
    reseedWaitMs: Math.min(10 * 60 * 1000, clampPositive(raw.reseedWaitMs, DEFAULTS.reseedWaitMs)),
    reseedBetweenTurns: raw.reseedBetweenTurns === true,
    idleStopMs: clampPositive(raw.idleStopMs, DEFAULTS.idleStopMs),
    unknownUsageWarnAfter: Math.trunc(clampPositive(raw.unknownUsageWarnAfter, DEFAULTS.unknownUsageWarnAfter)),
    models: normalizeModelList(raw.models),
    toolTurnTimeoutMs: clampPositive(raw.toolTurnTimeoutMs, DEFAULTS.toolTurnTimeoutMs),
    toolTurnBudgetMs: clampPositive(raw.toolTurnBudgetMs, DEFAULTS.toolTurnBudgetMs),
    modelRetryBaseMs: clampPositive(raw.modelRetryBaseMs, DEFAULTS.modelRetryBaseMs),
    modelRetryMaxMs: clampPositive(raw.modelRetryMaxMs, DEFAULTS.modelRetryMaxMs),
    thoughtsFile: typeof raw.thoughtsFile === 'string' && raw.thoughtsFile ? raw.thoughtsFile : null,
    roundsFile: typeof raw.roundsFile === 'string' && raw.roundsFile ? raw.roundsFile : null,
    rewind: normalizeRewindConfig(raw.rewind),
    heartbeat: normalizeHeartbeatLaneConfig(raw.heartbeat),
    group: normalizeGroupLaneConfig(raw.group),
    turnDelta: normalizeTurnDeltaConfig(raw.turnDelta),
    maxImageBytes: Math.trunc(clampPositive(raw.maxImageBytes, DEFAULTS.maxImageBytes)),
    maxImagesPerTurn: Math.trunc(clampPositive(raw.maxImagesPerTurn, DEFAULTS.maxImagesPerTurn)),
    windowInputFile: typeof raw.windowInputFile === 'string' && raw.windowInputFile ? raw.windowInputFile : null,
    // 重启后读回的开窗材料（v2 完整）能直接开窗；只有显式写 false 才关，关掉后和以前一样等私聊
    windowInputReseedFromDisk: raw.windowInputReseedFromDisk !== false,
    // 思考链推送默认开关与旁路文件路径（可选覆盖；实际开关持久化在 .agy-thought-delivery.json）
    ...(raw.thoughtDelivery && typeof raw.thoughtDelivery === 'object' ? { thoughtDelivery: { ...raw.thoughtDelivery } } : {}),
    // 号池没开（或池是空的）时这个字段不存在，执行器各处按「没有」走原路
    ...(accounts.enabled ? { accounts } : {}),
  };
}

/**
 * agyMain.accounts.pool 那一段：[{ id, label }]。id 只认 ^[a-z0-9_-]{1,32}$，_main（大号）不许进池，重复的只留第一个；
 * label 由配置给（形如「acct1 · r***@配置的主机」），缺省用 id。启动时和运行中加号（agy-account-roster.js）共用这一套规则。
 */
function normalizePoolList(rawPool) {
  const seen = new Set();
  const pool = [];
  for (const entry of Array.isArray(rawPool) ? rawPool : []) {
    const id = entry && typeof entry === 'object' ? entry.id : entry;
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(id) || id === '_main' || seen.has(id)) continue;
    seen.add(id);
    const label = entry && typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 80) : id;
    pool.push({ id, label });
  }
  return pool;
}

/**
 * agyMain.accounts：{ enabled, socketPath, timeoutMs, pool: [{ id, label }], accountCooldownMs, minBudgetMs, idleWaitMs, usage, configFile, rosterCheckMs }。
 * enabled 不是 true、或池里一个合格的号都没有，就是关着。池的规则见 normalizePoolList；
 * 起面板和描述里只显示 id（不出现邮箱），label 只留在配置里给人看。
 * configFile：运行中加号时去看的配置文件，缺省 null = 引擎自己读的那份（和引擎入口同目录的 config.json）；rosterCheckMs 见 DEFAULTS。
 */
function normalizeAccountsConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return { enabled: false };
  const d = DEFAULTS.accounts;
  const pool = normalizePoolList(raw.pool);
  if (!pool.length) return { enabled: false };
  return {
    enabled: true,
    socketPath: typeof raw.socketPath === 'string' && raw.socketPath.trim() ? raw.socketPath.trim() : d.socketPath,
    timeoutMs: clampPositive(raw.timeoutMs, d.timeoutMs),
    pool,
    accountCooldownMs: clampPositive(raw.accountCooldownMs, d.accountCooldownMs),
    minBudgetMs: clampPositive(raw.minBudgetMs, d.minBudgetMs),
    idleWaitMs: clampPositive(raw.idleWaitMs, d.idleWaitMs),
    usage: normalizeUsageConfig(raw.usage),
    configFile: typeof raw.configFile === 'string' && raw.configFile.trim() ? raw.configFile.trim() : null,
    rosterCheckMs: clampPositive(raw.rosterCheckMs, d.rosterCheckMs),
  };
}

/**
 * agyMain.accounts.usage：{ enabled, freshMs, earlySwitchBelow, refreshMinutes, usageTimeoutMs }。enabled 不是 true 就是关着。
 * earlySwitchBelow 只认 0 到 1 之间（0 = 不提前换号）；refreshMinutes 只认 0 或正数（0 = 不定时）。
 */
function normalizeUsageConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULTS.accounts.usage;
  const below = Number(r.earlySwitchBelow);
  const minutes = Number(r.refreshMinutes);
  return {
    enabled: r.enabled === true,
    freshMs: clampPositive(r.freshMs, d.freshMs),
    earlySwitchBelow: r.earlySwitchBelow !== undefined && r.earlySwitchBelow !== null && Number.isFinite(below) && below >= 0 && below < 1 ? below : d.earlySwitchBelow,
    refreshMinutes: Number.isFinite(minutes) && minutes >= 0 ? minutes : d.refreshMinutes,
    usageTimeoutMs: clampPositive(r.usageTimeoutMs, d.usageTimeoutMs),
  };
}

/** agyMain.group：群聊走 CLI 的参数（开不开由状态文件里的 groupOwner 管）。zones 只认内部群、外群两种。 */
function normalizeGroupLaneConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULTS.group;
  const zones = Array.isArray(r.zones) ? [...new Set(r.zones.map(String).filter((z) => GROUP_ZONES.includes(z)))] : d.zones.slice();
  return {
    zones,
    turnBudgetMs: clampPositive(r.turnBudgetMs, d.turnBudgetMs),
    toolTurnBudgetMs: clampPositive(r.toolTurnBudgetMs, d.toolTurnBudgetMs),
  };
}

/**
 * agyMain.heartbeat：心跳走 CLI 的参数（开不开由状态文件里的 heartbeatOwner 管，这里是上限和连发开关）。
 * burst 只认布尔 true（上线后要能一眼看出开没开，字符串、数字一律当关着）。
 */
function normalizeHeartbeatLaneConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return { turnBudgetMs: clampPositive(r.turnBudgetMs, DEFAULTS.heartbeat.turnBudgetMs), burst: r.burst === true };
}

/** agyMain.rewind：被拒稿撤回重抽。enabled 不是 true 就是关着（行为与没有这个功能时完全一样）。 */
function normalizeRewindConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULTS.rewind;
  const maxRedraws = Number(r.maxRedraws);
  return {
    enabled: r.enabled === true,
    socketPath: typeof r.socketPath === 'string' && r.socketPath.trim() ? r.socketPath.trim() : d.socketPath,
    timeoutMs: clampPositive(r.timeoutMs, d.timeoutMs),
    // 0 也合法：只撤回、不重抽（被拒一次就撤回后交给 API，窗保持干净）
    maxRedraws: Number.isFinite(maxRedraws) && maxRedraws >= 0 ? Math.trunc(maxRedraws) : d.maxRedraws,
    minBudgetMs: clampPositive(r.minBudgetMs, d.minBudgetMs),
  };
}

/** agyMain.compactLines：[{ match: 模型名里含的字样, line: 压缩线 token 数 }]；没配或一条都不合格就用实测的缺省表。 */
function normalizeCompactLines(raw) {
  if (!Array.isArray(raw)) return DEFAULTS.compactLines.map((rule) => ({ ...rule }));
  const out = raw.filter((rule) => rule && typeof rule.match === 'string' && rule.match && Number(rule.line) > 0)
    .map((rule) => ({ match: rule.match, line: Math.trunc(Number(rule.line)) }));
  return out.length ? out : DEFAULTS.compactLines.map((rule) => ({ ...rule }));
}

/** agyMain.models：只留形状合格的模型名、去重；一个都不剩（或没配）就用缺省清单。 */
function normalizeModelList(raw) {
  if (!Array.isArray(raw)) return DEFAULTS.models.slice();
  const list = [...new Set(raw.filter((m) => typeof m === 'string' && handoff.MODEL_ID_RE.test(m)))];
  return list.length ? list : DEFAULTS.models.slice();
}

function normalizeToolsConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return { enabled: false };
  const port = Number(raw.port);
  const serverName = typeof raw.serverName === 'string' && /^[A-Za-z0-9]{1,32}$/.test(raw.serverName) ? raw.serverName : TOOL_DEFAULTS.serverName;
  return {
    enabled: true,
    serverName,
    exclude: Array.isArray(raw.exclude) ? [...new Set(raw.exclude.map(String).filter(Boolean))] : DEFAULT_TOOL_EXCLUDE.slice(),
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : TOOL_DEFAULTS.port,
    shimPath: typeof raw.shimPath === 'string' && raw.shimPath ? raw.shimPath : codeFile('agy-tools-mcp-shim.cjs'),
    nodePath: typeof raw.nodePath === 'string' && raw.nodePath ? raw.nodePath : process.execPath,
    callTimeoutMs: clampPositive(raw.callTimeoutMs, TOOL_DEFAULTS.callTimeoutMs),
    maxResultChars: Math.max(200, Math.trunc(clampPositive(raw.maxResultChars, TOOL_DEFAULTS.maxResultChars))),
    maxCallsPerTurn: Math.trunc(clampPositive(raw.maxCallsPerTurn, TOOL_DEFAULTS.maxCallsPerTurn)),
    maxConnections: Math.trunc(clampPositive(raw.maxConnections, TOOL_DEFAULTS.maxConnections)),
    maxImageBase64Chars: Math.trunc(clampPositive(raw.maxImageBase64Chars, TOOL_DEFAULTS.maxImageBase64Chars)),
  };
}

module.exports = {
  DEFAULTS,
  TOOL_DEFAULTS,
  DEFAULT_TOOL_EXCLUDE,
  STATE_FILE_NAME,
  OUTPUT_STATION,
  OUTPUT_STATION_LABEL,
  DRY_RUN_CODE,
  DEFERRABLE_DIRTY,
  INTERRUPTED_CODE,
  ADOPTED_OUTCOMES,
  sha256,
  clampPositive,
  interruptedError,
  normalizeAgyMainConfig,
  normalizeGroupLaneConfig,
  normalizeHeartbeatLaneConfig,
  normalizeRewindConfig,
  normalizeAccountsConfig,
  normalizePoolList,
  normalizeUsageConfig,
  normalizeCompactLines,
  normalizeModelList,
  normalizeToolsConfig,
};
