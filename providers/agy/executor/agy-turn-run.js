// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

/*
 * agy-turn-run.js —— 一轮主回复交给 agy 的整条路（原 AgyMainExecutor._firstDraftInner， 拆出，行为不变）
 *
 * AgyTurnRun：每一轮 new 一个，持有原来 _firstDraftInner 里那一大串局部变量（车道、预算截止、客户端、在途的工具账、
 *   组装好的文字、这一轮开始前的状态……）——几个阶段分在不同文件里，都读写这同一个对象，所以它就是这一轮的状态对象。
 *   ex 是执行器：状态落盘、换窗、模型可用性、钩子（_precheck、_sendSegment、rewindFn）都经它调。
 * 顺序（和原来一字不差）：preflight（记开窗材料、资格、各种走 API 的原因、换窗计划）→ setBudget →
 *   （reseedWaitMs > 0 时，preflight 撞上后台换窗先 waitForReseed 等它、再重判 windowGate，才 setBudget）→
 *   attach（起客户端、续接会话、切模型）→ composeTurn（agy-turn-compose.js）→ 压缩线检查 → markInFlight（落「回合在途」）→
 *   prepareSends → runAttempts（agy-turn-attempt.js）；出错走 onError（原来的 catch）；最后剩「执行过引擎工具、稿子不能用」交 redoAfterTools。
 * 时序：函数边界多了几次 microtask 跳转，所有 await 的先后和原来一样。
 */

const { AgyTimeoutError, AgyProtocolError } = require('../acp/agy-acp-client.js');
const { heartbeatRuntime } = require('../../../core/turn/heartbeat-context.js');
const handoff = require('../handoff/agy-handoff.js');
const { estimateTokens } = require('../../../core/history/conversation-history.js');
const { withTimeout, errorKind } = require('../acp/agy-acp-connection.js');
const { INTERRUPTED_CODE, DEFERRABLE_DIRTY, ADOPTED_OUTCOMES } = require('./agy-main-config.js');
const { laneOf } = require('./agy-lanes.js');
const { byteLength, SEGMENT_OVERHEAD_BYTES } = require('../handoff/agy-prompt-split.js');
const { IMAGE_TOKEN_ESTIMATE } = require('./agy-turn-images.js');
const { stripToolSentences, findToolMentions, HEARTBEAT_USER_LABEL, DM_AFTER_HEARTBEAT_NOTE, DM_AFTER_GROUP_NOTE, groupUserLabel } = require('../tools/agy-rule-text.js');
const { attachToolEffects } = require('../tools/agy-tool-turn.js');
const { redoAfterTools } = require('../tools/agy-redo-after-tools.js');
const { composeTurn, prepareSends } = require('./agy-turn-compose.js');
const { runAttempts } = require('./agy-turn-attempt.js');
const { sendWithAccountSwitch } = require('../accounts/agy-turn-quota.js');

// 送前关卡撞上后台换窗、而且这一轮可以等时，preflight / windowGate 返回它（真值），run() 先等再重判窗那几关
const WAIT_FOR_RESEED = Symbol('wait-for-reseed');

// 后台换窗起不来的几种结局 → 这一轮走 API 的原因
function reseedSkipReason(started) {
  return (started === 'backoff' ? 'reseed-backoff'
    : started === 'needs-live-input' ? 'reseed-needs-dm' : 'reseed-in-progress');
}

class AgyTurnRun {
  constructor(ex, input, rec) {
    this.ex = ex;
    this.input = input;
    this.rec = rec;
    // preflight 填：车道、心跳能力、是不是群聊批、开窗用哪份材料、开始时刻、本轮编号、观察面
    this.lane = null;
    this.hb = null;
    this.grp = false;
    this.seedInput = null;
    this.startedAt = null;
    this.turnNo = null;
    this.timeline = null;
    this.userTextEarly = '';
    this.reminderEarly = '';
    this.userLabel = undefined;
    this.afterHeartbeatNote = '';
    this.afterGroupNote = '';
    this.imageBlocks = [];
    this.plan = null;
    this.reseedWaited = false; // 这一轮等过一次后台换窗了（只等一次）
    // setBudget 填：整轮截止（看到工具调用时放宽）和带工具那一档的截止
    this.deadlineAt = null;
    this.toolDeadlineAt = null;
    this.result = null;
    this.toolTurn = null; // 本轮经 MCP 执行引擎工具的账
    this.redoReason = null;
    this.sentSomething = false;
    this.yieldRewound = false; // 心跳让位后这一拍已经从窗里撤干净（catch 里不再标脏）
    // attach 填：这一轮用的客户端（撤回重抽时会换）和会话号
    this.client = null;
    this.sessionId = null;
    // composeTurn / prepareSends 的结果；markInFlight 记下的「这一轮开始前」
    this.composed = null;
    this.sends = null;
    this.prevDirty = null;
    this.prevAbandonedDraft = null;
    this.prevHeartbeatInWindow = null;
    this.prevGroupInWindow = null;
  }

  async run() {
    const ex = this.ex;
    let entered = this.preflight();
    if (entered === WAIT_FOR_RESEED) entered = await this.waitForReseed();
    if (!entered) return null;
    this.setBudget();
    ex.turnInFlight = true;
    ex._clearIdleTimer();
    // 与回合记录使用同一观察范围，未跟踪的请求没有可关联的入口。
    if (this.rec.tracked) {
      this.screen = ex.liveScreen.start({
        turnId: `${ex.bootId}:${this.turnNo}`, turnNo: this.turnNo, entry: this.rec.entry, startedAt: this.startedAt,
        signals: [ex.lifecycle.signal, this.input.abortSignal],
      });
    }
    try {
      try {
        const done = await sendWithAccountSwitch(this); // 号池没开时就是 this.sendTurn()
        if (done) return done.value;
      } catch (error) {
        if (error?.code === INTERRUPTED_CODE || error?.code === 'HEARTBEAT_YIELD') this.screen?.finish('stopped');
        if (this.onError(error)) return null;
      }
    } finally {
      // 观察到判稿为止。引擎工具之后的 API 续写、历史提交与投递另有记录。
      this.screen?.finish(ADOPTED_OUTCOMES.has(this.rec.outcome) ? 'completed' : this.cancelled ? 'stopped' : 'error');
      ex.turnInFlight = false;
      ex._armIdleTimer();
    }
    // 只剩一种情况会走到这里：agy 这一轮经 MCP 执行过引擎工具，稿子却不能用（被打回、为空、出错、超预算）。
    // 在 try 外面做，免得续写时 API 的错误被当成 agy 的错误再处理一遍。
    return redoAfterTools(this.input, ex._toolRunSummary(this.toolTurn), this.redoReason, this.toolTurn ? this.toolTurn.sideEffectResults : null, {
      host: ex.host,
      log: (message) => ex.log(message),
      modelId: () => ex._modelId(),
    });
  }

  /** 送之前的各道关。返回 true = 往下走；false / null = 这一轮走 API（原因已记在 rec 上）。 */
  preflight() {
    const ex = this.ex;
    const input = this.input;
    const rec = this.rec;
    ex._rememberWindowInput(input);
    const verdict = ex.eligibility(input);
    if (!verdict.ok) {
      rec.outcome = 'api-ineligible';
      rec.reason = verdict.reason;
      if (ex.state.owner === 'agy' && !['owner-api', 'group', 'group-api', 'heartbeat', 'stopped'].includes(verdict.reason)) {
        ex.log(`这一轮走 API：${verdict.reason}`);
      }
      return false;
    }
    // 三路开关：这一轮属于哪条车道。心跳拍：指纹、开窗一律用私聊记下的材料（windowInput），心跳的东西全进当轮消息
    const lane = laneOf(input);
    const hb = lane === 'heartbeat' ? heartbeatRuntime(input.context) : null;
    // 群聊走 CLI：群聊批和心跳一样，指纹、开窗只用私聊的材料，群聊的规则、标签、工具名对照全进当轮消息
    const grp = lane === 'group';
    // 心跳拍、群聊批碰到「该换窗」时：这一轮走 API，换窗用私聊的材料在后台做（没有材料就只标记，等下一句私聊）
    const seedInput = hb || grp ? ex.windowInput : input;
    const startedAt = ex.now();
    const turnNo = ++ex.turnCounter;
    const timeline = input.providerAttemptTimeline;
    Object.assign(this, { lane, hb, grp, seedInput, startedAt, turnNo, timeline });
    // 用户的原话（连同标签和提醒）本身就超过单条上限：拆了就不是人类一条话了，这一轮不交给 agy。
    // 还什么都没送，会话不脏，也不算 agy 失败，只记一笔 lastFallback。
    const toolNamesEarly = (input.activeTools || []).map((t) => t?.definition?.function?.name).filter(Boolean);
    // 心跳拍：原话位放醒来说明 +最近的用户动态+【此刻的状态（数据）】（两块之间空一行）
    const userTextEarly = (input.parts || []).filter((p) => p && p.type === 'text').map((p) => p.text).join(hb ? '\n\n' : '\n');
    // W记感受的工具这一轮接上了，「要改心跳就调用工具」是实话，提醒原样给；否则照 v2 删掉那句
    const reminderBase = hb ? ex._heartbeatReminder(input)
      : grp ? ex._groupReminder(input)
        : input.context?.trustZone !== 'dm' ? ''
          : ex.toolsConfig.enabled && ex._turnAllowedTools(input).has('record_heartbeat_experience')
            ? ex.dmTurnReminder.trim()
            : stripToolSentences(ex.dmTurnReminder, toolNamesEarly).trim();
    // 心跳拍在这扇窗里交过 JSON 账、或群聊批在窗里回过 JSON 之后的第一轮私聊，提醒一句那是别的格式
    // （只在私聊、终端轮说；心跳拍、群聊批本来就要交 JSON）
    const afterHeartbeatNote = lane === 'dm' && ex.state.heartbeatInWindow ? DM_AFTER_HEARTBEAT_NOTE : '';
    const afterGroupNote = lane === 'dm' && ex.state.groupInWindow ? DM_AFTER_GROUP_NOTE : '';
    // 清单里登记的可选值过期了的工具，在当轮消息里给出本轮的值
    const toolValueNote = ex._toolValueNote(input);
    const reminderEarly = [reminderBase, afterHeartbeatNote, afterGroupNote, toolValueNote].filter(Boolean).join('\n\n');
    const userLabel = hb ? HEARTBEAT_USER_LABEL : grp ? groupUserLabel(input.context?.chatTitle) : undefined;
    Object.assign(this, { userTextEarly, reminderEarly, reminderBase, toolValueNote, userLabel, afterHeartbeatNote, afterGroupNote });
    const minimalBytes = byteLength(handoff.composeTurnPrompt({ turnReminder: reminderEarly, userText: userTextEarly, ...(userLabel ? { userLabel } : {}) }));
    if (minimalBytes > ex.config.maxPromptBytes - SEGMENT_OVERHEAD_BYTES) {
      const tooLarge = hb ? 'heartbeat-text-too-large' : grp ? 'group-text-too-large' : 'user-text-too-large';
      ex._save({ lastFallback: { at: new Date(ex.now()).toISOString(), reason: tooLarge } });
      return this.skip(tooLarge, `（${hb ? '这一拍醒来的资料' : grp ? '这一批群消息连同群规则' : '用户的原话'} ${minimalBytes} 字节，超过单条上限）`);
    }
    // 心跳拍：私聊还没记下开窗材料（重启后第一下是心跳、盘上也没有对得上的那份），算不了指纹，这一拍走 API
    if (hb && !ex.windowInput) return this.skip('heartbeat-no-window-input', '（还没有私聊记下的开窗材料，等下一句私聊）');
    // 带图的轮：图块跟着「本轮」那一条送（资格那一关已经确认转得成、没超上限）；心跳没有图
    this.imageBlocks = hb ? [] : (ex._turnImages(input.parts).blocks || []);
    return this.windowGate();
  }

  /**
   * 送之前跟窗有关的几道关（从 preflight 拆出；等完后台换窗只重判这一段）。
   * 返回 true = 往下走；null = 这一轮走 API（原因已记）；WAIT_FOR_RESEED = 撞上后台换窗，先等它（reseedWaitMs > 0、还没等过）。
   */
  windowGate() {
    const ex = this.ex;
    const { input, seedInput, turnNo } = this;
    // 0. 换窗挪出关键路径：后台换窗在途 → 这一轮不等，走 API
    //    reseedWaitMs > 0 时改为等它开好（只等一次），换完用新窗；开关关着和以前一样
    if (ex.reseeder.task) {
      if (this.canWaitForReseed()) return WAIT_FOR_RESEED;
      const t = ex.reseeder.task;
      return this.skip('reseed-in-progress', `（后台换窗中：${t.why}${t.segment ? `，交接第 ${t.segment.index}/${t.segment.total} 段` : `，${t.phase}`}）`);
    }
    // 阶段 2：选中的模型此刻不可用、还没到下一次试的时间 → 这一轮直接走 API（不换窗、不标脏、不算失败）
    if (ex._modelBlocked()) return this.skip('model-unavailable', ex._modelBlockedDetail());
    // 选中的模型压缩线太低（3.8 Flash 约 26 万），他的窗一交接完就快到线了 → 不走 agy、不换窗、不动现有的窗
    if (ex._modelWindowTooSmall()) {
      const limits = ex._windowLimits();
      ex._notifyOnce(`model-window-too-small:${ex._modelId()}`, requirePersonaSection('ui').agyWindowTooSmall(requirePersonaSection('names'), ex._modelId(), limits.line));
      return this.skip('model-window-too-small', `（${ex._modelId()} 的压缩线 ${limits.line}）`);
    }
    const rounds = Array.isArray(input.rounds) ? input.rounds : [];
    // 心跳拍：指纹按私聊的材料算（心跳的规则、工具不进系统追加，免得心跳一拍就把窗判成「变了」）
    const plan = this.plan = ex.reseeder.plan(seedInput, rounds);
    if (plan.blocked) {
      // 人设加规则超过单条上限 → 不开窗、不截断，走 API，通知一次
      const bytes = byteLength(plan.append);
      ex._save({ lastFallback: { at: new Date(ex.now()).toISOString(), reason: plan.blocked } });
      ex._notifyOnce(plan.blocked, requirePersonaSection('ui').agyInputTooLarge(requirePersonaSection('names'), bytes, ex.config.maxPromptBytes));
      return this.skip(plan.blocked, `（${bytes} 字节）`);
    }
    if (plan.why) {
      // 需要换窗（第一次切过来、到软线/硬线、标脏、游标对不上、上次交接失败……）：这一轮走 API，后台开窗。
      // 到了硬线而换窗没成功时，这里每一轮都会走到，agy 不接新轮，直到换窗成功。
      const started = ex._startReseed(plan.why, seedInput);
      if (started === 'no-history') return this.skip('reseed-waiting-history', `（需要开窗：${plan.why}，但 active 历史还是空的，等有了第一轮再开）`);
      if (started === 'model-unavailable') return this.skip('model-unavailable', ex._modelBlockedDetail());
      if (started === 'backoff') {
        return this.skip('reseed-backoff', `（需要换窗：${plan.why}；上次失败后退避到 ${new Date(ex.reseeder.retryAt).toISOString()}）`);
      }
      if (started === 'needs-live-input') return this.skip('reseed-needs-dm', `（需要换窗：${plan.why}；手上只有重启后读回的开窗材料，等下一句私聊）`);
      // 开起来了（或已在开）就等新窗，换完重新规划后交给 agy
      if ((started === 'started' || started === 'running') && this.canWaitForReseed()) return WAIT_FOR_RESEED;
      return this.skip('reseed-in-progress', `（需要换窗：${plan.why}）`);
    }
    if (plan.deferred) ex.log(`该换窗（${plan.deferredReason}），往后拖`);
    const personaWithTools = findToolMentions(input.persona || '');
    if (personaWithTools.length && turnNo === 1) {
      ex.log(`注意：人设正文里出现了工具名（${personaWithTools.join('、')}），按规矩人设一字不改，原样带上`);
    }
    return true;
  }

  /** 这一轮能不能等后台换窗：开关开着（reseedWaitMs > 0）、还没等过。 */
  canWaitForReseed() {
    return this.ex.config.reseedWaitMs > 0 && !this.reseedWaited;
  }

  /**
   * 「换窗不再落 API」：等在途的后台换窗（最多 reseedWaitMs，收到让位信号就放手），
   * 换完重判窗那几关（换窗没成就照原来的原因走 API）；整轮预算从等完算起。返回值同 windowGate。
   */
  async waitForReseed() {
    const ex = this.ex;
    this.reseedWaited = true;
    const out = await ex.reseeder.waitFor(ex.config.reseedWaitMs, this.input?.abortSignal || null);
    if (out.state === 'timeout' || out.state === 'aborted') {
      const t = ex.reseeder.task;
      const where = t ? (t.segment ? `交接第 ${t.segment.index}/${t.segment.total} 段` : t.phase) : '已收尾';
      return this.skip('reseed-in-progress',
        `（等后台换窗 ${out.waitedMs}ms 没等到：${out.state === 'aborted' ? '收到让位信号' : '过了上限'}；${out.why}，${where}）`);
    }
    ex.log(`这一轮等后台换窗 ${out.waitedMs}ms（${out.why || '已收尾'}），换完接着交给 agy`);
    this.startedAt = ex.now();
    return this.windowGate();
  }

  /** 整轮预算（纯文字、带工具两档；心跳、群聊各自压低）。 */
  setBudget() {
    const ex = this.ex;
    const { hb, grp, startedAt } = this;
    // agy 出字这条同步路径的总预算
    // 阶段 2：带工具调用的轮（看到第一个工具调用时）整轮预算放宽到 toolTurnBudgetMs
    // 心跳拍整轮（含工具）压到 agyMain.heartbeat.turnBudgetMs（缺省 300 秒），给退回 API 留够时间
    const hbBudget = hb ? ex.heartbeatLaneConfig.turnBudgetMs : null;
    // 群聊批：纯文字压到 agyMain.group.turnBudgetMs（缺省 120 秒），带工具 toolTurnBudgetMs（缺省 180 秒）
    const grpBudget = grp ? ex.groupLaneConfig.turnBudgetMs : null;
    this.deadlineAt = startedAt + (hb ? Math.min(ex.config.turnBudgetMs, hbBudget)
      : grp ? Math.min(ex.config.turnBudgetMs, grpBudget) : ex.config.turnBudgetMs);
    this.toolDeadlineAt = startedAt + (hb ? hbBudget
      : grp ? Math.max(Math.min(ex.config.turnBudgetMs, grpBudget), ex.groupLaneConfig.toolTurnBudgetMs)
        : Math.max(ex.config.turnBudgetMs, ex.config.toolTurnBudgetMs));
  }

  remaining() {
    return this.deadlineAt - this.ex.now();
  }

  budgetError(what) {
    return new AgyTimeoutError(`整轮预算 ${this.deadlineAt - this.startedAt}ms 用完（${what}）`, { code: 'AGY_TURN_BUDGET' });
  }

  async bounded(promise, capMs, what) {
    const left = this.remaining();
    if (left <= 0) throw this.budgetError(what);
    return withTimeout(promise, Math.min(capMs, left), what);
  }

  note(detail) {
    try { this.timeline?.note?.('agy-main', { model: this.ex._modelId(), elapsedMs: this.ex.now() - this.startedAt, ...detail }); } catch (_) { /* 观察面 */ }
  }

  // 「这一轮不交给 agy、也不算 agy 失败、不标脏」：记原因，走 API
  skip(reason, detail = '') {
    const ex = this.ex;
    this.rec.outcome = 'api-ineligible';
    this.rec.reason = reason;
    ex.lastSkip = { at: new Date(ex.now()).toISOString(), reason };
    ex.log(`这一轮走 API：${reason}${detail}`);
    this.note({ outcome: 'skipped', reason });
    return null;
  }

  fallback(reason, error, opts = {}) {
    return this.ex._fallback(reason, error, { ...opts, lane: this.lane });
  }

  /** 起客户端、续接、组装、送、判稿。返回 { value } = 这一轮就此结束；null = 交给 redoAfterTools。 */
  async sendTurn() {
    if (!(await this.attach())) return { value: null };
    this.composed = composeTurn(this.ex, this);
    // 群聊批里这扇窗附过的图不再附，之后的压缩线估算和发送都用去重后的
    if (Array.isArray(this.composed.imageBlocks)) this.imageBlocks = this.composed.imageBlocks;
    if (this.composed.deltaLog) this.ex.log(`省量：${JSON.stringify(this.composed.deltaLog)}`);
    if (this.nearCompactLine()) return { value: null };
    this.markInFlight();
    this.sends = prepareSends(this.ex, this.composed);
    return runAttempts(this);
  }

  /** 起客户端、续接会话、切到选中的模型。返回 false = 这一轮走 API（原因已记）。 */
  async attach() {
    const ex = this.ex;
    const input = this.input;
    const rec = this.rec;
    // 阶段 3：撤回时要先断开客户端、撤回完再接回，所以客户端放在 this.client（撤回重抽时会换）
    this.client = await this.bounded(ex._ensureClient(), ex.config.startTimeoutMs + 5000, '起 agy');
    const client = this.client;
    // 1. 续接现有会话（引擎重启、闲置停过客户端之后）
    const sessionId = this.sessionId = ex.state.sessionId;
    if (ex.connection.attachedSessionId !== sessionId) {
      try {
        await this.bounded(Promise.resolve().then(async () => client.resumeSession(sessionId, { modelId: ex._modelId(), mcpServers: await ex._mcpServers(input) })),
          ex.config.requestTimeoutMs * 2 + 5000, '续接会话');
        ex.connection.attachedSessionId = sessionId;
        if (typeof client.availableModelIds === 'function') ex._noteAvailable(client.availableModelIds(sessionId));
        ex._markModelAvailable(ex._modelId());
        ex.log(`续接会话 ${String(sessionId).slice(0, 8)} 并切回 ${ex._modelId()}`);
      } catch (error) {
        if (ex._isModelUnavailableError(error)) {
          // 续接成功了、只是切不到选中的模型：窗还是好的，记成「已附着、模型不对」，下一次到点再切；这一轮走 API
          ex.connection.attachedSessionId = sessionId;
          ex._markModelUnavailable(ex._modelId(), error);
          this.skip('model-unavailable', ex._modelBlockedDetail());
          return false;
        }
        if (error instanceof AgyProtocolError && (error.rpcCode === -32002 || /not found/i.test(error.message))) {
          // agy 那边找不到这扇窗：作废，这一轮走 API，后台开新窗
          ex._save({ sessionId: null, cursor: null, dirty: true, dirtyReason: 'resume-not-found' });
          const started = ex._startReseed('resume-not-found', this.seedInput);
          this.skip(reseedSkipReason(started), '（续接时 agy 找不到这扇窗）');
          rec.reason = 'resume-not-found';
          return false;
        }
        throw error;
      }
    }

    // 阶段 2：用户换过模型（或换窗途中改了选择）而这扇窗还是旧模型 → 送本轮之前先切过去，不换窗
    const wantModel = ex._modelId();
    rec.model = wantModel;
    if (typeof client.currentModelId === 'function' && typeof client.setModel === 'function'
      && client.currentModelId(sessionId) !== wantModel) {
      try {
        await this.bounded(Promise.resolve().then(() => client.setModel(sessionId, wantModel)), ex.config.requestTimeoutMs + 5000, '切模型');
      } catch (error) {
        if (!ex._isModelUnavailableError(error)) throw error;
        ex._markModelUnavailable(wantModel, error);
        this.skip('model-unavailable', ex._modelBlockedDetail());
        return false;
      }
      ex._markModelAvailable(wantModel);
      ex.log(`会话 ${String(sessionId).slice(0, 8)} 切到 ${wantModel}`);
    }
    return true;
  }

  /** 送进去会越过（或贴近）压缩线：返回 true（这一轮已记成走 API）。 */
  nearCompactLine() {
    const ex = this.ex;
    const { promptText, preface } = this.composed;
    const { imageBlocks, seedInput } = this;
    // 这一轮送进去会越过（或贴近）agy 的压缩线 → 一个字都不送，这扇窗直接换，这一轮走 API
    const limitsNow = ex._windowLimits();
    const usedNow = ex.state.lastContextUsed === null || ex.state.lastContextUsed === undefined ? NaN : Number(ex.state.lastContextUsed);
    // 图按每张 IMAGE_TOKEN_ESTIMATE 估（真机一张约 1.4 千，往大里取）
    const estTurn = estimateTokens(promptText) + (preface ? estimateTokens(preface) : 0) + imageBlocks.length * IMAGE_TOKEN_ESTIMATE;
    if (Number.isFinite(usedNow) && usedNow + estTurn + ex.config.compactSendReserve >= limitsNow.line) {
      ex._save({ dirty: true, dirtyReason: 'near-compact-line' });
      const started = ex._startReseed('near-compact-line', seedInput);
      this.skip(reseedSkipReason(started),
        `（这一轮送进去会贴近 agy 的压缩线 ${limitsNow.line}：已用 ${usedNow}，本轮估 ${estTurn}${imageBlocks.length ? `，含图 ${imageBlocks.length} 张` : ''}）`);
      return true;
    }
    return false;
  }

  markInFlight() {
    const ex = this.ex;
    // 送出第一条之前一律落「回合在途」——不管窗上原来是不是带着一条可拖的脏。
    // 原来那条可拖的原因只记在内存里（pending），afterCommit 成功后才恢复；任何没走到 afterCommit 的结局
    // （ask() 后半段抛错、进程死、被停机打断）都留着 turn-in-flight，下一轮必换窗。
    this.prevDirty = { dirty: Boolean(ex.state.dirty), reason: ex.state.dirtyReason || null };
    // 阶段 3：这一轮整轮被撤回、交给 API 时，「上一轮草稿没被采用」的说明也跟着被撤掉了，要放回去等下一轮再说
    this.prevAbandonedDraft = ex.state.abandonedDraft || null;
    // 「上一条是心跳交账的 JSON」那句同理：这一轮送出去就算说过了，整轮被撤回时放回去
    this.prevHeartbeatInWindow = ex.state.heartbeatInWindow || null;
    this.prevGroupInWindow = ex.state.groupInWindow || null;
    // 阶段 2：上一轮草稿超时没被采用的说明，这一轮送出去就算交代过了
    ex._save({ dirty: true, dirtyReason: 'turn-in-flight', abandonedDraft: null,
      ...(this.afterHeartbeatNote ? { heartbeatInWindow: null } : {}), ...(this.afterGroupNote ? { groupInWindow: null } : {}) });
    this.sentSomething = true;
    this.rec.turnId = `${ex.bootId}:${this.turnNo}`;
    this.rec.startedAt = this.startedAt;
    this.rec.sessionId = this.sessionId;
    this.rec.catchUpRounds = this.composed.catchUp.roundCount;
  }

  // 这一轮被撤回干净（窗回到这一轮开始前）时要放回去的状态
  beforeTurn() {
    return {
      dirty: this.prevDirty.dirty,
      dirtyReason: this.prevDirty.reason,
      abandonedDraft: this.prevAbandonedDraft,
      heartbeatInWindow: this.prevHeartbeatInWindow,
      groupInWindow: this.prevGroupInWindow,
    };
  }

  restoreBeforeTurn(extra = {}) {
    return this.ex._save({ ...this.beforeTurn(), ...extra });
  }

  /** 原来的 catch：中止、让位照原语义抛；其余记失败。返回 true = 这一轮走 API；false = 交给 redoAfterTools。 */
  onError(error) {
    const ex = this.ex;
    const { input, rec, hb, toolTurn } = this;
    // 被中止：送出过东西就一律记成 interrupted（必换窗）；原来那条可拖的、或「回合在途」都改写掉
    const markInterrupted = () => {
      if (this.sentSomething && (!ex.state.dirty || ex.state.dirtyReason === 'turn-in-flight' || DEFERRABLE_DIRTY.has(ex.state.dirtyReason))) {
        ex._markDirtyOnly('interrupted');
      }
    };
    if (error?.code === INTERRUPTED_CODE || error?.code === 'HEARTBEAT_YIELD') {
      // 心跳让位后已经撤回干净的：窗和这一拍开始前一样，不标脏
      if (!this.yieldRewound) markInterrupted();
      throw attachToolEffects(error, toolTurn);
    }
    if (ex.lifecycle.signal.aborted) {
      // 停机时客户端被停掉，在途的 prompt 会以「进程退出」失败：这仍是被我们自己中止，不改走 API
      markInterrupted();
      this.note({ outcome: 'interrupted', reason: error?.code || 'error' });
      throw attachToolEffects(ex._interruptedError(), toolTurn);
    }
    // 心跳让位时 agy 没在 cancelGraceMs 内收尾（AGY_CANCEL_TIMEOUT 之类）：这仍是让位，窗里状态不明 → 标脏，照让位语义抛
    if (hb && input.abortSignal?.aborted) {
      markInterrupted();
      this.note({ outcome: 'interrupted', reason: error?.code || 'error' });
      const reason = input.abortSignal.reason?.stopReason || 'owner_returned';
      const yieldError = new Error(`heartbeat stopped: ${reason}`);
      yieldError.code = 'HEARTBEAT_YIELD'; yieldError.stopReason = reason;
      rec.reason = `yield-after:${error?.code || 'error'}`;
      throw attachToolEffects(yieldError, toolTurn);
    }
    const kind = errorKind(error);
    this.fallback(`${kind}:${error?.code || 'error'}`, error);
    rec.outcome = toolTurn && toolTurn.calls.length ? 'agy-tools-api-continue' : 'agy-error-fallback';
    rec.reason = `${kind}:${error?.code || 'error'}`;
    if (toolTurn && !rec.tools.engine.length) rec.tools.engine = toolTurn.calls.map((call) => String(call.name || 'unknown'));
    this.note({ outcome: 'fallback', reason: `${kind}:${error?.code || 'error'}`, engineToolCalls: toolTurn ? toolTurn.calls.length : 0 });
    if (!toolTurn || !toolTurn.calls.length) return true;
    this.redoReason = `${kind}:${error?.code || 'error'}`;
    return false;
  }
}

module.exports = { AgyTurnRun, reseedSkipReason };
