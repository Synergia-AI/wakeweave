// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { redactSensitiveText } = require('../../safety/safety.cjs');
const fs = require('node:fs');
const { createPublicationCredentialGuard, rejectCredentials } = require('../policy/heartbeat-credentials');
const { effectiveGroupGate } = require('../policy/heartbeat-group-gate');
const path = require('node:path');
const impulseModule = require('../policy/heartbeat-impulse');
const { HeartbeatStore } = require('../core/heartbeat-store');
const { HeartbeatPolicy } = require('../policy/heartbeat-policy');
const C = require('../core/heartbeat-core');
const toolEvidenceModule = require('../../tools/heartbeat-tool-evidence');
const { createArtifactRegistry } = require('../round/heartbeat-artifact-registry');
const { resolveArtifact } = require('../round/heartbeat-artifacts');
const { HeartbeatPublication } = require('../publication/heartbeat-publication');
const { HeartbeatController } = require('./heartbeat-controller');
const { createAlarmTracker } = require('../alarm/heartbeat-alarm');
const { captureLoadedHeartbeatVersion } = require('./heartbeat-loaded-version');
const { createHeartbeatDiagnostics } = require('./heartbeat-diagnostics');
const { createHeartbeatControl } = require('./heartbeat-control');
const { buildHeartbeatWriteTool, buildHeartbeatDiaryTool,
  buildCommunicationTools } = require('../round/heartbeat-tools');
const { createForegroundCommunication } = require('../round/heartbeat-foreground');
const foregroundExperience = require('../experience/heartbeat-experience');
const heartbeatContext = require('../../core/turn/heartbeat-context');
const heartbeatContract = require('../round/heartbeat-contract');
const mindReplay = require('../mind/heartbeat-mind-replay');
const toolRecovery = require('../round/heartbeat-tool-recovery');
const { THOUGHT_GUIDE_SINCE } = require('../mind/heartbeat-thought-view');
const { ToolResultLedger } = require('../../tools/tool-result-ledger');
const { attachRoundReceiptJournal } = require('../round/heartbeat-round-receipts');
const { createDeliveryFeedback } = require('../policy/heartbeat-delivery-feedback');
const { createHeartbeatRoundExecutor } = require('../round/heartbeat-round-executor');
const { recoverHeartbeatReceipts } = require('../round/heartbeat-receipt-recovery');
const { createOwnerPresence } = require('../policy/heartbeat-owner-presence');
const { sameHeartbeatLetter } = require('../round/heartbeat-letter-match');

function redactDiagnostic(value) {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(redactDiagnostic);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDiagnostic(item)]));
  return value;
}

function createHeartbeatRuntime({ engine, config, baseDir, clock = Date.now, monotonicClock = undefined, activitySource = null, credentialSources = () => [config], log = () => {} }) {
  const ownerIds = config.privateUserIds || [];
  if (!ownerIds.length || !config.diaryDir) throw new Error('心跳需要既有owner和笔记目录配置');
  const credentials = createPublicationCredentialGuard({ sources: credentialSources });
  const rejectCredentials = credentials.reject;
  const redactSensitiveText = credentials.redact;
  const redactAuthored = value => {
    if (typeof value === 'string') return credentials.redact(value);
    if (Array.isArray(value)) return value.map(redactAuthored);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactAuthored(item)]));
    return value;
  };
  const directory = path.resolve(config.heartbeatDirectory || path.join(baseDir, '.heartbeat'));
  // 用户和角色可手动编辑冲击表。保存后热加载，遇到无效修改时沿用最后一份有效表。
  const impulseTableFile = path.resolve(config.heartbeatImpulseTable || impulseModule.DEFAULT_TABLE);
  let impulseCache = { mtimeMs: -1, table: null };
  const impulseTable = () => {
    const { mtimeMs } = fs.statSync(impulseTableFile);
    if (mtimeMs !== impulseCache.mtimeMs) {
      try { impulseCache = { mtimeMs, table: impulseModule.loadImpulseTable(impulseTableFile) }; }
      catch (error) {
        if (!impulseCache.table) throw error;
        log(`[heartbeat] 冲击表改坏了（${diagnosticError(error)}），继续用上一份有效的表`);
        impulseCache = { ...impulseCache, mtimeMs };
      }
    }
    return impulseCache.table;
  };
  const diaryDir = fs.realpathSync(config.diaryDir);
  const roots = config.heartbeatWritingRoots?.length ? config.heartbeatWritingRoots : [diaryDir];
  const store = new HeartbeatStore({ directory });
  const policy = new HeartbeatPolicy({ ownerChatId: ownerIds[0], effectiveGroupGate:
    effectiveGroupGate(config, path.join(baseDir, '.dynamic-groups.json')) });
  let controller;
  function observeOwner(activity) {
    const result = controller.observeOwner(activity);
    if (result.recorded) observeAddressed(activity, activity.observedAt ?? result.observedAt);
    return result;
  }
  function observeAddressed(message, at) {
    const chatRef = policy.activityRef(String(message.chatId));
    if (!chatRef || chatRef === 'owner_dm' || message.addressed !== true
        || message.senderIsBot !== false || !ownerIds.map(String).includes(String(message.senderId))) return;
    const key = `${message.chatId}:${message.messageId}`;
    const updateId = Number.isSafeInteger(message.updateId) ? message.updateId : null;
    // 群里回他/@他时让路不该挂在闹钟开关上。闹钟关着（heartbeatAlarm=false）时
    // 照闹钟那边同样的 id、同样的记录记一条（按消息幂等），下面的让路照常走。
    if (alarmTracker) alarmTracker.ownerAddressed({ chatRef, updateId, key, at });
    else if (!store.get(`heartbeat:owner:addressed:${key}`)) {
      store.append('heartbeat_owner_addressed', { chatRef, updateId }, { id: `heartbeat:owner:addressed:${key}`, at });
    }
    // Also repair a crash between persisting the stop and yielding the active round.
    // Its original time cannot yield an unrelated newer round during replay.
    const id = `heartbeat:owner:addressed:${key}`, stoppedAt = store.get(id).at;
    const active = controller.state(state => state.activeRun);
    if (active && stoppedAt >= active.startedAt) controller.ownerAddressedInGroup(id, stoppedAt);
  }
  let activityStatus = { available: activitySource === null, code: activitySource === null ? null : 'activity_unchecked' };
  let projectedActivity = null;
  const initialReanchor = store.entries({ types: ['heartbeat_activity_source_reanchor'] }).at(-1);
  let verifiedActivitySeq = Number(initialReanchor?.payload?.fromSeq) || 0;
  const syncActivity = () => {
    if (activitySource === null) return true;
    let next;
    try {
      const observations = activitySource.read();
      if (observations !== projectedActivity) {
        activitySource.verifyCheckpoint?.(store.entries({ types: ['heartbeat_owner_activity'], afterSeq: verifiedActivitySeq }), chatId => policy.activityRef(chatId));
        verifiedActivitySeq = store.lastSeq;
        for (const observation of observations.slice(projectedActivity?.length ?? 0)) observeOwner(observation);
        projectedActivity = observations;
      }
      next = { available: true, code: null };
    } catch (error) {
      const sourceCode = /^heartbeat_[a-z_]+$/.test(error?.message || '') ? error.message
        : String(error?.code || error?.name || 'activity_read_failed');
      const needsResync = sourceCode === 'heartbeat_activity_source_checkpoint_missing'
        || sourceCode === 'heartbeat_activity_source_rollback';
      next = {
        available: false,
        code: 'activity_unavailable',
        sourceCode,
        ...(needsResync ? { remediation: 'heartbeat_resync_activity_source' } : {}),
      };
    }
    if (JSON.stringify(next) !== JSON.stringify(activityStatus)) {
      activityStatus = next;
      if (next.remediation) {
        log(`[heartbeat] 桥收件档与引擎心跳账本不一致（${next.sourceCode}），活动源已暂停；确认回滚或灾备基线后可执行 heartbeat_resync_activity_source 重锚定恢复`);
      }
      try { store.append('heartbeat_activity_source_status', next,
        { id: `heartbeat:activity-source:${store.lastSeq + 1}`, at: clock() }); }
      catch (_) { activityStatus = { available: false, code: 'activity_unavailable' }; }
    }
    return activityStatus.available;
  };

  const settleArtifact = artifactRef => {
    const result = store.get(`${artifactRef}:result`);
    const manifest = result?.payload.manifest;
    // Only the actual autonomous writer's durable completion is an action
    // receipt. A registered/read artifact or a model-authored reference is not.
    if (result?.type !== 'artifact_result' || result.payload.status !== 'acked'
        || result.payload.effectId !== artifactRef || manifest?.artifactRef !== artifactRef
        || !['create', 'append'].includes(manifest.mode)
        || !controller.state(state => state.runs.some(run => run.runId === manifest.runId && run.status !== 'skipped'))) return;
    if (controller.state(state => state.mind.satisfiedEffects.includes(artifactRef))) return;
    const action = { effectId: artifactRef, drive: 'craft', receipt: { status: result.payload.status,
      effectId: artifactRef, receiptId: result.id } };
    controller.updateMind(`${artifactRef}:artifact-satisfaction`, mind => C.satisfyDrive(mind, action, clock()),
      { kind: 'satisfaction', action, at: result.at, order: result.seq });
  };
  const settleTool = record => {
    const evidence = record.payload.evidence;
    if (record.type !== 'heartbeat_tool_receipt' || record.payload.phase !== 'completed'
        || evidence?.completed !== true || evidence.schemaVersion !== 1
        || !Object.hasOwn(toolEvidenceModule.capabilities, record.payload.tool)
        || evidence.tool !== record.payload.tool
        || evidence.predicate !== toolEvidenceModule.capabilities[record.payload.tool].predicate
        || evidence.satisfies !== toolEvidenceModule.capabilities[record.payload.tool].satisfies
        || !controller.state(state => state.runs.some(run => run.runId === record.payload.runId && run.status !== 'skipped'))) return;
    const effectId = `tool:${record.payload.receiptId}`;
    if (controller.state(state => state.mind.satisfiedEffects.includes(effectId))) return;
    const action = { effectId, drive: evidence.satisfies, receipt: { status: 'acked', effectId, receiptId: record.payload.receiptId } };
    controller.updateMind(`${effectId}:satisfaction`, mind => C.satisfyDrive(mind, action, clock()),
      { kind: 'satisfaction', action, at: record.at, order: record.seq });
  };
  const artifacts = createArtifactRegistry({ store, clock, validateName: rejectCredentials });
  const artifact = (ref, { forTelegram = true } = {}) => {
    const result = resolveArtifact({ store, artifactRef: ref, validateBytes: credentials.rejectBytes });
    rejectCredentials(path.basename(result.manifest.path));
    // Official Bot API sendDocument upload contract, not an arbitrary product cap.
    if (forTelegram && result.manifest.bytes > 50 * 1024 * 1024) throw new Error('publication_artifact_telegram_size_limit');
    return result;
  };
  const publication = new HeartbeatPublication({ store,
    validateTarget: intent => policy.resolveTarget(intent.chatRef, intent.source), validateText: rejectCredentials, clock,
    validateArtifact: artifact,
    validateFrozenTarget: intent => policy.resolveTarget(intent.chatRef, intent.source, { allowClosed: true }),
    beforeSend: effect => {
      if (!policy.resolveTarget(effect.chatRef, effect.source, { allowClosed: true }).enabled) return { status: 'held_group_closed' };
      if (effect.source !== 'heartbeat') return null;
      if (controller.off()) return { status: 'held_emergency_off' };
      if (!effect.ownerAuthorized && !syncActivity()) return { status: 'activity_unavailable' };
      const state = controller.state(value => ({ schedule: value.schedule, lastOwnerActivitySeq: value.lastOwnerActivitySeq, lastOwnerActivityAt: value.lastOwnerActivityAt }));
      if (state.schedule.paused && !effect.ownerAuthorized) return { status: 'paused' };
      // 近期用户活动不再扣住心跳投递，避免主动写好的信积压在待发送状态。
      const queue = engine.heartbeatQueueState();
      if (queue.foregroundRunning || queue.foregroundPending) return { status: 'busy' };
      return null;
    } });
  const execute = createHeartbeatRoundExecutor({
    store, clock, log, publication, settleArtifact, redactAuthored, redactSensitiveText, settleTool,
    policy, artifacts, roots, diaryDir, config, directory,
    currentRoundContext: () => ({ controller, alarmTracker, ownerRecallQuery, ownerNowText }) });
  let alarmTracker = null;
  controller = new HeartbeatController({ store, policy, publication, ownerIds, directory,
    queueState: () => engine.heartbeatQueueState(), runExclusive: task => engine.runAutonomous(task), execute, syncActivity, clock, monotonicClock,
    intervalMs: config.heartbeatIntervalMs ?? C.DEFAULTS.intervalMs,
    // 连发可用 config.heartbeatLibidoBurst 显式关闭。
    burst: config.heartbeatLibidoBurst === false ? null : self => require('../burst/heartbeat-burst').createBurstTracker({
      store, publication, clock, mindNow: () => self.state(value => value.mind),
      // 不再压成布尔——命中时把「认的是哪几个字」（term）带出去，返工提示好点名
      matchRelease: text => impulseModule.matchRelease(impulseTable(), { chatRef: 'owner_dm', text }) }),
    // 可用 config.heartbeatAlarm 显式关闭自设闹钟和后续追问。
    alarm: config.heartbeatAlarm === false ? null : () => (alarmTracker = createAlarmTracker({ store, publication, clock,
      groupIngressPending: () => require('../../core/session/foreground-ingress-hint').pendingGroupIngress(baseDir),
      chatName: ref => chatName(ref) })) });
  recoverHeartbeatReceipts({ store, clock, redactSensitiveText, settleArtifact, settleTool });
  const loadedVersion = captureLoadedHeartbeatVersion({ clock, implementations: {
    runtime: createHeartbeatRuntime, engineAsk: engine.ask, engineRunAutonomous: engine.runAutonomous,
    controller: HeartbeatController, store: HeartbeatStore, policy: HeartbeatPolicy, publication: HeartbeatPublication,
    credentialGuard: createPublicationCredentialGuard, core: C, diagnostics: createHeartbeatDiagnostics, control: createHeartbeatControl, artifacts: createArtifactRegistry,
    writeTool: buildHeartbeatWriteTool, diaryTool: buildHeartbeatDiaryTool, communicationTools: buildCommunicationTools,
    foregroundCommunication: createForegroundCommunication, foregroundExperience,
    context: heartbeatContext, contract: heartbeatContract, toolEvidence: toolEvidenceModule, mindReplay, toolRecovery,
    roundExecutor: createHeartbeatRoundExecutor, receiptJournal: attachRoundReceiptJournal, deliveryFeedback: createDeliveryFeedback, ownerPresence: createOwnerPresence, recoverReceipts: recoverHeartbeatReceipts, sameHeartbeatLetter,
  } });
  const { rememberOwnerMessage, chatName, ownerNowText, ownerRecallQuery } = createOwnerPresence({ redactSensitiveText, policy, activitySource, publication, controller });
  // 放置 thought-sweep.once 可在启动时收起分界点之前写下且从未再次想起的旧念头。保留原文，标为 retired / old_style。
  // 以用户名义写成可重放的 adjust 操作，成功后改名为完成标记，避免重复整理。
  const sweepOldThoughtsOnce = () => {
    const file = path.join(directory, 'thought-sweep.once');
    if (!fs.existsSync(file)) return;
    try {
      const now = clock();
      const adjust = { sourceId: `adjust:thought-sweep:${now}:${store.lastSeq}`, by: runtimeName('ownerDisplay'), retireThoughtsBefore: THOUGHT_GUIDE_SINCE };
      const mind = controller.updateMind(adjust.sourceId, current => C.applyAdjust(current, adjust, clock()),
        { kind: 'adjust', adjust, at: now, order: store.lastSeq });
      fs.renameSync(file, path.join(directory, `thought-sweep.done-${now}`));
      const swept = mind.thoughts.filter(t => t.retireReason === 'old_style' && t.retiredAt === now).length;
      log(`[heartbeat] 旧写法念头收起 ${swept} 条，还挂着 ${mind.thoughts.filter(t => t.status === 'active').length} 条`);
    } catch (error) { log(`[heartbeat] 旧念头收起没做成（${diagnosticError(error)}），开关留着`); }
  };
  const diagnostics = createHeartbeatDiagnostics({ store, policy, publication, controller, clock, loadedVersion,
    queueState: () => engine.heartbeatQueueState(), activityStatus: () => ({ ...activityStatus }) });
  const control = createHeartbeatControl({ store, controller, publication, clock });
  const api = { store, policy, publication, controller, artifact, diagnostics, control,
    // 连发那拍附在说明后面的最近的用户动态，只读，给测试和排查看。
    ownerNow: () => ownerNowText(clock()),
    recoverForegroundProjection: (plan, causalIds) => {
      controller.commitHeldNotices(plan.turnId, plan.heldNoticeIds);
      foregroundExperience.createForegroundExperience({ context: { causalIds }, turnId: plan.turnId,
        controller, redact: redactAuthored }).commit(plan.heartbeatExperience);
    },
    toolReceipt: async ({ runId, receiptId, offset = 0 }) => {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('heartbeat_tool_receipt_offset_invalid');
      const record = store.iterateType('heartbeat_tool_receipt', typeof runId === 'string' && runId ? runId : undefined).find(item => item.type === 'heartbeat_tool_receipt'
        && item.payload.runId === runId && item.payload.receiptId === receiptId);
      if (!record) throw new Error('heartbeat_tool_receipt_not_found');
      const result = await new ToolResultLedger({ filePath: record.payload.ledgerFile }).lookup({ recordId: receiptId, offset });
      if (!result.causalIds?.includes(runId)) throw new Error('heartbeat_tool_receipt_source_mismatch');
      // Ledger offsets are UTF-16 code units. Keep a final high surrogate for
      // the next display page so a valid character is not rendered as two halves.
      const last = result.detail?.charCodeAt(result.detail.length - 1);
      if (result.nextOffset !== null && last >= 0xd800 && last <= 0xdbff) {
        result.detail = result.detail.slice(0, -1);
        result.nextOffset -= 1;
      }
      return diagnostics.envelope(result);
    },
    // 他自己的闹钟（只读，给测试和排查看）。
    alarm: () => alarmTracker,
    foreground: context => createForegroundCommunication({
      context, ownerIds, policy, publication, controller, artifacts, redactExperience: redactAuthored, alarm: alarmTracker,
      onAuxiliaryError: code => log(`[heartbeat] ${code}；普通回复继续，未完成投影保留在原历史中。`) }),
    start: () => {
      sweepOldThoughtsOnce();
      return controller.start({ onError: error => log(`[heartbeat] ${diagnosticError(error)}`) });
    },
    stop: () => controller.stop(),
    observeOwner,
    // 获准聊天中的真实消息按冲击表推动九维。只有宿主能提供发送者身份。没有有效命中时无需写账。
    observeMessage: message => {
      const chatRef = policy.activityRef(String(message.chatId));
      if (!chatRef) return { recorded: false, reason: 'out_of_scope' };
      const table = impulseTable();
      const isGroup = chatRef !== 'owner_dm';
      const isOwner = message.senderIsBot === false && ownerIds.map(String).includes(String(message.senderId));
      if (isOwner) rememberOwnerMessage(`${message.chatId}:${message.messageId}`, chatRef, message.text, clock());
      // 用户在群里回复、提及或点名角色时，关闭先前闹钟和追问，并让正在追问的回合让位。
      observeAddressed(message, message.observedAt ?? clock());
      const hits = impulseModule.matchImpulse(table, { text: message.text, isOwner, isGroup, addressed: message.addressed === true });
      if (!hits.length) return { recorded: false, reason: 'no_hit' };
      const now = clock();
      const impulse = { sourceId: `impulse:${message.chatId}:${message.messageId}`, chatKey: chatRef,
        cooldownMs: isGroup ? table.cooldownMs.group : table.cooldownMs.dm, hourlyCap: table.hourlyCap, hits,
        // A short excerpt lets him see which real words moved him (he already saw them in chat).
        excerpt: redactSensitiveText(String(message.text || '').replace(/\s+/g, ' ').trim()).slice(0, 40),
        speaker: isOwner ? runtimeName('ownerDisplay') : String(message.senderName || '').slice(0, 20) };
      if (store.get(`heartbeat:mind:${impulse.sourceId}`)) return { recorded: true, replayed: true };
      if (!C.impulseWouldApply(controller.state(state => state.mind), impulse, now)) return { recorded: false, reason: 'cooled' };
      controller.updateMind(impulse.sourceId, mind => C.applyImpulse(mind, impulse, clock()),
        { kind: 'impulse', impulse, at: now, order: store.lastSeq });
      return { recorded: true, hits: hits.map(hit => hit.drive) };
    },
    // Owner/terminal only (heartbeat-rpc management ACL): set one drive to a level.
    adjustDrive: ({ drive, level, by = runtimeName('ownerDisplay') }) => {
      if (!Object.hasOwn(C.BASELINES, drive) || !Number.isFinite(level) || level < 0 || level > 1) throw new Error('heartbeat_adjust_invalid');
      const now = clock();
      const adjust = { sourceId: `adjust:${drive}:${now}:${store.lastSeq}`, drive, level, by: String(by).slice(0, 20) };
      const mind = controller.updateMind(adjust.sourceId, current => C.applyAdjust(current, adjust, clock()),
        { kind: 'adjust', adjust, at: now, order: store.lastSeq });
      const d = mind.drivers[drive];
      return { drive, level: d.baseline + d.habit + d.deviation };
    },
    resyncActivitySource: ({ reason = 'manual_resync', by = runtimeName('ownerDisplay') } = {}) => {
      if (activitySource === null) return { available: true, reanchored: false, fromSeq: verifiedActivitySeq };
      activitySource.reanchor?.();
      const observations = activitySource.read();
      const now = clock();
      const record = store.append('heartbeat_activity_source_reanchor', {
        fromSeq: store.lastSeq,
        bridgeCount: observations.length,
        reason: String(reason || 'manual_resync').slice(0, 120),
        by: String(by || runtimeName('ownerDisplay')).slice(0, 40),
      }, { id: `heartbeat:activity-reanchor:${now}:${store.lastSeq + 1}`, at: now });
      verifiedActivitySeq = record.seq;
      projectedActivity = null;
      const available = syncActivity();
      return { available, reanchored: true, fromSeq: verifiedActivitySeq, bridgeCount: observations.length };
    },
    recordDelivery: createDeliveryFeedback({ publication, store, controller, impulseTable, clock, log, redactSensitiveText }),
    snapshot: () => {
      const emergencyOff = controller.offStatus();
      return { ...controller.state(), off: emergencyOff.off, emergencyOff, offFile: controller.offFile,
        effects: publication.state(s => [...s.effects.values()]), targets: policy.modelTargets('heartbeat') };
    },
    foregroundReceivedAt: (context, receivedAt) => {
      syncActivity();
      const owner = context.senderIsBot === false && ownerIds.map(String).includes(context.senderId)
        || context.semanticMessages.some(message => !message.senderIsBot && ownerIds.map(String).includes(message.senderId));
      if (!owner || context.source !== 'telegram') return null;
      const observations = context.causalIds.map(id => store.get(`heartbeat:owner:update:${id}`)).filter(Boolean);
      return Math.min(receivedAt, ...observations.map(record => record.at));
    },
    foregroundStarted: ({ context, receivedAt, startedAt }) => {
      const observations = context.causalIds.map(id => store.get(`heartbeat:owner:update:${id}`)).filter(Boolean);
      if (!observations.length) return;
      controller.foregroundStarted({ turnId: context.causalIds.join(','), activityUpdateId: observations.at(-1).payload.updateId,
        receivedAt: Math.min(receivedAt, ...observations.map(record => record.at)) });
    },
  };
  return api;
}

module.exports = { createHeartbeatRuntime, effectiveGroupGate, rejectCredentials, sameHeartbeatLetter };
