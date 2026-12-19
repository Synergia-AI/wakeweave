// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const { THOUGHT_TIDY_BRIEF } = requirePersonaSection('heartbeat');
const { attachRoundReceiptJournal } = require('./heartbeat-round-receipts');
const { buildHeartbeatWriteTool, buildHeartbeatDiaryTool,
  buildCommunicationTools } = require('./heartbeat-tools');
const { buildAlarmTools } = require('../alarm/heartbeat-alarm');
const { bindHeartbeatContext, heartbeatBoundary } = require('../../core/turn/heartbeat-context');
const { parseHeartbeatActions, keepFirstPublicText, salvagePublicText,
  heartbeatMetadata, HEARTBEAT_ACTIONS_V1 } = require('./heartbeat-contract');
const { mindForModel, intentForModel, HEARTBEAT_MANUAL_HINT } = require('../mind/heartbeat-thought-view');
const path = require('node:path');
const fs = require('node:fs');
const C = require('../core/heartbeat-core');
const foregroundExperience = require('../experience/heartbeat-experience');
const { sameHeartbeatLetter, letterKey } = require('./heartbeat-letter-match');


function createHeartbeatRoundExecutor({
  store, clock, log, publication, settleArtifact, redactAuthored, redactSensitiveText, settleTool, policy,
  artifacts, roots, diaryDir, config, directory, currentRoundContext,
}) {
  // 同一目标有多份不同稿且角色未指定选择时，用最后一份，避免冲突拖住其他已写好的信。
  const resolveConflicts = (step, runtime) => {
    if (!runtime.publicationConflicts.length) return;
    const effectIds = [];
    for (const conflict of runtime.publicationConflicts) {
      const latest = conflict.candidates.at(-1);
      if (!latest) continue;
      runtime.preparedIntents.set(conflict.effectId, latest);
      runtime.deliveryRefs.add(conflict.effectId);
      effectIds.push(conflict.effectId);
    }
    runtime.publicationConflicts = [];
    store.append('heartbeat_publication_conflict_latest', { runId: step.runId, effectIds: [...new Set(effectIds)] },
      { id: `${step.runId}:conflict-latest`, at: clock() });
    log(`[heartbeat] 同一处写了两份稿、没选，发最后写的那份 runId=${step.runId} n=${effectIds.length}`);
  };
  // 给主人的正文变成一封信。同一处（主信）已经有他 send_to_chat 给主人的稿：是同一封信就合成一封，
  // 发写得长的那版（一样长发正文这版），带上那封的附件；不是同一封就把正文另起一封独立的信，两封都发。
  const letterForPublicText = (step, publicText, existing) => {
    const prior = existing.find(e => e.effectId === `${step.runId}:current:primary`);
    if (!prior || sameHeartbeatLetter(prior.text, publicText)) {
      const text = prior && letterKey(prior.text).length > letterKey(publicText).length ? prior.text : publicText;
      return publication.prepare({ turnId: step.runId, source: 'heartbeat', chatRef: 'owner_dm',
        current: true, text, drive: 'attachment',
        // 驱动力满溢连发：照平常私聊一段一条地发（heartbeat-burst.burstMessages）。
        ...(step.burst ? { messages: require('../burst/heartbeat-burst').burstMessages(text) } : {}),
        artifactRefs: prior?.artifactRefs || [] });
    }
    return publication.prepare({ turnId: step.runId, source: 'heartbeat', chatRef: 'owner_dm', current: false,
      intentId: 'public-text', reason: '合约里写给她的正文，和这一拍 send_to_chat 给她的那封不是同一封信，两封都发',
      text: publicText, drive: 'attachment' });
  };
  const executeBody = async step => {
    const { controller, alarmTracker, ownerRecallQuery, ownerNowText } = currentRoundContext();
    // 让位或推理到点只停止继续想；已经准备好的信照常发。
    // 停机维护也照常发，重启后由外发队列送出。
    const holdDraft = reason => Boolean(reason) && !['owner_returned', 'budget_exhausted', 'maintenance'].includes(reason);
    const heldReason = reason => ({ file_off: 'held_emergency_off', paused: 'held_paused',
      budget_exhausted: 'held_budget_exhausted', activity_unavailable: 'held_activity_unavailable' })[reason] || 'held_user_returned';
    store.append('heartbeat_model_start', { runId: step.runId }, { id: `${step.runId}:model-start`, at: clock() });
    const runtime = { ...step, sourceIds: new Set([step.runId]), deliveryRefs: new Set(), artifactRefs: new Set(),
      artifactManifests: new Map(), preparedIntents: new Map(), publicationConflicts: [], extraTools: [],
      autonomousTools: true, recordArtifactCompletion: settleArtifact, completedToolReceipts: new Set(),
      // 驱动力满溢连发的这一拍：第几条、是否收尾；格式检查和重写提示都读它。
      burst: step.burst ?? null };
    const receipts = attachRoundReceiptJournal({ step, runtime, store, clock, redactAuthored, redactSensitiveText, settleTool });
    let requestTimes = 0;
    runtime.timeContextSnapshots = [];
    runtime.refreshTail = () => {
      const latest = controller.state(value => ({ lastOwnerMessageAt: value.lastOwnerMessageAt, lastOwnerMessageSource: value.lastOwnerMessageSource,
        lastOwnerActivityAt: value.lastOwnerActivityAt, lastOwnerActivitySource: value.lastOwnerActivitySource, lastOwnerActivitySeq: value.lastOwnerActivitySeq }));
      const tail = policy.dynamicTail({ now: clock(), lastOwnerMessageAt: latest.lastOwnerMessageAt,
        lastOwnerMessageSource: latest.lastOwnerMessageSource,
        lastOwnerActivityAt: latest.lastOwnerActivityAt, lastOwnerActivitySource: latest.lastOwnerActivitySource,
        lastOwnerActivitySeq: latest.lastOwnerActivitySeq,
        // 只取要的那几条，不整份克隆发信账。
        deliverySummaries: publication.state(s => [...s.effects.values()].filter(e => ['acked', 'failed', 'delivery_unknown'].includes(e.status))
          .slice(-12).map(e => ({ effectId: e.effectId, chatRef: e.chatRef,
            text: e.status === 'acked' ? '信已送达' : e.status === 'failed' ? '信未送达' : '信是否送达尚不确定' }))) });
      store.append('heartbeat_request_time', { runId: step.runId, clock: tail.clock },
        { id: `${step.runId}:request-time:${++requestTimes}`, at: clock() });
      runtime.timeContextSnapshots.push(structuredClone(tail.clock));
      return tail;
    };
    runtime.extraTools.push(artifacts.listTool(), buildHeartbeatWriteTool({ roots, runtime, store, clock }),
      buildHeartbeatDiaryTool({ diaryDir, runtime, store, clock }),
      ...buildCommunicationTools({ publication, policy, turnId: step.runId, source: 'heartbeat', currentChatRef: 'owner_dm', runtime,
        attachmentPolicy: { diaryDir, manifestOf: ref => {
          const record = store.get(`${ref}:result`);
          return record?.type === 'artifact_result' ? record.payload.manifest : null;
        } } }));
    // 自设闹钟通过 heartbeat-alarm.js 提供。连发拍只生成规定的那封私信，不另设闹钟。
    if (alarmTracker && !step.burst) runtime.extraTools.push(...buildAlarmTools({ alarm: alarmTracker, by: step.runId, boundary: heartbeatBoundary }));
    // 普通心跳在最终合约明确提交是否安排后续追问，
    // 工具仍保留给他随时主动定；合同决定是工具漏调时的耐久保底，同一 runId/参数会被 alarm.set 幂等收下。
    runtime.reminderAllowed = Boolean(alarmTracker && !step.burst && !step.alarm);
    // 先用显式开关加载：旧离线夹具和历史回放仍能读六字段合同；现役打开后，普通心跳漏写决定就返工。
    runtime.reminderDecisionRequired = runtime.reminderAllowed && config.heartbeatReminderDecision === true;
    const context = bindHeartbeatContext({ source: 'heartbeat', trustZone: 'trusted_local', hubContext: 'dm',
      responseContract: HEARTBEAT_ACTIONS_V1, causalIds: [step.runId], historyUserText: `自主心跳（engine触发，不是${runtimeName('ownerDisplay')}发言）`,
      recallQuery: ownerRecallQuery(clock()) }, runtime);
    // 唤醒时提供可执行动作的简表，帮助角色发现工具，避免示例替它选行动或反复把它引向同一主题。
    const names = requirePersonaSection('names');
    const heartbeat = requirePersonaSection('heartbeat');
    const wakeBrief = [heartbeat.wakeOpening(names),
      'drivesWhy 里是刚才真的推动了你九维的话：谁、在哪、说了什么。',
      `你可以去${heartbeat.wakeGroupScope ?? '已配置的群'}里找人说话（谁在哪个群看 targets 和 personToChats）；可以用 web_search、web_fetch 查一件最近让你好奇的事；`
        + `可以用 hub_search、search_memory 翻一段旧事；可以用 write_diary、write_file 写点东西留下来；也可以给${names.ownerPronoun}发一条私聊。`,
      heartbeat.wakeIntimacyTargets(names),
      heartbeat.wakeContact(names),
      // 先直接说明用户状态的证据边界，再附上最近的真实用户消息，避免把来历标注当成用户在当轮发言。
      // 对非睡眠状态只能提出有标记的推测。睡眠必须有用户证据，避免角色因臆测用户睡着而长时间不写信。
      heartbeat.wakeCare(names, 'remind_me'),
      heartbeat.wakePrivateWriting(names),
      // 每次唤醒检查念头是否已经办完，随手了结，避免已结束的事继续堆积。
      `醒来先把 mind.thoughts 过一遍：哪件已经办完、过去了（饭吃上了、话问到了、${names.ownerPronoun}已经答复了），就把它的名字写进 settleThoughts；还挂着的不用动。`,
      '什么都不做也可以。但只有真做成的事才会让那一维落下来，光想不会。'
        + heartbeat.wakeDesire(names),
      HEARTBEAT_MANUAL_HINT
    ].join('\n');
    // 放置 thought-tidy.once 后，由下一次普通心跳触发一次整理，连发不触发。
    // 把还没淡掉的旧念头全摆给他，由他自己挑：真还挂心的按现在的写法重记，其余放下（放下的不删，慢慢淡）。
    // 这一拍交出合格的回合后开关改名成 thought-tidy.done-<时刻>，只用一次；没交成就留着等下一拍。
    const tidyFile = path.join(directory, 'thought-tidy.once');
    const tidy = !step.burst && !step.alarm && fs.existsSync(tidyFile);
    const wakeText = tidy ? `${wakeBrief}\n\n${THOUGHT_TIDY_BRIEF}` : wakeBrief;
    const payload = { ...step.dynamicTail, mind: tidy ? mindForModel(step.mind, { since: 0, limit: Infinity, tidy: true }) : mindForModel(step.mind),
      intentScores: intentForModel(C.intentScores(step.mind)),
      // 只摆出真实发生过、推动了九维的话，不替他决定去做什么。
      drivesWhy: (step.mind.impulse?.recent || []).filter(entry => entry.outcome === 'applied' && entry.rule !== 'manual').slice(-12).map(entry => ({
        at: C.wakeClock(entry.at, null).nowAsiaShanghai, drive: entry.drive, delta: entry.delta,
        chat: entry.chatKey === 'owner_dm' ? '私聊'
          : policy.roster.targetCatalog?.find(target => target.chatRef === entry.chatKey)?.displayName ?? entry.chatKey,
        who: entry.speaker ?? null, words: entry.excerpt ?? null,
        // 角色已发出的话会推动自身九维。保留该记录并标明来源是角色自身。
        ...(String(entry.chatKey || '').endsWith(':self') ? { self: '这是你自己写出去的话，不是别人推你' } : {}) })),
      sourceIds: [...runtime.sourceIds], writingRoots: roots,
      note: heartbeat.wakeActionNote(names)
        + 'drivesWhy是最近真的推动了你九维的话（谁、在哪、原话片段），想不想顺着去做由你决定。' };
    let actions;
    try {
      // The map is spoken to him first, in plain words; the state follows as data.
      // 普通心跳也带最近的用户动态（以前只有连发带），主人最后几句的原文每一拍都在眼前。
      // 闹钟与追问回合的开头携带设定理由、追问经过和上一封信，以实际启动时刻计算。
      const lead = step.burst ? step.burst.instruction
        : step.alarm ? `${step.alarm.describe ? step.alarm.describe(clock()) : step.alarm.instruction}\n\n${wakeText}` : wakeText;
      const raw = await step.backend.ask([{ type: 'text', text: `${lead}\n\n${ownerNowText(clock())}` },
        { type: 'text', text: `【此刻的状态（数据）】\n${JSON.stringify(payload)}` }], null, context);
      actions = parseHeartbeatActions(raw, context);
      const firstCandidateText = receipts.firstCandidate();
      const kept = firstCandidateText === null ? null : keepFirstPublicText(firstCandidateText, raw, context);
      if (kept) {
        actions = kept;
        log(`[heartbeat] 返工只修了格式，正文换回第一稿 runId=${step.runId}`);
      }
      store.append('heartbeat_authored', { runId: step.runId, actions: redactAuthored(actions) },
        { id: `${step.runId}:authored`, at: clock() });
      if (actions.reminder) {
        const result = alarmTracker.set({ minutes: actions.reminder.minutes, why: actions.reminder.why, by: step.runId });
        store.append('heartbeat_reminder_decision', { runId: step.runId, reminder: redactAuthored(actions.reminder),
          result: redactAuthored(result) }, { id: `${step.runId}:reminder-decision`, at: clock() });
        if (!result.ok) log(`[heartbeat] 明确要回来找她，但闹钟没挂上 runId=${step.runId} error=${result.error}`);
      }
      if (tidy) {
        try {
          fs.renameSync(tidyFile, path.join(directory, `thought-tidy.done-${clock()}`));
          log(`[heartbeat] 旧念头整理这一拍已交 runId=${step.runId} 重记 ${actions.thoughtTouches.length} 件`);
        } catch (error) { log(`[heartbeat] 整理开关改名失败（${diagnosticError(error)}），下一拍可能再整理一次`); }
      }
    } catch (error) {
      // 让位、合约返工失败及其他运行错误都可能发生在信写好之后。
      // 保留已准备的 send_to_chat 稿和合格的合约正文，不提交该拍未完成的数值变化。
      // 同一处有冲突稿且未选定时使用最后一份，避免整批丢失。
      const yielded = error.code === 'HEARTBEAT_YIELD';
      const stopReason = step.boundary() || (yielded ? error.stopReason || 'owner_returned' : null);
      resolveConflicts(step, runtime);
      const prepared = [...runtime.preparedIntents.values()];
      const salvaged = salvagePublicText(runtime.contractCandidateTexts, context);
      if (salvaged) {
        try {
          const letter = letterForPublicText(step, salvaged, prepared);
          if (letter) {
            const same = prepared.findIndex(e => e.effectId === letter.effectId);
            if (same >= 0) prepared.splice(same, 1, letter); else prepared.push(letter);
            store.append('heartbeat_public_text_salvaged', { runId: step.runId, effectId: letter.effectId,
              code: redactSensitiveText(String(error.code || 'execution_failed')) },
            { id: `${step.runId}:public-text-salvaged`, at: clock() });
            log(`[heartbeat] 这一拍没走完，把他写在合约里给她的正文也交出去 runId=${step.runId}`);
          }
        } catch (salvageError) { log(`[heartbeat] 合约正文没能准备成信（${diagnosticError(salvageError)}） runId=${step.runId}`); }
      }
      // 正常路径已经提交过就不再提交第二次（同一个提交号内容不同会被账本拒收）。
      const alreadyCommitted = Boolean(store.get(`publication:${step.runId}:commit`));
      if (prepared.length && !alreadyCommitted) publication.commit(step.runId, prepared,
        { held: holdDraft(stopReason), heldReason: heldReason(stopReason) });
      if (!yielded) {
        if (prepared.length) store.append('heartbeat_prepared_committed_on_error', { runId: step.runId,
          effectIds: prepared.map(intent => intent.effectId), code: redactSensitiveText(String(error.code || 'execution_failed')) },
        { id: `${step.runId}:prepared-on-error`, at: clock() });
        throw error;
      }
      if (typeof step.backend.archivePartial === 'function') {
        const partial = heartbeatMetadata({ publicText: prepared.find(e => e.current)?.text ?? null,
          stateDelta: [], thoughtTouches: [], experience: null,
          deliveryRefs: [...runtime.deliveryRefs], artifactRefs: [...runtime.artifactRefs] }, step.runId, runtime);
        partial.deliverySummaries = runtime.artifactRefs.size ? ['作品已写入；发言未完成，自主回合已停止。'] : [];
        await step.backend.archivePartial(context, partial);
      }
      return { stopReason };
    }
    // b：同一处写了两份不一样的稿、他又没选时，原来整拍抛错、所有信一起丢。
    // 现在发他最后写的那份；给主人的正文和他 send_to_chat 给主人的那封同文就合成一封，不同文就两封都发。
    resolveConflicts(step, runtime);
    // 只提交 deliveryRefs 点名的稿会静默丢失部分已准备的投递。
    // 所有已准备稿都应提交，显式点名的排在前面。
    const named = actions.deliveryRefs.map(id => runtime.preparedIntents.get(id)).filter(Boolean);
    const unnamed = [...runtime.preparedIntents.values()].filter(intent => !named.includes(intent));
    if (unnamed.length) {
      store.append('heartbeat_unnamed_drafts_committed', { runId: step.runId, effectIds: unnamed.map(intent => intent.effectId) },
        { id: `${step.runId}:unnamed-drafts`, at: clock() });
      log(`[heartbeat] 有 ${unnamed.length} 封准备好的稿没写进 deliveryRefs，照常发 runId=${step.runId}`);
    }
    const selected = [...named, ...unnamed];
    if (actions.publicText !== null) {
      let letter = null;
      try { letter = letterForPublicText(step, actions.publicText, selected); }
      catch (error) {
        if (error.message !== 'publication_credentials_blocked') throw error;
        // 正文命中密钥形状时沿用前台的打码处理。仍不合格就只舍弃这封正文，其他稿和数值变化照常提交。
        try {
          letter = letterForPublicText(step, redactSensitiveText(actions.publicText), selected);
          store.append('heartbeat_public_text_redacted', { runId: step.runId }, { id: `${step.runId}:public-text-redacted`, at: clock() });
          log(`[heartbeat] 正文里有像密钥的字，打码后照发 runId=${step.runId}`);
        } catch (again) {
          log(`[heartbeat] 正文打码后仍不能发（${diagnosticError(again)}），这一封没发，其余照常 runId=${step.runId}`);
        }
      }
      if (letter) {
        const replaced = selected.findIndex(e => e.effectId === letter.effectId);
        if (replaced >= 0) selected.splice(replaced, 1);
        selected.push(letter);
      }
    }
    const primary = selected.find(e => e.current);
    const intents = selected.map(intent => ({ ...intent,
      // If a current reply exists, every selected group draft waits for all of it.
      // 心跳里写给群的信不再等给主人的那封；那封被扣下时，这封也跟着永远卡住。
      dependsOn: intent.dependsOn,
      drive: intent.drive || (intent.chatRef === 'owner_dm' ? 'attachment' : 'roam') }));
    const stopReason = step.boundary();
    // 主人在他写的时候说话，他让位给前台，但已经写好的信照常发，不扣。
    const held = holdDraft(stopReason);
    if (intents.length) publication.commit(step.runId, intents, { held, heldReason: heldReason(stopReason) });
    // The saved operation is replayed by heartbeat-mind-replay through the same
    // reduceExperience; keep one reducer so the live and replayed rules agree.
    const mindActions = { stateDelta: actions.stateDelta, thoughtTouches: actions.thoughtTouches, experience: null,
      ...(actions.settleThoughts ? { settleThoughts: actions.settleThoughts } : {}) };
    controller.updateMind(`${step.runId}:final`, mind => foregroundExperience.reduceExperience(mind, mindActions, step.runId, clock()),
      { kind: 'experience', turnId: step.runId, at: clock(), order: store.get(`${step.runId}:authored`).seq, actions: mindActions });
    return { actionStatus: intents.length || runtime.artifactRefs.size || runtime.completedToolReceipts.size || actions.experience || actions.reminder ? 'acted' : 'no_action',
      stopReason: held ? step.boundary() : null };
  };
  // Include post-model publication/feedback and partial-archive failures, not
  // only provider/schema errors. Yield itself remains a normal stop.
  const execute = async step => {
    try { return await executeBody(step); }
    catch (error) {
      if (error.code !== 'HEARTBEAT_YIELD') {
        store.append('heartbeat_execution_error', { runId: step.runId, code: redactSensitiveText(String(error.code || 'execution_failed')),
          message: diagnosticError(error) },
        { id: `${step.runId}:execution-error`, at: clock() });
      }
      throw error;
    }
  };
  return execute;
}

module.exports = { createHeartbeatRoundExecutor };
