// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-segment-sender.js —— 往 agy 送一条 prompt：时限、整轮预算、看到工具调用时放宽时限、截断自检、自己压缩的识别
 * （从 agy-main-executor.js 拆出，行为不变）
 *
 * 状态：unknownUsageStreak（连续几段拿不到 agy 的上下文用量）。执行器上同名字段是转发到这里的读写口。
 * 依赖（构造时注入）：config、now()、log()、lifecycleSignal()（执行器停机信号）、stateView()（读状态文件里的会话号和已用量）、
 *   setContextSize(n)（agy 报上来的窗口大小写回执行器）、interruptedError()。
 * 执行器的 _sendSegment 是测试和试车脚本会替换的钩子，交接、前置资料、本轮都经它调到这里的 send。
 * 截断自检分清基线来源（上一个进程留下的数不做比例比对）；认出上游输入过滤的拦截通知（判定在 agy-prompt-blocked.js）。
 * 认出号的额度用尽通知（判定在 agy-quota-notice.js），抛 AgyQuotaError 交给号池，不误判成截断。
 */

const { AgyProtocolError, AgyQuotaError, AgyTimeoutError } = require('../acp/agy-acp-client.js');
const { estimateTokens } = require('../../../core/history/conversation-history.js');
const { byteLength } = require('../handoff/agy-prompt-split.js');
const { isPromptBlockedNotice } = require('./agy-prompt-blocked.js');
const { isQuotaNotice } = require('./agy-quota-notice.js');

class AgySegmentSender {
  constructor({ config, now, log, lifecycleSignal, stateView, setContextSize, interruptedError }) {
    this.config = config;
    this.now = now;
    this.log = log;
    this.lifecycleSignal = lifecycleSignal;
    this.stateView = stateView;
    this.setContextSize = setContextSize;
    this.interruptedError = interruptedError;
    this.unknownUsageStreak = 0;
  }

  /** 按执行器接好依赖（都包成函数，用到时才读执行器的字段）。 */
  static forExecutor(ex) {
    return new AgySegmentSender({
      config: ex.config,
      now: () => ex.now(),
      log: (message) => ex.log(message),
      lifecycleSignal: () => ex.lifecycle.signal,
      stateView: () => ex.state,
      setContextSize: (size) => { ex.lastContextSize = size; },
      interruptedError: () => ex._interruptedError(),
    });
  }

  /**
   * extendOnTool（阶段 2）：这一条里第一次看到工具调用时调它，它返回新的时限（从这一条开始算的毫秒数，及是否受整轮预算限制），
   * 计时器按新时限重设。纯聊天的轮不会走到这里，时限不变。
   */
  async promptWithDeadline(client, sessionId, text, timeoutMs, outerSignal, turnContext, onThought = null, extendOnTool = null, screen = null, onChunk = null, onTool = null) {
    const deadline = new AbortController();
    const sentAt = this.now();
    const arm = (ms) => {
      const t = setTimeout(() => deadline.abort(new Error('deadline')), Math.max(0, ms));
      t.unref?.();
      return t;
    };
    let timer = arm(timeoutMs);
    let extended = null;
    const extend = typeof extendOnTool === 'function' ? () => {
      if (extended || deadline.signal.aborted) return;
      try {
        extended = extendOnTool() || null;
      } catch (_) { extended = null; }
      if (!extended || !(extended.timeoutMs > timeoutMs)) return;
      clearTimeout(timer);
      timer = arm(sentAt + extended.timeoutMs - this.now());
      this.log(`本轮出现工具调用，时限从 ${Math.round(timeoutMs / 1000)} 秒放宽到 ${Math.round(extended.timeoutMs / 1000)} 秒`);
    } : null;
    // 延时只触发一次，观察口与预翻译钩子还要收到后续每次工具状态更新。
    const onToolCall = (screen || typeof onTool === 'function') ? call => {
      extend?.();
      screen?.onToolCall?.(call);
      if (typeof onTool === 'function') onTool(call);
    } : extend;
    const chunkHandler = (screen || typeof onChunk === 'function') ? piece => {
      screen?.onChunk?.(piece);
      if (typeof onChunk === 'function') onChunk(piece);
    } : null;
    const signals = [deadline.signal, this.lifecycleSignal(), outerSignal].filter(Boolean);
    try {
      const result = await client.prompt(sessionId, text, {
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
        turnContext,
        ...(chunkHandler ? { onChunk: chunkHandler } : {}),
        ...(typeof onThought === 'function' ? { onThought } : {}),
        ...(onToolCall ? { onToolCall } : {}),
      });
      return { result, deadlineFired: deadline.signal.aborted, extended };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 送一条 prompt 并做截断自检。每条都不许超过 maxPromptBytes（超了是调用方没拆好，直接抛）。
   * 自检：agy 报告的上下文增量 < 估算 × truncationMinRatio（估算够大时才比）→ 判为被截断，抛 AGY_PROMPT_TRUNCATED。
   * 被取消、超时的那一条不做比对，交给调用方按中止/超时处理。requireEndTurn 时非 end_turn 直接抛。
   * agy 回的是上游输入过滤的拦截通知 → 不做截断自检；blockedAsResult 时返回带 promptBlocked 的 sent，
   * 否则抛 AGY_PROMPT_BLOCKED（前置资料、补课、交接这些段被拦，走调用方现有的出错通路）。
   */
  async send(client, sessionId, text, { label, timeoutMs, turnContext, prevUsedHint = null, requireEndTurn = false, outerSignal = null, deadlineAt = null, onThought = null, onChunk = null, onTool = null, screen = null, toolTimeout = null, images = null, blockedAsResult = false }) {
    // images（ACP 图块）跟在文字后面一起送；字节上限、截断自检都只按文字算（图让用量多涨是正常的，只会让比值更大）
    const imageBlocks = Array.isArray(images) && images.length ? images : null;
    const bytes = byteLength(text);
    if (bytes > this.config.maxPromptBytes) {
      throw new AgyProtocolError(`${label} ${bytes} 字节超过上限 ${this.config.maxPromptBytes}`, { code: 'AGY_PROMPT_TOO_LARGE' });
    }
    // 整轮预算。这一段的时限取「段时限」和「整轮剩下的」里小的那个；已经用完就不送了
    let budgetLimited = false;
    if (deadlineAt !== null) {
      const remaining = deadlineAt - this.now();
      if (remaining <= 0) throw new AgyTimeoutError(`${label} 还没送整轮预算就用完了`, { code: 'AGY_TURN_BUDGET' });
      if (remaining < timeoutMs) { timeoutMs = remaining; budgetLimited = true; }
    }
    const beforeUsage = client.lastUsage?.(sessionId) || null;
    const before = beforeUsage?.used;
    const beforeKnown = before !== null && before !== undefined && Number.isFinite(Number(before));
    const prev = beforeKnown ? Number(before)
      : (prevUsedHint !== null ? prevUsedHint : (this.stateView().sessionId === sessionId ? this.stateView().lastContextUsed : null));
    // （线上查实，近三天 10 次误判）：agy 闲置退出后新起进程、session/resume 从盘上读回会话时，这个客户端还没报过用量，
    // 基线只能退回用状态文件里上一个进程留下的数；新进程读回来的上下文数比它少六千到一万二（原因不明），比例就低到被判截断，
    // 其实模型正常跑了。所以基线来自上一个进程时不做比例比对；「掉了两成以上 = 它自己压缩了」那项照查。
    const baselineFromLastProcess = !beforeKnown && prevUsedHint === null;
    // （部署环境试车撞见）：agy 报的用量含「这一轮自己的思考」，下一轮思考不留在窗里。上一段想得久（实测一段想了一分钟、
    // 多算约一万 token），这一段的增量就会显得偏小，被误判成「被截断」。比对增量时把上一段的思考扣掉；只在「之前用量」
    // 来自这同一个客户端的上一段时才扣（接回会话后第一段没有上一段）。
    const prevThought = before !== null && before !== undefined && Number.isFinite(Number(beforeUsage?.turnUsage?.thoughtTokens))
      ? Math.max(0, Number(beforeUsage.turnUsage.thoughtTokens)) : 0;
    // 阶段 2：toolTimeout = { timeoutMs, deadlineAt(), onExtend() }：看到第一个工具调用就把这一条的时限放宽到带工具的那一档，
    // 同样不超过（放宽后的）整轮预算
    const segStart = this.now();
    const extendOnTool = toolTimeout ? () => {
      let ms = toolTimeout.timeoutMs;
      let limited = false;
      const budgetAt = typeof toolTimeout.deadlineAt === 'function' ? toolTimeout.deadlineAt() : null;
      if (budgetAt !== null && budgetAt - segStart < ms) { ms = budgetAt - segStart; limited = true; }
      try { toolTimeout.onExtend?.(); } catch (_) { /* ignore */ }
      return { timeoutMs: ms, budgetLimited: limited };
    } : null;
    const payload = imageBlocks ? [{ type: 'text', text }, ...imageBlocks] : text;
    const sent = await this.promptWithDeadline(client, sessionId, payload, timeoutMs, outerSignal, turnContext, onThought, extendOnTool, screen, onChunk, onTool);
    if (sent.extended && sent.extended.timeoutMs > timeoutMs) budgetLimited = sent.extended.budgetLimited;
    if (sent.deadlineFired && budgetLimited) sent.budgetExceeded = true;
    const { result } = sent;
    if (Number.isFinite(Number(result.contextSize))) this.setContextSize(Number(result.contextSize));
    if (this.lifecycleSignal().aborted) throw this.interruptedError();
    if (sent.deadlineFired || result.stopReason === 'cancelled') {
      if (requireEndTurn) {
        throw new AgyTimeoutError(`${label} 没收尾（stopReason=${result.stopReason}${sent.deadlineFired ? '，超时' : ''}）`, { code: 'AGY_SEGMENT_INCOMPLETE' });
      }
      return sent;
    }
    const used = result.contextUsed === null || result.contextUsed === undefined ? NaN : Number(result.contextUsed);
    // （线上三次）：谷歌的输入过滤把这一段拦了，agy 没交给模型，回一句固定通知、上下文不变。它不依赖基线，
    // 所以放在比例比对之前；判中就不再做截断、压缩两项检查（那是对一段真交给了模型的 prompt 才有意义的比对）。
    if (isPromptBlockedNotice(result)) {
      this.log(`${label}：agy 回的是上游输入过滤的拦截通知，这一段没交给模型（上下文 ${prev ?? '?'} → ${Number.isFinite(used) ? used : '?'}），不做截断自检`);
      if (!blockedAsResult) {
        throw new AgyProtocolError(`${label} 被上游输入过滤拦下，agy 没把这一段交给模型`, { code: 'AGY_PROMPT_BLOCKED' });
      }
      sent.promptBlocked = true;
      return sent;
    }
    // （线上）：号的额度用尽时 agy 以 end_turn 交回一句短通知、上下文不涨。按额度报错抛出，原文带上，
    // 号池从「Resets in …」读恢复时刻、记冷却、换号或全局冷却并通知；不做截断自检（那会误判成截断、反复开窗）。
    const growth = Number.isFinite(used) && prev !== null && prev !== undefined && Number.isFinite(Number(prev)) ? used - Number(prev) : null;
    if (isQuotaNotice(result, { contextDelta: growth })) {
      const notice = String(result.text || '').trim().slice(0, 600);
      this.log(`${label}：agy 回的是额度用尽通知（上下文 ${prev ?? '?'} → ${Number.isFinite(used) ? used : '?'}），按额度报错处理`);
      throw new AgyQuotaError('RESOURCE_EXHAUSTED', { code: 'AGY_QUOTA', raw: { error: { message: notice } } });
    }
    const expected = estimateTokens(text);
    const delta = Number.isFinite(used) && prev !== null && prev !== undefined && Number.isFinite(Number(prev)) ? used - (Number(prev) - prevThought) : null;
    const ratio = delta === null ? null : delta / Math.max(1, expected);
    this.log(`${label}：${bytes} 字节${imageBlocks ? `（另带图 ${imageBlocks.length} 张，不计入）` : ''}，估算 ${expected} token，agy 上下文 ${prev ?? '?'} → ${Number.isFinite(used) ? used : '?'}`
      + `（增量 ${delta ?? '?'}${prevThought ? `，已扣上一段思考 ${prevThought}` : ''}，比 ${ratio === null ? '?' : ratio.toFixed(2)}）`
      + `${baselineFromLastProcess && delta !== null ? '；基线来自上一个进程（agy 重连后读回的数对不上旧数），这一段比例没比' : ''}`);
    // 用量比送之前掉了一大截 = agy 自己把这扇窗压缩了（原文换成了摘要）。这扇窗不能再用，这一稿也不能用。
    if (delta !== null && delta < 0 && -delta >= Math.max(4096, Number(prev) * 0.2)) {
      throw new AgyProtocolError(`${label}：agy 上下文从 ${prev} 掉到 ${used}，它自己把这扇窗压缩了`, { code: 'AGY_WINDOW_COMPACTED' });
    }
    if (delta === null) {
      // agy 没报上下文用量（或上一段的不知道）——这一段无法自检，放行，只记一笔；连续好几段都这样就醒目地警告
      this.unknownUsageStreak += 1;
      if (expected >= this.config.truncationCheckMinTokens) this.log(`${label}：拿不到上下文用量，截断自检做不了，这一段放行`);
      if (this.unknownUsageStreak === this.config.unknownUsageWarnAfter) {
        this.log(`⚠️⚠️ 警告：已经连续 ${this.unknownUsageStreak} 段拿不到 agy 的上下文用量，截断自检形同虚设；`
          + '请查 agy 是否还在发 usage_update（交接或补课被静默截掉也发现不了）');
      }
    } else {
      this.unknownUsageStreak = 0;
      if (!baselineFromLastProcess && expected >= this.config.truncationCheckMinTokens && ratio < this.config.truncationMinRatio) {
        throw new AgyProtocolError(`${label} 疑似被 agy 截断：估算 ${expected} token，上下文只涨了 ${delta}`, { code: 'AGY_PROMPT_TRUNCATED' });
      }
    }
    if (requireEndTurn && result.stopReason !== 'end_turn') {
      throw new AgyProtocolError(`${label} 收尾不对（stopReason=${result.stopReason}）`, { code: 'AGY_SEGMENT_INCOMPLETE' });
    }
    return sent;
  }
}

module.exports = { AgySegmentSender };
