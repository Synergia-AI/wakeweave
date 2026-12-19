// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { rewindForTurn } = require('./agy-rewind-client.js');

/*
 * agy-turn-attempt.js —— 一轮里「送 agy、判稿」那一段：先送前置资料、开工具门送本轮、收工具账、判这一稿，
 * 被拒就撤回重抽（阶段 3）、被丢就撤回交 API、超时软处理、出错交 API、通过就记下等 afterCommit 推游标
 * （从 agy-main-executor.js 原 _firstDraftInner 第 3、4 步拆出，行为不变）
 *
 * runAttempts(run)：run 是这一轮的 AgyTurnRun（agy-turn-run.js），也就是原来 _firstDraftInner 的局部变量挪成的状态对象。
 *   这一段会改它的 client（撤回时断开、接回）、toolTurn、deadlineAt（看到工具调用时放宽）、result、yieldRewound、redoReason。
 *   送 prompt、预检、撤回都经执行器的 _sendSegment、_precheck、rewindFn（测试和试车脚本会替换的钩子）。
 * 返回 { value }：这一轮就此结束，value 交回 ask()（null = 走 API）；返回 null：执行过引擎工具、稿子不能用（redoReason 已定），
 *   交给 _redoAfterTools。抛错由 AgyTurnRun 的 onError 处理（同原来的 catch）。
 * 本轮那一条被上游输入过滤拦下（send 返回 promptBlocked）→ failReason 'prompt-blocked'，走丢稿撤回那条路，不重抽。
 */

const { AgyAuthError } = require('../acp/agy-acp-client.js');
const { OUTPUT_STATION, OUTPUT_STATION_LABEL } = require('./agy-main-config.js');
const { looksLikeHeartbeatJson } = require('./agy-lanes.js');
const { withAgySideEffects } = require('../tools/agy-tool-turn.js');
const { WEB_TOOL_NAMES, WEB_TOOL_KINDS, usageForLog, stripProviderRetryLines } = require('./agy-turn-result.js');

// 让位、停机：和本轮收尾后那一处同一个中止路径
function throwIfAborted(run) {
  const { ex, input } = run;
  if (ex.lifecycle.signal.aborted) {
    ex._markDirtyOnly('interrupted');
    run.note({ outcome: 'interrupted', reason: 'during-rewind' });
    throw ex._interruptedError();
  }
  if (input.abortSignal?.aborted) {
    ex._markDirtyOnly('interrupted');
    run.note({ outcome: 'interrupted', reason: 'during-rewind' });
    const reason = input.abortSignal.reason?.stopReason || 'owner_returned';
    const error = new Error(`heartbeat stopped: ${reason}`);
    error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
    throw error;
  }
}

// 不重抽的撤回（稿子被丢、心跳让位）。小帮手工作期间引擎不能连着这扇窗，撤完不急着接回，下一轮续接
async function rewindOnce(run, why) {
  const { ex, sessionId } = run;
  const { rewindCfg } = run.composed;
  const { sentHeads } = run.sends;
  ex.log(`${why}，把这一轮从窗里撤回（${sentHeads.length} 条 prompt，不重抽）`);
  await ex._disposeClient('撤回');
  run.client = null;
  const rewindStartedAt = ex.now();
  const out = await rewindForTurn(() => ex.rewindFn({
    socketPath: rewindCfg.socketPath, sessionId, heads: sentHeads.slice(), timeoutMs: rewindCfg.timeoutMs,
  }));
  const rewindMs = Number.isFinite(Number(out.ms)) ? Number(out.ms) : ex.now() - rewindStartedAt;
  return { out, rewindMs };
}

async function runAttempts(run) {
  const { ex, input, rec, lane, hb, grp, imageBlocks, sessionId, startedAt, turnNo, prevDirty, toolDeadlineAt } = run;
  const { catchUp, snapshotDelta, dynamic, rewindCfg } = run.composed;
  const { prefaceTexts, promptText, sentHeads } = run.sends;
  // attempt 0 是第一稿；被拒、撤回成功、预算还够就 continue 重抽（最多 rewind.maxRedraws 次）
  for (let attempt = 0; ; attempt += 1) {
    run.toolTurn = null;
    for (let i = 0; i < prefaceTexts.length; i += 1) {
      const { result: ack } = await ex._sendSegment(run.client, sessionId, prefaceTexts[i], {
        label: `前置资料 ${i + 1}/${prefaceTexts.length}${attempt ? `（重抽第 ${attempt} 次）` : ''}`,
        timeoutMs: ex.config.turnTimeoutMs,
        turnContext: { kind: 'preface', segment: i + 1, segments: prefaceTexts.length },
        requireEndTurn: true,
        outerSignal: input.abortSignal || null,
        deadlineAt: run.deadlineAt,
      });
      ex.host?._logUsage?.(usageForLog(ack.usage), { purpose: 'agy-preface', provider: OUTPUT_STATION, stationLabel: OUTPUT_STATION_LABEL,
        model: ex._modelId(), ...(hb ? { heartbeatRuntime: hb } : {}) });
    }
    // W只在本轮这一条 prompt 在途期间开工具的门（交接段、前置资料段里不给调），收尾后关门并等在途调用落地
    if (ex.toolBridge) run.toolTurn = ex._openToolTurn(input, turnNo);
    let sent;
    try {
      rec.thoughtSent = true;
      const screen = run.screen?.nextAttempt();
      // 带图的轮：图跟着这一条送（重抽时原样重发；前置资料段不带图）
      sent = await ex._sendSegment(run.client, sessionId, promptText, {
        label: '本轮',
        images: imageBlocks,
        timeoutMs: ex.config.turnTimeoutMs,
        outerSignal: input.abortSignal || null,
        turnContext: { trustZone: input.context?.trustZone || null, causalIds: input.context?.causalIds || [] },
        deadlineAt: run.deadlineAt,
        // 被上游输入过滤拦下时不抛错，带 promptBlocked 回来，下面按丢稿处理（前置资料段被拦照旧抛出）
        blockedAsResult: true,
        // 思考归档仍保留全文，观察口独立保留这一稿的尾部。
        screen,
        onThought: (piece) => {
          rec.thought += String(piece || '');
          screen?.onThought(piece);
        },
        // 正文刚开始流或触发工具停顿时，对当前非空思考抢跑异步翻译，缩短发往私聊的等待时间。
        onChunk: (piece) => {
          if (typeof piece === 'string' && piece.trim()) ex.thoughtDelivery?.maybePretranslate?.(rec, lane);
        },
        onTool: () => {
          ex.thoughtDelivery?.maybePretranslate?.(rec, lane);
        },
        // 阶段 2：出现工具调用就换成带工具那一档的时限和预算
        toolTimeout: {
          timeoutMs: Math.max(ex.config.turnTimeoutMs, ex.config.toolTurnTimeoutMs),
          deadlineAt: () => toolDeadlineAt,
          onExtend: () => { run.deadlineAt = Math.max(run.deadlineAt, toolDeadlineAt); rec.toolTimeoutTier = true; },
        },
      });
    } finally {
      // 等工具收尾也算在整轮预算里（至少给 0：预算用完就立刻关门，在途的按「结果不明」记）
      if (run.toolTurn) await ex._closeToolTurn(run.toolTurn, Math.max(0, Math.min(ex.toolsConfig.callTimeoutMs, run.remaining())));
    }
    const result = sent.result;
    run.result = result;
    rec.stopReason = result.stopReason || null;
    run.cancelled = !sent.deadlineFired && result.stopReason === 'cancelled';
    rec.window = { used: result.contextUsed ?? null, size: result.contextSize ?? null };
    if (ex.lifecycle.signal.aborted) {
      ex._markDirtyOnly('interrupted');
      run.note({ outcome: 'interrupted', stopReason: result.stopReason });
      throw ex._interruptedError();
    }
    if (input.abortSignal?.aborted && !sent.deadlineFired) {
      const reason = input.abortSignal.reason?.stopReason || 'owner_returned';
      // 心跳让位：cancel 已确认干净收尾、撤回开着 → 把这一拍从窗里撤掉（窗保持干净、游标不动、不标脏），
      // 再照原语义抛 HEARTBEAT_YIELD（带副作用记账），heartbeat-runtime 的让位分支照常提交已准备好的稿
      if (hb && rewindCfg.enabled && (result.stopReason === 'cancelled' || result.stopReason === 'end_turn')) {
        const { out } = await rewindOnce(run, `心跳这一拍让位（${reason}）`);
        if (ex.lifecycle.signal.aborted) {
          ex._markDirtyOnly('interrupted');
          throw ex._interruptedError();
        }
        if (out.ok) {
          run.restoreBeforeTurn({ lastFallback: { at: new Date(ex.now()).toISOString(), reason: `heartbeat-yield:${reason}:rewound` } });
          run.yieldRewound = true;
          rec.outcome = 'heartbeat-yield-rewound';
          rec.reason = reason;
          run.note({ outcome: 'interrupted', stopReason: result.stopReason, rewound: true });
          const error = new Error(`heartbeat stopped: ${reason}`);
          error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
          throw error;
        }
        rec.rewindFailed = String(out.reason || 'unknown').slice(0, 160);
        ex.log(`心跳让位后撤回没成（${rec.rewindFailed}），照旧标脏`);
      }
      ex._markDirtyOnly('interrupted');
      run.note({ outcome: 'interrupted', stopReason: result.stopReason });
      const error = new Error(`heartbeat stopped: ${reason}`);
      error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
      throw error;
    }
    // 阶段 2（真机试车）：agy 自己重试上游时会把「⚠ API error (attempt N): …」当正文流出来，整行剥掉、记账，剩下的才是稿子
    const stripped = stripProviderRetryLines(result.text);
    if (stripped.removed.length) {
      rec.providerRetries = stripped.removed.length;
      rec.providerRetryNotes = stripped.removed.slice(0, 5).map((line) => line.slice(0, 200));
      ex.log(`agy 正文里有 ${stripped.removed.length} 行它自己的重试报错，已剥掉`);
    }
    const text = stripped.text.trim();
    // agy 自带工具这一轮的账：只数真正执行完成的；联网搜索/抓取完成过才算有网页证据
    const toolCalls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
    // W经 MCP 执行的引擎工具（ACP 里名字是 mcp_…）由 toolTurn 自己记账，这里不重复数
    const completedTools = toolCalls.filter((call) => call && call.status === 'completed' && !String(call.name || '').startsWith('mcp_'));
    const engineRun = ex._toolRunSummary(run.toolTurn);
    const webEvidence = engineRun.webEvidence || completedTools.some((call) => WEB_TOOL_NAMES.has(String(call.name || ''))
      || WEB_TOOL_KINDS.has(String(call.kind || '')));
    rec.tools = {
      agy: completedTools.map((call) => String(call.name || call.kind || 'unknown')),
      engine: engineRun.calls.map((call) => String(call.name || 'unknown')),
    };
    const deniedTools = (Array.isArray(result.permissionRequests) ? result.permissionRequests : []).filter((p) => p && p.decision !== 'allow').length
      + toolCalls.filter((call) => call && call.status === 'failed').length;
    let failReason = null;
    if (sent.budgetExceeded) failReason = 'turn-budget';
    else if (sent.deadlineFired) failReason = 'timeout';
    // agy 回的是输入拦截通知，不是稿子。不送预检（那句英文会被认成拒绝模板去撤回重抽，同一句重发只会再被拦）：
    // 定成丢稿，下面撤回这一轮、交给 API；撤回没开或没成就照旧标脏、交 API
    else if (sent.promptBlocked) failReason = 'prompt-blocked';
    else if (result.stopReason !== 'end_turn') failReason = `stop-reason:${result.stopReason}`;
    else if (!text) failReason = result.hint === 'auth' ? 'empty-auth-hint' : (deniedTools ? 'empty-tool-denied' : 'empty');
    let candidate = null;
    if (!failReason) {
      candidate = {
        text,
        finishReason: 'stop',
        toolCallsExecuted: completedTools.length + engineRun.toolCallsExecuted,
        webEvidence,
        toolSideEffects: engineRun.toolEffects.length > 0,
        toolEffects: engineRun.toolEffects,
        outputRoutes: [{ station: OUTPUT_STATION, stationLabel: OUTPUT_STATION_LABEL, model: ex._modelId() }],
      };
      const checked = await ex._precheck(candidate, input);
      if (!checked.ok) failReason = checked.reason;
      // 私聊稿整份是一个带心跳合约栏位的 JSON 对象 = 被窗里心跳交账的格式带偏了，按「稿被丢」处理
      else if (lane === 'dm' && looksLikeHeartbeatJson(text)) failReason = 'dm-heartbeat-json';
    }
    // 阶段 3：被判成拒绝（安全模板）、这一轮没经引擎工具产生副作用（只读的调过没关系）→ 撤回这一轮，原样重抽
    const rewindable = failReason === 'safety-template' && rewindCfg.enabled && engineRun.toolEffects.length === 0;
    ex.host?._logUsage?.(usageForLog(result.usage), {
      purpose: 'chat', provider: OUTPUT_STATION, stationLabel: OUTPUT_STATION_LABEL, model: ex._modelId(),
      trustZone: input.context?.trustZone || null, contextComponents: input.contextComponents || null,
      candidatePhase: rewindable ? 'agy-refused' : failReason ? 'agy-discarded' : null,
      ...(hb ? { heartbeatRuntime: hb } : {}),
    });
    if (rewindable) {
      const contextUsedNow = result.contextUsed !== null && result.contextUsed !== undefined && Number.isFinite(Number(result.contextUsed))
        ? Number(result.contextUsed) : null;
      rec.redraws.push({ attempt, at: ex.now(), text, thought: rec.thought, contextUsed: contextUsedNow });
      rec.thought = '';
      // 这一稿连同它调过的只读工具一起作废：后面出错时不拿它的工具结果去给 API 续写
      run.toolTurn = null;
      run.note({ outcome: 'refused', attempt, stopReason: result.stopReason });
      throwIfAborted(run);
      ex.log(`第 ${attempt + 1} 稿被判成安全拒绝（安全模板，${text.length} 字），把这一轮从窗里撤回（${sentHeads.length} 条 prompt）`);
      // 小帮手工作期间引擎不能连着这扇窗
      await ex._disposeClient('撤回');
      run.client = null;
      const rewindStartedAt = ex.now();
      const out = await rewindForTurn(() => ex.rewindFn({
        socketPath: rewindCfg.socketPath, sessionId, heads: sentHeads.slice(), timeoutMs: rewindCfg.timeoutMs,
      }));
      const rewindMs = Number.isFinite(Number(out.ms)) ? Number(out.ms) : ex.now() - rewindStartedAt;
      throwIfAborted(run);
      const fallbackAt = new Date(ex.now()).toISOString();
      if (out.ok) {
        const left = run.remaining();
        if (attempt < rewindCfg.maxRedraws && left >= rewindCfg.minBudgetMs) {
          ex.log(`撤回成功（撤掉 ${out.removed ?? '?'} 条，${rewindMs}ms），接回会话原样重抽第 ${attempt + 1} 次（整轮预算还剩 ${Math.round(left / 1000)} 秒）`);
          run.client = await run.bounded(ex._ensureClient(), ex.config.startTimeoutMs + 5000, '撤回后起 agy');
          const wantNow = ex._modelId();
          // 和 attach 一样认「模型不可用」——窗刚撤回干净，这一轮按被拒交 API，不标脏、不算 agy 失败
          try {
            await run.bounded(Promise.resolve().then(async () => run.client.resumeSession(sessionId, { modelId: wantNow, mcpServers: await ex._mcpServers(input) })),
              ex.config.requestTimeoutMs * 2 + 5000, '撤回后续接会话');
            ex.connection.attachedSessionId = sessionId;
            if (typeof run.client.availableModelIds === 'function') ex._noteAvailable(run.client.availableModelIds(sessionId));
            if (typeof run.client.currentModelId === 'function' && typeof run.client.setModel === 'function'
              && run.client.currentModelId(sessionId) !== wantNow) {
              await run.bounded(Promise.resolve().then(() => run.client.setModel(sessionId, wantNow)), ex.config.requestTimeoutMs + 5000, '撤回后切模型');
            }
          } catch (error) {
            if (!ex._isModelUnavailableError(error)) throw error;
            ex.connection.attachedSessionId = sessionId;
            ex._markModelUnavailable(wantNow, error);
            run.restoreBeforeTurn({ lastFallback: { at: fallbackAt, reason: 'safety-template:rewound:model-unavailable' } });
            rec.outcome = 'agy-refused-api';
            rec.reason = 'safety-template';
            rec.elapsedMs = ex.now() - startedAt;
            ex.lastRedraw = { at: fallbackAt, attempts: rec.redraws.length, outcome: rec.outcome };
            ex.log(`撤回后接回会话时 ${wantNow} 不可用（${ex._modelBlockedDetail()}），窗已撤回干净，这一轮交给 API`);
            run.note({ outcome: 'fallback', reason: 'safety-template:rewound:model-unavailable', attempts: rec.redraws.length });
            return { value: null };
          }
          ex._markModelAvailable(wantNow);
          rec.model = wantNow;
          throwIfAborted(run);
          run.note({ outcome: 'redraw', attempt: attempt + 1 });
          continue;
        }
        // 次数用完或预算不够：这扇窗现在和这一轮开始前一样干净 → 不标脏、游标和用量都不动，这一轮交给 API。
        // 拒绝不是 agy 坏了：不调 _fallback、不加 consecutiveFailures
        run.restoreBeforeTurn({ lastFallback: { at: fallbackAt, reason: 'safety-template:rewound' } });
        rec.outcome = 'agy-refused-api';
        rec.reason = 'safety-template';
        rec.elapsedMs = ex.now() - startedAt;
        ex.lastRedraw = { at: fallbackAt, attempts: rec.redraws.length, outcome: rec.outcome };
        ex.log(`连续 ${rec.redraws.length} 稿被拒（${attempt < rewindCfg.maxRedraws ? `整轮预算只剩 ${Math.round(left / 1000)} 秒` : '重抽次数用完'}），`
          + '窗已撤回干净，这一轮交给 API');
        run.note({ outcome: 'fallback', reason: 'safety-template:rewound', attempts: rec.redraws.length });
        return { value: null };
      }
      // 撤回失败：窗里还留着那条拒绝 → 必换的脏（不在 DEFERRABLE_DIRTY 里），这一轮交给 API；同样不算 agy 失败
      const failedWhy = String(out.reason || 'unknown').slice(0, 160);
      ex._save({ dirty: true, dirtyReason: 'refusal-in-window', lastFallback: { at: fallbackAt, reason: `rewind-failed:${failedWhy}` } });
      rec.outcome = 'agy-refused-api';
      rec.reason = `rewind-failed:${failedWhy}`;
      rec.elapsedMs = ex.now() - startedAt;
      ex.lastRedraw = { at: fallbackAt, attempts: rec.redraws.length, outcome: `rewind-failed:${failedWhy}` };
      ex.log(`撤回失败（${failedWhy}），窗里留着那条拒绝，已标脏（下一轮换窗）；这一轮交给 API`);
      run.note({ outcome: 'fallback', reason: rec.reason, attempts: rec.redraws.length });
      return { value: null };
    }
    // 这一稿被丢（合约不合格、要续写、空稿、私聊稿像心跳 JSON……）、agy 干净收尾、没经引擎工具产生副作用、
    // 撤回开着 → 把这一轮从窗里撤干净（不重抽），交给 API。撤回成功：不标脏、游标不动、不算 agy 失败，只记一个被丢稿的数；
    // 撤回失败：照旧（标脏、算失败）。三条车道都一样。
    // 群聊批：超时（含整轮预算）但 cancel 已确认干净收尾、没经引擎工具产生副作用 → 也撤回这一轮（不重抽），
    // 窗回到这一批之前；撤回没开或没成，下面照软超时那样留着窗（撤回没成的除外，那就标脏）。
    const groupTimeoutRewindable = grp && (failReason === 'timeout' || failReason === 'turn-budget')
      && (result.stopReason === 'cancelled' || result.stopReason === 'end_turn')
      && rewindCfg.enabled && engineRun.toolEffects.length === 0 && !ex.lifecycle.signal.aborted;
    const discardRewindable = (Boolean(failReason) && failReason !== 'safety-template' && failReason !== 'empty-auth-hint'
      && rewindCfg.enabled && result.stopReason === 'end_turn' && !sent.deadlineFired && engineRun.toolEffects.length === 0)
      || groupTimeoutRewindable;
    if (discardRewindable) {
      run.note({ outcome: 'discarded', reason: failReason, attempt });
      throwIfAborted(run);
      const { out, rewindMs } = await rewindOnce(run, `这一稿不能用（${failReason}）`);
      throwIfAborted(run);
      if (out.ok) {
        run.restoreBeforeTurn({ lastFallback: { at: new Date(ex.now()).toISOString(), reason: `discarded:${failReason}:rewound`.slice(0, 200) } });
        ex.pending = null;
        ex.discardedDrafts += 1;
        if (lane !== 'dm' && ex.lanes[lane]) ex.lanes[lane].discarded += 1;
        rec.outcome = 'agy-discarded-api';
        rec.reason = failReason;
        rec.elapsedMs = ex.now() - startedAt;
        run.toolTurn = null;
        ex.log(`撤回成功（撤掉 ${out.removed ?? '?'} 条，${rewindMs}ms），窗回到这一轮之前；这一轮交给 API（${failReason}）`);
        run.note({ outcome: 'fallback', reason: `discarded:${failReason}:rewound` });
        return { value: null };
      }
      rec.rewindFailed = String(out.reason || 'unknown').slice(0, 160);
      ex.log(`撤回失败（${rec.rewindFailed}），窗里留着这一稿，照旧标脏`);
    }
    // 阶段 2：超时但 cancel 已确认干净收尾（agy 回了 cancelled / end_turn）、这一轮没经工具桥执行过引擎工具 →
    // 窗不作废：游标推到这一轮之前（补课和资料 agy 已经收到了），记下「草稿没被采用」，下一轮补课时说明；这一轮走 API。
    const softTimeout = (failReason === 'timeout' || failReason === 'turn-budget')
      && (result.stopReason === 'cancelled' || result.stopReason === 'end_turn')
      && !engineRun.calls.length && !ex.lifecycle.signal.aborted && !(grp && rec.rewindFailed);
    if (softTimeout) {
      run.fallback(failReason, null, {
        keepWindow: {
          cursor: { ...catchUp.newCursor, snapshotBlockHashes: snapshotDelta.hashes, snapshotContentSha256: snapshotDelta.contentSha256,
            windowSha256: ex.state.cursor ? ex.state.cursor.windowSha256 : null },
          lastDynamicHashes: dynamic.hashes,
          lastContextUsed: Number.isFinite(Number(result.contextUsed)) && result.contextUsed !== null ? Number(result.contextUsed) : ex.state.lastContextUsed,
          dirty: prevDirty.dirty,
          dirtyReason: prevDirty.reason,
          abandonedDraft: { at: new Date(ex.now()).toISOString(), reason: failReason, ...(hb ? { lane: 'heartbeat' } : grp ? { lane: 'group' } : {}) },
        },
      });
      rec.outcome = 'agy-rejected-api-rewrite';
      rec.reason = `${failReason}:window-kept`;
      run.note({ outcome: 'fallback', reason: rec.reason, stopReason: result.stopReason, engineToolCalls: 0 });
      return { value: null };
    }
    if (failReason) {
      if (failReason === 'empty-auth-hint') {
        throw new AgyAuthError('agy 回了空文字，stderr 像是认证问题', { code: 'AGY_AUTH' });
      }
      run.fallback(failReason, null);
      rec.outcome = engineRun.calls.length ? 'agy-tools-api-continue' : 'agy-rejected-api-rewrite';
      rec.reason = failReason;
      run.note({ outcome: 'fallback', reason: failReason, stopReason: result.stopReason, engineToolCalls: engineRun.calls.length });
      if (!engineRun.calls.length) return { value: null };
      run.redoReason = failReason; // 执行过引擎工具：不整轮重做，出了 try 交给 _redoAfterTools
    }

    if (!run.redoReason) {
      // 4. 通过：记下这一轮要推的游标，等 ask() 写完历史
      const token = { executorTurn: turnNo };
      ex.pending = {
        token,
        // 游标里的窗口指纹照抄「这扇窗实际装着的」那份，只有换窗才更新
        cursor: { ...catchUp.newCursor, snapshotBlockHashes: snapshotDelta.hashes, snapshotContentSha256: snapshotDelta.contentSha256,
          windowSha256: ex.state.cursor ? ex.state.cursor.windowSha256 : null },
        dynamicHashes: dynamic.hashes,
        contextUsed: Number.isFinite(Number(result.contextUsed)) ? Number(result.contextUsed) : null,
        previousContextUsed: ex.state.lastContextUsed,
        causalIds: Array.isArray(input.context?.causalIds) ? input.context.causalIds.slice() : [],
        userText: input.userTextForHistory,
        prevDirty,
        lane,
        ...(hb ? { runId: String(hb.runId || '') } : {}),
        // 稿子过了预检、ask 后面却没用它（「说查了却没查」的重写换掉了）时，discardAcceptedDraft 靠这些
        // 把这一轮从窗里撤回、放回这一轮开始前的状态
        discard: {
          sessionId,
          heads: sentHeads.slice(),
          sideEffects: engineRun.toolEffects.length > 0,
          before: run.beforeTurn(),
        },
        ...(grp ? { chatId: String(input.context?.chatId || '') } : {}),
      };
      if (typeof input.onContent === 'function') {
        try { input.onContent(text); } catch (_) { /* 流式观察面 */ }
      }
      rec.outcome = attempt ? 'agy-redraw-accepted' : 'agy-accepted';
      rec.elapsedMs = ex.now() - startedAt;
      if (attempt) ex.lastRedraw = { at: new Date(ex.now()).toISOString(), attempts: rec.redraws.length, outcome: rec.outcome };
      run.note({ outcome: 'accepted', stopReason: result.stopReason, contextUsed: ex.pending.contextUsed, catchUpRounds: catchUp.roundCount, ...(attempt ? { redraws: attempt } : {}) });
      ex.log(`${attempt ? `撤回重抽第 ${attempt} 次后通过` : '第一稿通过'} ${text.length} 字（补课 ${catchUp.roundCount} 轮，卡更新 ${snapshotDelta.mode}，动态块 ${dynamic.sent.length} 块`
        + `${engineRun.calls.length ? `，引擎工具 ${engineRun.calls.length} 次` : ''}）用时 ${ex.now() - startedAt}ms`);
      return { value: withAgySideEffects({ ...candidate, agyTurn: token }, run.toolTurn ? run.toolTurn.sideEffectResults : null) };
    }
    // 走到这里只有一种情况：执行过引擎工具、稿子不能用（redoReason 已定），出循环交给 _redoAfterTools
    break;
  } // for attempt
  // 原来这里 break 出 try：返回 null，由 AgyTurnRun 交给 _redoAfterTools
  return null;
}

module.exports = { runAttempts, throwIfAborted, rewindOnce };
