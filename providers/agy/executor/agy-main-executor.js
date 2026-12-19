// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-main-executor.js —— 主回复后端开关：用户的私聊轮交给 agy 常驻会话出第一稿
 *
 * 引擎按轮次决定是否把第一稿交给常驻会话。
 * 引擎仍是唯一的历史主人。这个模块只在 openrouter-client.js 的 ask 里「调模型」那一步插一脚：
 *   - firstDraft(input)：这一轮该不该交给 agy；该的话起客户端、续/换窗、拼本轮、送 agy、预检第一稿。
 *     返回一个和 _runToolLoop 返回值同形状的候选对象；返回 null 表示「这一轮走原来的 API」。
 *   - afterCommit(candidate)：ask() 写完历史之后推游标、落盘。
 *
 * 「只出第一稿」的保证：
 *   agy 的稿子在交回 ask() 之前，先用 ask() 后半段同一套 _stabilizeCandidate / _repairResponseContract
 *   在一个「试跑替身」上空跑一遍：替身把 _runToolLoop 换成一个立刻抛 AGY_DRAFT_NEEDS_MODEL 的桩，
 *   日志、通知也换成空的。凡是后半段要「再问一次模型」的情形（Safety 模板重抽、缺 ♡ 续写、契约纠错重考），
 *   在替身上都会走到这个桩，于是这里就知道这一稿过不了，返回 null，ask() 原样调用 _runToolLoop，
 *   用早已拼好的那份 messages 从头走 API 全流程——messages 里从来没有 agy 的字，agy 的稿子整份扔掉。
 *   试跑通过的稿子，ask() 后半段再真跑一遍时同样不会问模型（同一套确定性判定），只做剥残渣、分段、写历史。
 *
 * 失败姿态：这里的任何状况（起不来、退出、超时、状态文件坏、交接失败）都不许让 ask() 崩，
 * 一律记 lastFallback、把会话标脏、返回 null 让这一轮走 API。唯一往外抛的是「被我们自己中止」
 * （引擎停机时把在途的一轮打断），抛的错误不带 providerFailure，语义同心跳让位：不写历史，交给桥的重试。
 * 所有等待都有上限：起进程、建会话、送一轮都有各自的超时，停机有总时限。
 *
 * 日志不写 prompt 正文，只记长度；注释和日志里提到那位人类一律写用户。
 *
 * 两处补丁（带图、开窗材料落盘）的说明原样搬到了 agy-tool-turn.js、agy-turn-images.js、
 * agy-window-input.js 的开头。
 *
 * 按职责拆成多个文件（行为不变）。这里只留执行器本身：构造与组件接线、对外接口、测试和试车脚本会替换的钩子
 * （_precheck、_sendSegment、rewindFn、permissionHook），以及薄委托。各块的输入、输出、状态归谁写在各文件开头：
 *   配置 agy-main-config · 车道与资格 agy-lanes · ACP 连接与 agy 进程 agy-acp-connection · 送 prompt agy-segment-sender
 *   模型 agy-model-gate · 换窗线 agy-window-limits · 换窗 agy-reseed · 开窗材料 agy-window-input
 *   文字 agy-prompt-split / agy-rule-text / agy-prompt-blocks · 工具 agy-tool-catalog / agy-tool-turn / agy-redo-after-tools
 *   一轮出稿 agy-turn-run / agy-turn-compose / agy-turn-attempt / agy-turn-result / agy-precheck / agy-turn-images
 *   结局与记录 agy-turn-settle / agy-round-records · 管理面 agy-admin · 多号换号 agy-account-switch / agy-account-pool
 */

const path = require('node:path');
const { AgyToolBridge } = require('../tools/agy-tool-bridge.js');
const { heartbeatRuntime } = require('../../../core/turn/heartbeat-context.js');
const handoff = require('../handoff/agy-handoff.js');
const { requestRewind } = require('./agy-rewind-client.js');
const {
  DEFAULTS, TOOL_DEFAULTS, DEFAULT_TOOL_EXCLUDE, STATE_FILE_NAME, DRY_RUN_CODE, INTERRUPTED_CODE, interruptedError,
  normalizeAgyMainConfig, normalizeRewindConfig, normalizeHeartbeatLaneConfig, normalizeGroupLaneConfig, normalizeToolsConfig,
} = require('./agy-main-config.js');
const { createLaneRuntime, turnEligibility, executorGate } = require('./agy-lanes.js');
const { AgyAcpConnection, defaultAgyClientFactory, withTimeout } = require('../acp/agy-acp-connection.js');
const { AgySegmentSender } = require('./agy-segment-sender.js');
const { AgyModelGate, selectedModelId, modelSource, isModelUnavailableError } = require('./agy-model-gate.js');
const { createAgyNotificationTracker } = require('./agy-notification-tracker.js');
const { windowLimits } = require('../window/agy-window-limits.js');
const { AgyReseeder, windowFingerprint, ownerActiveRecently } = require('../window/agy-reseed.js');
const { WINDOW_INPUT_FILE_NAME, loadWindowInputFromDisk, rememberWindowInput, persistWindowInputFor } = require('../window/agy-window-input.js');
const { splitForPrompts, handoffSegmentText, prefaceSegmentText } = require('../handoff/agy-prompt-split.js');
const {
  ENGINE_TOOL_NAMES, AGY_CAPABILITY_RULE, AGY_MEMORY_GUIDE, agyToolCapabilityRule, stripToolSentences, stripSentencesMentioning, findToolMentions,
} = require('../tools/agy-rule-text.js');
const { systemPromptAppendPlain, systemPromptAppendWithTools, dynamicBlocks, heartbeatReminder, groupReminder } = require('./agy-prompt-blocks.js');
const {
  isExcludedName, registerHeartbeatCatalog, noteCatalog, turnAllowedTools, toolValueNote, heartbeatToolNameNote, groupToolNameNote,
  catalogUnavailableNames, toolPermission, handleToolRequest,
} = require('../tools/agy-tool-catalog.js');
const { READ_ONLY_TOOL_NAMES, createToolTurn, settleToolTurn, handleToolCall, runOneTool, toolRunSummary } = require('../tools/agy-tool-turn.js');
const { HONEST_INCOMPLETE_NOTICE, REDO_AFTER_TOOLS_NOTE } = require('../tools/agy-redo-after-tools.js');
const { engineImagesToAcp, hasNonImageAttachment, countImageParts, IMAGE_TOKEN_ESTIMATE } = require('./agy-turn-images.js');
const { usageForLog, stripProviderRetryLines } = require('./agy-turn-result.js');
const { precheckDraft } = require('./agy-precheck.js');
const { AgyTurnRun } = require('./agy-turn-run.js');
const settle = require('./agy-turn-settle.js');
const { openLiveScreen, firstDraftWithRecord, writeRoundRecordFor, THOUGHTS_FILE_NAME, ROUNDS_FILE_NAME } = require('./agy-round-records.js');
const admin = require('./agy-admin.js');
const { createAccountSwitcher } = require('../accounts/agy-account-switch.js');

class AgyMainExecutor {
  constructor({
    host,
    config,
    clientFactory = null,
    rewindFn = null,
    openSwitchJournal = null,
    historyFile = null,
    renderRound,
    dmTurnReminder = '',
    permissionHook = null,
    mcpServersHook = null,
    now = () => Date.now(),
    log = null,
    notify = null,
  }) {
    this.host = host;
    this.config = config;
    // 阶段 3 第一段：被拒稿撤回。rewindFn 可注入（测试用），没给就连小帮手的 socket
    this.rewindConfig = config.rewind && typeof config.rewind === 'object' ? config.rewind : normalizeRewindConfig(null);
    this.rewindFn = typeof rewindFn === 'function' ? rewindFn : requestRewind;
    // 每轮的随机编号（6 位）；测试里可以换成定值
    this.randomTag = () => Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    this.lastRedraw = null; // 最近一次「撤回重抽」的结局（只放内存）：{ at, attempts, outcome }
    this.renderRound = renderRound;
    this.dmTurnReminder = String(dmTurnReminder || '');
    // v1：权限请求一律拒绝；mcpServers 一律空。留钩子，签名照 SPEC。
    // Wtools.enabled 时默认权限钩子换成「这一轮能用的 mcp_<服务器名>_ 工具才 allow」，mcpServers 由 _mcpServers 给。
    this.toolsConfig = config.tools && config.tools.enabled ? config.tools : { enabled: false };
    this.permissionHook = typeof permissionHook === 'function' ? permissionHook
      : this.toolsConfig.enabled ? (toolCall, turnContext) => this._toolPermission(toolCall, turnContext) : () => 'deny';
    this.mcpServersHook = typeof mcpServersHook === 'function' ? mcpServersHook : () => [];
    this.toolBridge = null;
    this.toolTurn = null;
    this.toolCatalog = new Map(); // 名字 → definition.function（tools/list 用，只增不减，排除名单里的不进）
    // agy 只在连上时读一次清单，之后参数里逐轮变化的可选值（记心跳经历的 sourceIds）就旧了。
    // 这里记下「上次登记给 agy 的可选值」，某一轮不一样了就在当轮消息里告诉他以本轮为准（_toolValueNote）。
    this.toolListedEnums = new Map(); // 名字 → JSON(路径 → enum)
    this.stableToolRules = null;
    if (this.toolsConfig.enabled) {
      this.toolBridge = new AgyToolBridge({
        handler: (request) => this._onToolRequest(request),
        port: this.toolsConfig.port,
        maxConnections: this.toolsConfig.maxConnections,
        callTimeoutMs: this.toolsConfig.callTimeoutMs,
        serverName: this.toolsConfig.serverName,
        log: (line) => this.log(String(line)),
      });
      this._noteCatalog([...(Array.isArray(host?.tools) ? host.tools : []), ...(Array.isArray(host?.agentTools) ? host.agentTools : [])]);
      // 心跳走 CLI：心跳那几个工具开窗前就按固定的名字和参数登记好，私聊轮和心跳轮看到的清单一样（指纹不翻）
      registerHeartbeatCatalog(this.toolCatalog, (name) => this._isExcluded(name));
    }
    this.heartbeatLaneConfig = config.heartbeat && typeof config.heartbeat === 'object' ? config.heartbeat : normalizeHeartbeatLaneConfig(null);
    this.groupLaneConfig = config.group && typeof config.group === 'object' ? config.group : normalizeGroupLaneConfig(null);
    // 三路开关的运行态（只放内存）：每条车道自己的连续失败数、暂停原因、最近一次结局；被丢稿（撤回干净后交 API）的计数
    this.lanes = createLaneRuntime();
    this.discardedDrafts = 0;
    this.now = now;
    this.log = (message) => {
      try { (log || host?.log || console.log)(`[agy-main] ${message}`); } catch (_) { /* 日志失败不影响 */ }
    };
    this.notify = (text) => {
      try { return Promise.resolve((notify || host?.notify || (async () => {}))(text)).catch(() => false); } catch (_) { return Promise.resolve(false); }
    };
    this.stateFile = config.stateFile
      || path.join(path.dirname(historyFile || path.join(process.cwd(), 'x')), STATE_FILE_NAME);
    this.state = handoff.loadState(this.stateFile);
    if (this.state.loadStatus !== 'ok' && this.state.loadStatus !== 'missing') {
      this.log(`状态文件读不了（${this.state.loadStatus}${this.state.loadError ? `：${this.state.loadError}` : ''}），按 owner=api 起步`);
    }
    // 交接文件只保存跨进程续接所需的字段。连接、上下文大小和连续失败次数随进程重建。
    // ACP 连接与 agy 进程生命周期（客户端、续接上的会话、闲置停、版本、额度冷却）归 AgyAcpConnection
    this.connection = AgyAcpConnection.forExecutor(this, clientFactory);
    this.lastContextSize = null;
    this.consecutiveFailures = 0;
    this.noticeTracker = createAgyNotificationTracker(text => this.notify(text));
    this.pending = null;
    this.stopped = false;
    this.lifecycle = new AbortController();
    this.turnCounter = 0;
    // （只放内存）：后台换窗（同一时刻至多一个、失败退避、探测会话）归 AgyReseeder
    this.reseeder = new AgyReseeder(this);
    this.windowInput = null;        // 最近一轮私聊（或终端）里开窗要用的那几样：setOwner('agy') 时不等下一句就能开窗
    this.lastSkip = null;           // 最近一次「这一轮没交给 agy、也不算 agy 失败」的原因
    this.turnInFlight = false;
    // 送 prompt 与截断自检（连续拿不到用量的计数在里面）归 AgySegmentSender
    this.segmentSender = AgySegmentSender.forExecutor(this);
    // 阶段 2：两个旁路文件、闲置放掉的时间、最近一轮的记录（只放内存）
    const sidecarDir = path.dirname(this.stateFile);
    this.switchJournal = openSwitchJournal?.(sidecarDir, this.log);
    this.thoughtsFile = config.thoughtsFile || path.join(sidecarDir, THOUGHTS_FILE_NAME);
    this.roundsFile = config.roundsFile || path.join(sidecarDir, ROUNDS_FILE_NAME);
    this.bootId = require('node:crypto').randomBytes(4).toString('hex');
    this.lastRound = null;
    // 最近一次上报的可用模型和所选模型不可用状态只在内存保留，由 AgyModelGate 和 AgyReseeder 分别管理判定与探测会话。
    this.modelGate = AgyModelGate.forExecutor(this);
    this.accounts = createAccountSwitcher(this); // 多号自动换号（agyMain.accounts.enabled 才有，否则 null、一切照旧）
    // 开窗材料落盘：私聊记下的那份写到 .agy-window-input.json；重启后内存里没有、盘上有、和这扇窗的指纹对得上就读回来
    this.windowInputFile = config.windowInputFile || path.join(sidecarDir, WINDOW_INPUT_FILE_NAME);
    this.windowInputSource = null;   // 'live'（这个进程里私聊记下的）| 'disk'（重启后读回的）
    this.windowInputDiskSha = null;  // 上次写盘那份内容的散列：内容没变不重写
    const occupied = [historyFile, this.stateFile, this.thoughtsFile, this.roundsFile, this.windowInputFile];
    this.liveScreen = openLiveScreen(sidecarDir, this.log, occupied);
    loadWindowInputFromDisk(this);
  }

  // ── 状态文件、通知 ──

  _save(patch = {}) {
    const { loadStatus, loadError, ...rest } = this.state;
    void loadStatus; void loadError;
    this.state = { ...rest, ...patch };
    const result = handoff.saveState(this.stateFile, this.state);
    if (!result.ok) this.log(`状态落盘失败（不影响这一轮）：${result.error}`);
    return result.ok;
  }

  _markDirtyOnly(reason) {
    this._save({ dirty: true, dirtyReason: reason });
  }

  _notifyOnce(key, text) {
    this.noticeTracker.once(key, text);
  }

  _interruptedError() {
    return interruptedError();
  }

  /** 这个发送者是不是用户本人（宿主的 ownerIds）。 */
  _isOwner(senderId) {
    return Boolean(this.host?.ownerIds?.has?.(String(senderId)));
  }

  // ── 管理操作与观察面（agy-admin.js）──

  describe() {
    return admin.describeExecutor(this);
  }

  setLane(lane, owner, reason) {
    return admin.setLane(this, lane, owner, reason);
  }

  setModel(modelId) {
    return admin.setModel(this, modelId);
  }

  setOwner(owner, reason) {
    return admin.setOwner(this, owner, reason);
  }

  /** 停机：打断在途的一轮和换窗、停客户端、关工具通道。有总时限，绝不抛。 */
  async stop(reason = 'stop') {
    this._flushUncommittedRecord();
    this.stopped = true;
    try { this.lifecycle.abort(Object.assign(new Error(`agy 执行器停止：${reason}`), { code: INTERRUPTED_CODE })); } catch (_) { /* ignore */ }
    if (this.toolTurn) this.toolTurn.closed = true; // 之后再来的工具调用一律拒
    this._clearIdleTimer();
    if (this.accounts) this.accounts.stop(); // 额度读数的定时器（开了定时才有）
    const screen = withTimeout(this.liveScreen.drain(), Math.min(500, this.config.stopTimeoutMs), '观察口收尾').catch(() => {});
    await Promise.all([this.reseeder.cancel(reason), this._disposeClient(reason), this._closeToolBridge(reason), screen]);
  }

  // ── 选中的模型（agy-model-gate.js）──

  _modelId() { return selectedModelId(this.state, this.config); }
  _modelSource() { return modelSource(this.state, this.config); }
  _noteAvailable(list) { return this.modelGate.noteAvailable(list); }
  _modelAvailability(modelId) { return this.modelGate.availability(modelId); }
  _isModelUnavailableError(error) { return isModelUnavailableError(error); }
  _markModelUnavailable(modelId, error, options) { return this.modelGate.markUnavailable(modelId, error, options); }
  _markModelAvailable(modelId) { return this.modelGate.markAvailable(modelId); }
  _modelBlocked() { return this.modelGate.blocked(this._modelId()); }
  _modelBlockedDetail() { return this.modelGate.blockedDetail(); }

  // ── 换窗线（agy-window-limits.js）──

  _windowLimits(modelId = this._modelId()) {
    return windowLimits(this.config, this.lastContextSize, modelId);
  }

  /** 这个模型的窗太小，装不下一次交接之后的正常聊天（现在是 3.8 Flash）：不走 agy。 */
  _modelWindowTooSmall(modelId = this._modelId()) {
    return this._windowLimits(modelId).soft < this.config.minUsableSoftLimit;
  }

  // ── ACP 连接与 agy 进程（agy-acp-connection.js）──

  _ensureClient() { return this.connection.ensureClient(); }
  _disposeClient(reason) { return this.connection.dispose(reason); }
  _clearIdleTimer() { this.connection.clearIdleTimer(); }
  _armIdleTimer() { this.connection.armIdleTimer(); }

  // ── 归谁出字（agy-lanes.js、agy-turn-images.js）──

  eligibility(input) {
    return turnEligibility(input, executorGate(this));
  }

  /** 这一轮的图 → ACP 图块（上限按 agyMain.maxImageBytes / maxImagesPerTurn）。 */
  _turnImages(parts) {
    return engineImagesToAcp(parts, { maxImageBytes: this.config.maxImageBytes, maxImagesPerTurn: this.config.maxImagesPerTurn });
  }

  /** 附件这一关：图以外的附件 → 'attachment'；图转不了、太大、太多 → 各自的原因；都没事 → null。 */
  _attachmentVerdict(context, parts) {
    if (hasNonImageAttachment(context?.semanticMessages, countImageParts(parts))) return 'attachment';
    const images = this._turnImages(parts);
    return images.ok ? null : images.reason;
  }

  // ── 追加给 agy 的提示与当轮文字块（agy-prompt-blocks.js）──

  _systemPromptAppend(input) {
    if (!this.toolsConfig.enabled) return systemPromptAppendPlain(input);
    // 心跳轮的工具不进清单（心跳那几个开窗前已按固定名字登记；拿心跳的工具去登记会把同名的私聊版盖掉）
    if (!heartbeatRuntime(input?.context)) this._noteCatalog(input.activeTools || []);
    const unavailable = this._catalogUnavailableNames();
    return systemPromptAppendWithTools(input, {
      unavailable,
      stableToolRules: this._stableBridgeToolRules(input),
      serverName: this.toolsConfig.serverName,
      hasEngineReadFile: this.toolCatalog.has('read_file'),
      exampleTool: this.toolCatalog.has('write_diary') ? 'write_diary' : null,
    });
  }

  /**
   * 追加给 agy 的「工具规则」用私聊那一版（终端轮没有 owner 代理工具那句），免得私聊和终端交替时人设追加来回变、
   * 每次都换窗。重启后第一轮若是终端，就先用终端那版，下一轮私聊会换一次窗。
   */
  _stableBridgeToolRules(input) {
    const current = String(input.bridgeToolRules || '');
    if (input.context?.trustZone === 'dm' && current) this.stableToolRules = current;
    return this.stableToolRules !== null ? this.stableToolRules : current;
  }

  _dynamicBlocks(input) {
    const allowed = this.toolsConfig?.enabled ? this._turnAllowedTools(input) : null;
    return dynamicBlocks(input, { now: () => this.now(), allowed });
  }

  _heartbeatReminder(input) {
    const note = this.toolsConfig.enabled ? heartbeatToolNameNote(this._turnAllowedTools(input), this.toolsConfig.serverName) : '';
    return heartbeatReminder(input, note);
  }

  _groupReminder(input) {
    const note = this.toolsConfig.enabled
      ? groupToolNameNote(input, this._turnAllowedTools(input), { serverName: this.toolsConfig.serverName, isExcluded: (name) => this._isExcluded(name) })
      : '';
    return groupReminder(input, note);
  }

  // ── 工具清单与工具通道（agy-tool-catalog.js、agy-tool-turn.js）──

  _isExcluded(name) { return isExcludedName(this.toolsConfig, name); }
  _noteCatalog(tools) { noteCatalog(this.toolCatalog, tools, (name) => this._isExcluded(name)); }
  _catalogUnavailableNames() { return catalogUnavailableNames(this.toolCatalog, this.toolsConfig.exclude); }
  _turnAllowedTools(input) { return turnAllowedTools(input, (name) => this._isExcluded(name)); }
  _toolPermission(toolCall, turnContext) { return toolPermission(toolCall, turnContext, this.toolsConfig.serverName); }
  _toolRunSummary(turn) { return toolRunSummary(turn); }

  _toolValueNote(input) {
    if (!this.toolsConfig.enabled) return '';
    return toolValueNote(this._turnAllowedTools(input), this.toolListedEnums);
  }

  _onToolRequest(request) {
    return handleToolRequest(request, {
      catalog: this.toolCatalog,
      listedEnums: this.toolListedEnums,
      isExcluded: (name) => this._isExcluded(name),
      callTool: (name, args) => this._handleToolCall(name, args),
    });
  }

  async _mcpServers(input, { rotate = false, grace = false } = {}) {
    if (!this.toolBridge) return this.mcpServersHook(input) || [];
    if (this.stopped) throw this._interruptedError();
    if (rotate) this.toolBridge.rotateToken({ grace }); // 换窗时 grace=true 保留旧令牌至交接提交
    await this.toolBridge.start();
    const t = this.toolsConfig;
    return [{ name: t.serverName, command: t.nodePath, args: [t.shimPath], env: this.toolBridge.envFor() }];
  }

  async _closeToolBridge(reason) {
    if (!this.toolBridge) return;
    try {
      await withTimeout(this.toolBridge.close(), this.config.stopTimeoutMs, '关工具通道');
    } catch (error) {
      this.log(`关工具通道没在时限内完成（${reason}）：${diagnosticError(error)}`);
    }
  }

  _openToolTurn(input, turnNo) {
    const turn = createToolTurn(input, turnNo, this._turnAllowedTools(input));
    // 清单只用私聊（含终端）的工具登记；心跳、群聊轮的工具不进清单（免得清单、指纹被这两条车道改动）
    if (turn.lane === 'dm') this._noteCatalog(input.activeTools || []);
    this.toolTurn = turn;
    this.lastToolLane = turn.lane;
    return turn;
  }

  /** 关门（排队还没开始的调用一律拒），再等已经在执行的落地，最多 waitMs（见 agy-tool-turn.js settleToolTurn）。 */
  _closeToolTurn(turn, waitMs = this.toolsConfig.callTimeoutMs) {
    turn.closed = true;
    if (this.toolTurn === turn) this.toolTurn = null;
    return settleToolTurn(turn, waitMs, (message) => this.log(message));
  }

  _handleToolCall(name, args) {
    return handleToolCall(this.toolTurn, name, args, {
      stopped: this.stopped,
      lastLane: this.lastToolLane,
      isExcluded: (toolName) => this._isExcluded(toolName),
      maxCallsPerTurn: this.toolsConfig.maxCallsPerTurn,
      runOne: (turn, toolName, toolArgs) => runOneTool(turn, toolName, toolArgs,
        { host: this.host, log: (message) => this.log(message), toolsConfig: this.toolsConfig }),
    });
  }

  // ── 开窗材料（agy-window-input.js）──

  _rememberWindowInput(input) { rememberWindowInput(this, input); }
  _persistWindowInput(input) { return persistWindowInputFor(this, input); }

  // ── 换窗（agy-reseed.js）──

  _windowFingerprint(append) {
    return windowFingerprint(append, { toolsEnabled: this.toolsConfig.enabled, catalog: this.toolCatalog, isExcluded: (name) => this._isExcluded(name) });
  }

  _ownerActiveRecently(rounds) { return ownerActiveRecently(rounds, this.now(), this.config.ownerActiveWindowMs); }
  _startReseed(why, input) { return this.reseeder.start(why, input); }
  waitForReseed(timeoutMs) { return this.reseeder.wait(timeoutMs); }

  // ── 出稿（_sendSegment、_precheck 是钩子：交接、前置资料、本轮、预检都经它们，替换实例上的就生效）──

  _sendSegment(client, sessionId, text, options) { return this.segmentSender.send(client, sessionId, text, options); }
  _precheck(candidate, input) { return precheckDraft(this.host, candidate, input); }
  firstDraft(input) { return firstDraftWithRecord(this, input); }
  _firstDraftInner(input, rec) { return new AgyTurnRun(this, input, rec).run(); }

  // ── 结局与每轮记录（agy-turn-settle.js、agy-round-records.js）──

  _fallback(reason, error, options) { return settle.fallback(this, reason, error, options); }
  afterCommit(candidate) { return settle.afterCommit(this, candidate); }
  discardAcceptedDraft(token, reason) { return settle.discardAcceptedDraft(this, token, reason); }

  _writeRoundRecord(rec) { writeRoundRecordFor(this, rec); }

  /** 一稿过、但 ask() 后半段没走到 afterCommit 的那一轮：下一轮开头（或停机时）补写，committed:false。 */
  _flushUncommittedRecord() {
    const rec = this.pending && this.pending.record;
    if (!rec || rec.written) return;
    rec.committed = false;
    rec.reason = rec.reason || 'not-committed';
    this._writeRoundRecord(rec);
  }
}

// 老字段名照旧能读写：这些运行态现在归各自的组件（见各文件开头），测试、试车脚本按老名字读写的照样落到组件上。
const FORWARDED_FIELDS = Object.freeze({
  connection: ['clientFactory', 'client', 'clientPromise', 'attachedSessionId', 'clientGeneration', 'idleTimer', 'idleStoppedAt', 'quotaCooldownUntil', 'busyUntil'],
  segmentSender: ['unknownUsageStreak'],
  modelGate: ['availableModels', 'availableModelsAt', 'modelUnavail'],
  reseeder: { reseedTask: 'task', reseedFailures: 'failures', reseedRetryAt: 'retryAt', reseedLastFailure: 'lastFailure',
    reseedLastDone: 'lastDone', probeSessionId: 'probeSessionId' },
});
for (const [part, fields] of Object.entries(FORWARDED_FIELDS)) {
  const pairs = Array.isArray(fields) ? fields.map((name) => [name, name]) : Object.entries(fields);
  for (const [name, inner] of pairs) {
    Object.defineProperty(AgyMainExecutor.prototype, name, {
      get() { return this[part]?.[inner]; },
      set(value) { this[part][inner] = value; },
      configurable: true,
    });
  }
}

/** openrouter-client.js 构造时调用。没配 agyMain（或 enabled 不是 true）返回 null。 */
function createAgyMainExecutor(options = {}) {
  const config = normalizeAgyMainConfig(options.config);
  if (!config) return null;
  return new AgyMainExecutor({ ...options, config });
}

module.exports = {
  createAgyMainExecutor,
  AgyMainExecutor,
  normalizeAgyMainConfig,
  defaultAgyClientFactory,
  stripToolSentences,
  findToolMentions,
  usageForLog,
  splitForPrompts,
  stripProviderRetryLines,
  handoffSegmentText,
  prefaceSegmentText,
  ENGINE_TOOL_NAMES,
  DEFAULTS,
  AGY_CAPABILITY_RULE,
  AGY_MEMORY_GUIDE,
  STATE_FILE_NAME,
  DRY_RUN_CODE,
  INTERRUPTED_CODE,
  // 工具通道
  normalizeToolsConfig,
  stripSentencesMentioning,
  agyToolCapabilityRule,
  DEFAULT_TOOL_EXCLUDE,
  TOOL_DEFAULTS,
  READ_ONLY_TOOL_NAMES,
  HONEST_INCOMPLETE_NOTICE,
  REDO_AFTER_TOOLS_NOTE,
  // 带图走 CLI、开窗材料落盘
  engineImagesToAcp,
  hasNonImageAttachment,
  IMAGE_TOKEN_ESTIMATE,
  WINDOW_INPUT_FILE_NAME,
};
