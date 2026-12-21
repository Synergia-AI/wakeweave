// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { buildCommunicationTools } = require('./heartbeat-tools');
const { parseBatchReplies } = require('../../channels/telegram/group/group-batcher.cjs');
const { redactSensitiveText } = require('../../safety/safety.cjs');
const { createForegroundExperience } = require('../experience/heartbeat-experience');
const { selectDurableChunks } = require('../../core/durable/durable-outbound');
const C = require('../core/heartbeat-core');
const { mindForModel, HEARTBEAT_MANUAL_HINT } = require('../mind/heartbeat-thought-view');
const { THOUGHT_GUIDE } = require('./heartbeat-contract');
const { foregroundDeltaGuide } = require('../core/heartbeat-experience-fields');
const { buildAlarmTools } = require('../alarm/heartbeat-alarm');
const { groupPackagingMode } = require('../../core/turn/group-packaging.js');
const { groupDraft } = require('../../core/turn/group-draft.js');
// 群里把可选的私人记录放在末尾，不再要求整份稿子按字段填写。
const groupHeartbeatNote = (options = {}) => '想记这一批的感受，在全部正文后另起一行写 [感受] 加一句话，此行及后文只给自己看。没想记就省略。'
  + '需要时可在感受下另起行写 [驱动:名字:变化量] 事实与原因、[念头:主题:驱动:强度] 念头正文、[了结:念头名字]。出处默认是这一批。'
  + foregroundDeltaGuide({ packaging: options.mode }) + THOUGHT_GUIDE + HEARTBEAT_MANUAL_HINT;
const GROUP_HEARTBEAT_NOTE = groupHeartbeatNote({ mode: 'legacy' });

// 当前聊天里不带 intentId 的草稿和正式回复正文不是同一段话时，两份都会占用主回复号，publication.plan() 抛
// publication_conflict，整轮回复和附件一起发不出去。正文有话时照常当主回复，草稿原文、原附件改成一封跟在主回复后面、
// 发往同一聊天的独立信，等同模型自己带 intentId 另发一封。独立 ID 固定用保留名，撞上本轮已有的同号信（模型恰好也起了
// 这个名，或被丢的冲突稿）就依次加序号；同一份工具账冻结几次都得到同一个效果号。normalizeIntent 要求独立信有 reason，
// 草稿自己写了就照用，没写给固定的默认值。
const SAME_CHAT_DRAFT_INTENT_ID = 'same-chat-draft';
const SAME_CHAT_DRAFT_REASON = '当前聊天准备的草稿和正式回复不是同一段话，原文和附件另发一封';
function sameChatDraftLetter(draft, takenEffectIds) {
  let intentId = SAME_CHAT_DRAFT_INTENT_ID;
  // 效果号写法与 normalizeIntent 一致：`${turnId}:chat:${chatRef}:${intentId}`。
  const effectIdOf = id => `${draft.turnId}:chat:${draft.chatRef}:${id}`;
  for (let n = 2; takenEffectIds.has(effectIdOf(intentId)); n++) intentId = `${SAME_CHAT_DRAFT_INTENT_ID}-${n}`;
  takenEffectIds.add(effectIdOf(intentId));
  const reason = typeof draft.reason === 'string' && draft.reason.trim() ? draft.reason : SAME_CHAT_DRAFT_REASON;
  return { ...draft, current: false, intentId, reason };
}

// 前台每轮摆给他看的心境：推进到此刻再摆，数值和人类此刻在心跳页看到的一致（页面也是按当前时刻算的衰减）。
// 新版前台不带九维数字（withDrives=false），旧版照旧。
function foregroundMindView(mind, now, { packaging } = {}) {
  return mindForModel(C.advanceMind(mind, Math.max(mind.updatedAt, now)),
    { withDrives: groupPackagingMode({ mode: packaging }) === 'legacy' });
}

function createForegroundCommunication({ context, ownerIds, policy, publication, controller, artifacts, redactExperience,
  alarm = null, onAuxiliaryError = () => {} }) {
  const owners = new Set(ownerIds.map(String));
  // 群批曾要求每条消息均来自用户，活跃群聊很容易因此无法用跨聊天工具。
  // 现在真实群批即可使用，目标仍受 foregroundTargets 限制，私聊继续验证用户身份。
  const genuineOwner = context.isGroup
    ? context.semanticMessages.length > 0
    : context.senderIsBot === false && owners.has(context.senderId);
  const currentChatRef = policy.activityRef(context.chatId);
  if (context.source !== 'telegram' || !genuineOwner || !currentChatRef || !context.causalIds.length) return null;
  const turnId = `foreground:${createHash('sha256').update(JSON.stringify(context.causalIds)).digest('hex')}`;
  const runtime = { preparedIntents: new Map(), deliveryRefs: new Set(), publicationConflicts: [] };
  const held = controller.heldTail();
  const tools = buildCommunicationTools({ publication, policy, turnId, source: 'foreground', currentChatRef, runtime });
  // 对话本身也可由角色设闹钟，支持在当轮约定后续追问。
  const alarmTools = alarm ? buildAlarmTools({ alarm, by: turnId }) : [];
  let alarmStatus = null;
  if (alarm) {
    try { alarmStatus = alarm.status(); } catch (_) { try { onAuxiliaryError('heartbeat_alarm_status_unavailable'); } catch (_) {} }
  }
  const experience = createForegroundExperience({ context, turnId, controller, redact: redactExperience });
  const mind = controller.state(state => foregroundMindView(state.mind, controller.clock()));
  const summaries = publication.state(state => [...state.effects.values()].filter(e => ['acked', 'failed', 'delivery_unknown'].includes(e.status))
    .slice(-12).map(e => ({ effectId: e.effectId, chatRef: e.chatRef,
      text: e.status === 'acked' ? '信已送达' : e.status === 'failed' ? '信未送达' : '信是否送达尚不确定' })));
  const tail = { kind: 'communication_runtime_context', targets: policy.modelTargets('foreground'),
    personToChats: policy.modelPersonToChats ? policy.modelPersonToChats() : policy.roster.personToChats, held, deliverySummaries: summaries,
    unpublishedDrafts: controller.store.entries({ types: ['foreground_unpublished_drafts'] }).map(record => record.payload),
    mind,
    experienceSourceIds: [...context.causalIds],
    ...(context.isGroup ? { heartbeatNote: groupHeartbeatNote() } : {}),
    ...(alarmStatus ? { alarms: alarmStatus } : {}),
    note: 'send_to_chat只准备稿件。先在当前聊天回复，再由桥投递目标；prepared不等于已发。不可宣称已发出；真实回执以后才知道。' };
  function freeze(text, chunks = []) {
    const replies = context.isGroup ? parseBatchReplies(text, context.allowedReplyToMessageIds) : null;
    if (context.isGroup) {
      // 群回复顶层的 heartbeat 栏：和工具同一套校验，写坏了只丢这一栏，正文照发。
      const parsed = groupDraft(text, context.allowedReplyToMessageIds);
      const outcome = experience.stageFromReply(parsed?.heartbeat);
      if (!outcome.staged && !['absent', 'empty'].includes(outcome.reason)) {
        try { onAuxiliaryError(`heartbeat_group_experience_dropped:${outcome.reason}`); } catch (_) { /* 诊断出口失败不能拦回复 */ }
      }
    }
    let messages = replies?.map(reply => ({ text: redactSensitiveText(reply.text), replyToMessageId: reply.replyToMessageId,
      replyTargetIsHuman: context.semanticMessages.some(m => String(m.messageId) === String(reply.replyToMessageId)
        && !m.senderIsBot && owners.has(m.senderId)) }));
    const body = messages ? messages.map(m => m.text).join('\n\n') : redactSensitiveText(text);
    if (!context.isGroup) {
      const selected = selectDurableChunks(text, chunks);
      if (selected.length > 1) messages = selected.map(chunk => ({ text: redactSensitiveText(chunk.text),
        replyToMessageId: null, replyTargetIsHuman: false }));
    }
    // 草稿冲突只影响冲突稿，避免因此丢失整轮回复。
    // 冲突的草稿两份都不投递（不替模型挑一份，附件也不顺手挂到回复上，更不丢它写给人类的正文），
    // 回复照常发出；被丢的草稿完整原文仍在工具账本里，可查。
    const unresolved = new Set(runtime.publicationConflicts.map(conflict => conflict.effectId));
    const everything = [...runtime.preparedIntents.values()];
    const prepared = everything.filter(e => !unresolved.has(e.effectId));
    if (prepared.length !== everything.length) {
      try { onAuxiliaryError('heartbeat_foreground_conflicting_drafts_dropped'); } catch (_) { /* 诊断出口失败不能拦回复 */ }
    }
    // 群里（有 replies）草稿文字逐字等于其中某一条 reply 时，也算和正文是同一段话：草稿不再单发，附件挂到主回复上，
    // 投递时先发完各条 reply 再发文件，这句话不会在群里出现两次。私聊的分块（selectDurableChunks）不套这条，仍只认整段 body。
    const groupReplyTexts = context.isGroup && messages ? new Set(messages.map(m => m.text)) : null;
    const sameAsReply = e => e.current && (e.text === body || groupReplyTexts?.has(e.text) === true);
    const matching = prepared.find(sameAsReply);
    // 文字和正文不同的当前聊天草稿：正文有话就另成一封独立信（见 sameChatDraftLetter）；沉默轮原样留给下面
    // current_reply_missing 那条路。占用号把被丢的冲突稿也算上，另发的信不和它们同号。
    const takenEffectIds = new Set(everything.map(e => e.effectId));
    const candidates = prepared.filter(e => !sameAsReply(e))
      .map(e => e.current && body.trim() ? sameChatDraftLetter(e, takenEffectIds) : e);
    if (body.trim()) candidates.push({ turnId, source: 'foreground', chatRef: currentChatRef, current: true, text: body,
      ...(matching?.artifactRefs ? { artifactRefs: matching.artifactRefs } : {}),
      ...(messages ? { messages } : {}) });
    const primaryId = `${turnId}:current:primary`;
    const blockedDrafts = !body.trim() && candidates.length ? publication.plan(turnId, candidates) : [];
    const intents = blockedDrafts.length ? [] : publication.plan(turnId, candidates.map(e => ({ ...e, dependsOn: e.current ? e.dependsOn : [primaryId] })));
    const artifactRefs = [...new Set([...intents, ...blockedDrafts].flatMap(intent => intent.artifactRefs || []))];
    const artifactDescriptors = artifactRefs.map(ref => {
      const { manifest } = publication.validateArtifact(ref);
      return { artifactRef: ref, fileName: path.basename(manifest.path), bytes: manifest.bytes,
        sha256: manifest.sha256, snapshotFileName: manifest.snapshot.fileName };
    });
    return { version: 1, turnId, intents, heldNoticeIds: held.map(e => e.effectId),
      ...(blockedDrafts.length ? { unpublishedDrafts: { reason: 'current_reply_missing', drafts: blockedDrafts } } : {}),
      ...(artifactDescriptors.length ? { artifactDescriptors } : {}),
      ...(experience.snapshot() !== null ? { heartbeatExperience: experience.snapshot() } : {}) };
  }
  function commit(plan) {
    if (!plan) return null;
    if (plan.turnId !== turnId || plan.version !== 1) throw new Error('foreground_publication_wrong_turn');
    if (plan.unpublishedDrafts) {
      // The main history has already frozen the exact drafts. No invented
      // current reply, dependency ACK or publishable effect for a silent turn.
      if (plan.intents.length || plan.unpublishedDrafts.reason !== 'current_reply_missing'
          || !Array.isArray(plan.unpublishedDrafts.drafts) || !plan.unpublishedDrafts.drafts.length) {
        throw new Error('foreground_unpublished_drafts_invalid');
      }
      const drafts = publication.plan(plan.turnId, plan.unpublishedDrafts.drafts);
      if (JSON.stringify(drafts) !== JSON.stringify(plan.unpublishedDrafts.drafts)) throw new Error('foreground_unpublished_drafts_invalid');
      try { publication.store.append('foreground_unpublished_drafts', { turnId: plan.turnId, reason: 'current_reply_missing', drafts },
        { id: `${plan.turnId}:unpublished-drafts`, at: controller.clock() }); }
      catch (error) {
        if (publication.store.available !== false) throw error;
        try { onAuxiliaryError('heartbeat_foreground_drafts_unavailable'); } catch (_) {}
      }
      try { experience.commit(plan.heartbeatExperience); }
      catch (_) { try { onAuxiliaryError('heartbeat_foreground_experience_unavailable'); } catch (_) {} }
      return null;
    }
    const result = { turnId, currentEffectId: plan.intents.find(e => e.current)?.effectId ?? null,
      effectIds: plan.intents.map(e => e.effectId), frozenIntents: structuredClone(plan.intents),
      causalIds: [...context.causalIds],
      ...(plan.artifactDescriptors?.length ? { frozenArtifacts: structuredClone(plan.artifactDescriptors) } : {}) };
    const deferred = () => ({ ...result, publicationDeferred: true });
    try { publication.commit(plan.turnId, plan.intents); }
    catch (error) {
      // A write may have reached disk before fsync failed. Preserve the exact
      // history-frozen identities; do not claim absence or invent a new send.
      // Validation/conflict errors are not storage unavailability and still fail.
      if (publication.store?.available !== false) throw error;
      try { onAuxiliaryError('heartbeat_foreground_publication_unavailable'); } catch (_) {}
      return deferred();
    }
    // The reply and publication are already durable. Optional projections must
    // not turn their own write failure into a lost ordinary reply. The frozen
    // history retains both inputs for idempotent repair on causal replay.
    for (const [code, apply] of [
      ['heartbeat_foreground_notice_unavailable', () => controller.commitHeldNotices(plan.turnId, plan.heldNoticeIds)],
      ['heartbeat_foreground_experience_unavailable', () => experience.commit(plan.heartbeatExperience)],
    ]) {
      try { apply(); }
      catch (_) { try { onAuxiliaryError(code); } catch (_) { /* A diagnostic sink cannot suppress an already committed reply. */ } }
    }
    return publication.store?.available === false ? deferred() : result;
  }
  return { turnId, tools: [...tools, artifacts.listTool(), ...(context.isGroup ? [] : [experience.tool]), ...alarmTools], tail, freeze, commit,
    decorateTool: tool => artifacts.decorateTool(tool, turnId) };
}

module.exports = { createForegroundCommunication, GROUP_HEARTBEAT_NOTE, groupHeartbeatNote, foregroundMindView };
