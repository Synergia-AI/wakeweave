// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { agentCommand, agentCommandPattern } = require('../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../core/contracts/persona-pack.js');
const { createHash } = require('node:crypto');
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const token = effectId => sha(effectId).slice(0, 12);
const compact = (value, limit = 42) => {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  const chars = [...clean];
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : clean;
};
const east8Time = value => {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '时间未知';
  const iso = new Date(milliseconds + 8 * 60 * 60 * 1000).toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
};
const dependencyNote = effect => {
  if (!effect.waitingFor?.length) return '';
  const keys = effect.waitingFor.map(token).join('、');
  return effect.status === 'dependency_abandoned' ? `主回复 ${keys} 已放弃，可单独发或放弃` : `等待主回复 ${keys}`;
};
const reviewListLine = effect => {
  const when = east8Time(effect.attemptedAt ?? effect.resultAt ?? effect.committedAt);
  const recipient = compact(effect.recipientDisplayName ?? (effect.chatRef === 'owner_dm' ? requirePersonaSection('ui').OWNER_PRIVATE_RECIPIENT : effect.chatRef), 24) || '收件处未知';
  const opening = compact(effect.opening ?? effect.text, 42) || '（无正文摘要）';
  return `${when} ｜ ${recipient} ｜ ${opening} ｜ ${token(effect.effectId)} ｜ ${dependencyNote(effect) || effect.status}`;
};

// 复制编号、版本和分片号容易错，用按钮发起投递管理操作。
// 按钮版：清单每封一个按钮 → 原稿 → 「补发没确认的段」/「这封我收到了」。文字命令保留原样。
const STATUS_WORDS = { acked: '已送到', delivery_unknown: '不确定到没到', not_attempted: '还没发出去',
  failed: '发送失败', receipt_unavailable: '回执缺失，不能猜着补' };
const statusWord = part => part.manualOutcome === 'acked' ? '已补发送到'
  : part.manualOutcome === 'delivery_unknown' ? STATUS_WORDS.delivery_unknown
  : STATUS_WORDS[part.status] || part.status;
const recipientOf = effect => compact(effect.recipientDisplayName
  ?? (effect.chatRef === 'owner_dm' ? requirePersonaSection('ui').OWNER_PRIVATE_RECIPIENT : effect.chatRef), 12) || '收件处未知';
const PAGE_BUTTONS = 8;
const canConfirm = effect => effect.status === 'held_group_closed'
  || (effect.source !== 'heartbeat' && effect.attemptId !== null && ['delivery_unknown', 'failed'].includes(effect.status));
const canAbandonMain = effect => effect.source === 'foreground' && effect.current && effect.attemptId
  && ['delivery_unknown', 'failed', 'held_group_closed'].includes(effect.status);

function isDeliveryReviewRequest({ text, chatId, senderId, isPrivate, senderIsBot }, ownerIds) {
  return agentCommandPattern(String.raw`delivery(?:@\w+)?(?:\s|$)`).test(String(text))
    && isPrivate === true && !senderIsBot && String(chatId) === String(senderId)
    && [...ownerIds].some(id => String(id) === String(senderId));
}

function createDeliveryReviewCommand({ ownerIds, request, receipts, sendReply, sendPart, splitText,
  normalizeText = String, check = () => null, clock = Date.now, sendButtons = null, clearButtons = async () => {},
  onEffectSettled = null }) {
  const owners = new Set(ownerIds.map(String));
  const store = receipts.store;
  const isDelivering = effectId => receipts.isDelivering(effectId);
  // 按类型取，只克隆人工操作记录；整本 entries 每次都 structuredClone 全部发信记录，快照一次要几十秒。
  const append = (id, payload) => store.append('bridge_publication_operator', payload, { id, at: clock() });
  const { partsFor, visibleOf, disposed } = require('./delivery-review-parts').createReviewParts(receipts, normalizeText, splitText);
  function revision(claim, parts) {
    return sha({ effect: claim.effect, chatId: String(claim.chatId), parts: parts.map(p => ({ key: p.key, original: p.original, proven: p.proven })),
      actions: receipts.operatorRecords('effectId', claim.effect.effectId) }).slice(0, 16);
  }
  function tracker({ effectId, contentHash, attemptId }, commandId, part, chatId) {
    const base = `operator:${commandId}:part:${part.key}`;
    return {
      before(method, params) {
        if (receipts.hasOperatorAction(`${base}:attempt`)) throw new Error('manual_delivery_unknown_no_replay');
        if (String(params.chat_id) !== String(chatId)) throw new Error('manual_delivery_target_mismatch');
        append(`${base}:attempt`, { effectId, contentHash, attemptId, commandId, action: 'attempt', partKey: part.key,
          method, payloadHash: sha({ method, params }), outcome: 'delivery_unknown' });
        return { chatId: String(chatId), requestId: base };
      },
      ack(saved, result) {
        const message = result?.result ?? result;
        if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0
          || String(message.chat?.id) !== saved.chatId) throw new Error('manual_delivery_ack_identity_missing');
        append(`${base}:result`, { effectId, contentHash, attemptId, commandId, action: 'result', partKey: part.key,
          outcome: 'acked', messageId: message.message_id, chatId: saved.chatId });
      },
      failure(saved, error) {
        const metadata = require('../core/durable/delivery-failure-metadata').deliveryFailureMetadata(error);
        append(`${base}:result`, { effectId, contentHash, attemptId, commandId, action: 'result', partKey: part.key,
          outcome: error?.cancelledBeforeRequest || (error?.deliveryOutcome !== 'unknown' && Number(error?.status) >= 400 && Number(error?.status) < 600)
            ? 'failed' : 'delivery_unknown', failureMetadata: metadata });
      },
    };
  }
  async function loadEffectClaim(effect) {
    if (!effect) throw new Error('delivery_review_identity_not_unique');
    const claim = await request('heartbeat_delivery_review', { effectId: effect.effectId });
    const parts = partsFor(claim);
    return { claim, effect: claim.effect, listed: effect, parts, rev: revision(claim, parts) };
  }
  function loadClaim(key, effects) {
    const matches = effects.filter(e => token(e.effectId) === key);
    return loadEffectClaim(matches.length === 1 ? matches[0] : null);
  }
  const eligible = parts => parts.filter(p => p.proven && p.status !== 'acked' && p.manualOutcome !== 'acked');
  // 操作先落桥账，再补报引擎。回报丢失由发件箱续报，不能把成功补发当作发送失败。
  async function report(effect, record) {
    if (!record || (!effect.attemptId && effect.status !== 'dependency_abandoned'
        && effect.status !== 'held_group_closed')) return;
    try { await receipts.reportReview(request, effect.effectId, record.id); }
    catch (_) { console.error('[delivery-review] 人工回执暂未登记，发件箱将重试回报'); }
  }
  async function decide({ claim, effect, parts }, commandId, senderId, rev, confirmation = null) {
    if (disposed(effect) || (confirmation && receipts.targetConflict(effect, claim.chatId))
        || revision(claim, partsFor(claim)) !== rev || isDelivering(effect.effectId)) throw new Error('delivery_review_revision_changed');
    if (effect.status === 'dependency_wait') throw new Error('delivery_review_dependency_wait');
    if (!confirmation && effect.status !== 'dependency_abandoned'
        && (effect.source !== 'foreground' || !['delivery_unknown', 'failed', 'held_group_closed'].includes(effect.status)
          || (effect.status === 'held_group_closed' && !effect.attemptId))) throw new Error('delivery_review_command_format');
    if (confirmation && !canConfirm(effect)) throw new Error('delivery_review_command_format');
    const record = append(`operator:${commandId}:authorize`, { effectId: effect.effectId, contentHash: effect.contentHash,
      attemptId: effect.attemptId, commandId: String(commandId), action: 'abandon', ownerId: String(senderId), revision: rev,
      ...(!receipts.targetConflict(effect, claim.chatId) && claim.chatId != null ? { chatId: String(claim.chatId) } : {}),
      ...(confirmation ? { reason: 'owner_confirmed_received', confirmationMessageId: confirmation.messageId,
        ...(!effect.attemptId && effect.status === 'held_group_closed' ? { heldBeforeClaim: true } : {}) } : {}) });
    await report(effect, record);
    try { onEffectSettled?.(effect.effectId, confirmation ? 'delivery-review-confirmed' : 'delivery-review-abandoned'); }
    catch (_) {}
  }
  async function resendParts({ claim, effect, parts, rev }, selected, commandId, senderId, extra = {}) {
    const authorizationId = `operator:${commandId}:authorize`;
    if (receipts.hasOperatorAction(authorizationId)) return null;
    const blocked = check(claim, extra);
    if (blocked) throw new Error(blocked);
    if (effect.status === 'dependency_wait') throw new Error('delivery_review_dependency_wait');
    if (disposed(effect) || receipts.targetConflict(effect, claim.chatId)
        || isDelivering(effect.effectId) || revision(claim, partsFor(claim)) !== rev) {
      throw new Error('delivery_review_revision_changed');
    }
    // 复核与普通、延迟投递共用在途表。并发收件只能得到未确认，不能拿到人工分段结果当整封回执。
    receipts.running.set(effect.effectId, Promise.resolve({ effectId: effect.effectId, status: 'delivery_unknown' }));
    try {
      return await sendSelected({ claim, effect, parts, rev }, selected, commandId, senderId, extra, authorizationId);
    } finally {
      receipts.running.delete(effect.effectId);
    }
  }
  async function sendSelected({ claim, effect, parts, rev }, selected, commandId, senderId, extra, authorizationId) {
    const held = effect.status === 'held_group_closed';
    if (held || effect.status === 'dependency_abandoned') {
      if (!held && (extra.by === 'bridge' || !parts[0]?.canPrepare)) throw new Error('delivery_review_owner_required');
      const fresh = await request('heartbeat_claim', { effectId: effect.effectId,
        review: { commandId: String(commandId), contentHash: effect.contentHash,
          ...(held ? { heldAttemptId: effect.attemptId } : {}) } });
      if (fresh.status !== 'ready' || (held && fresh.attemptId !== effect.attemptId) || fresh.effect.contentHash !== effect.contentHash
          || String(fresh.chatId) !== String(claim.chatId)) throw new Error('delivery_review_revision_changed');
      effect = { ...fresh.effect, attemptId: fresh.attemptId };
    }
    if (parts[0]?.canPrepare) {
      const prior = receipts.plan(effect.effectId);
      if (extra.by === 'bridge' || (prior && prior.attemptId !== claim.failedAttemptId)) {
        throw new Error('delivery_review_owner_required');
      }
      receipts.prepare(effect.effectId, effect.attemptId, parts.map(p => p.key), effect.contentHash, claim.chatId);
    }
    append(authorizationId, { effectId: effect.effectId, contentHash: effect.contentHash, attemptId: effect.attemptId,
      commandId: String(commandId), action: 'resend', ownerId: String(senderId), revision: rev,
      selectedPartKeys: selected.map(n => parts[n - 1].key), chatId: String(claim.chatId), ...extra });
    for (const n of selected) {
      if (check(claim, extra)) break;
      const part = parts[n - 1];
      try {
        await sendPart(claim, part, tracker(effect, String(commandId), part, claim.chatId), extra);
      } catch (_) { break; } // No blind continuation after an unknown send.
    }
    const results = receipts.operatorRecords('commandId', String(commandId)).filter(r => r.payload.action === 'result');
    await report(effect, results.findLast(r => r.payload.outcome === 'acked'));
    if (partsFor(claim).every(p => p.status === 'acked' || p.manualOutcome === 'acked')) {
      try { onEffectSettled?.(effect.effectId, extra.by === 'bridge' ? 'delivery-review-auto-resent' : 'delivery-review-resent'); }
      catch (_) {}
    }
    return results;
  }
  // 按钮可能被连点，两次回调会并发进来；同一时刻只处理一个，版本号再挡住重复补发。
  let chain = Promise.resolve();
  const exclusive = fn => { const run = chain.then(fn, fn); chain = run.catch(() => {}); return run; };

  // 桥自己核实没进群后补发的那条授权记录：谁补的、依据哪种证据，清单和原稿页都给人类看。
  const autoRecordOf = effectId => receipts.operatorRecords('effectId', effectId)
    .find(r => r.payload.action === 'resend' && r.payload.by === 'bridge') || null;
  const EVIDENCE_WORDS = {
    'message-id-contiguous': detail => `群消息编号 ${detail} 之间没有空号`,
    'connect-phase': detail => `没确认的段在建连阶段就失败或根本没发出（${detail}）`,
  };
  function autoNote(record, parts) {
    const { at, evidence = {}, selectedPartKeys = [], commandId } = record.payload;
    const numbers = selectedPartKeys.map(key => parts.find(p => p.key === key)?.number).filter(Boolean);
    const words = (EVIDENCE_WORDS[evidence.kind] || (() => '未知'))(evidence.detail);
    const acked = new Set(receipts.operatorRecords('commandId', String(commandId))
      .filter(r => r.payload.action === 'result' && r.payload.outcome === 'acked').map(r => r.payload.partKey));
    const outcome = selectedPartKeys.every(key => acked.has(key)) ? '都送到了' : '这次补发也没拿到确认，桥不会再自己补';
    return `桥自己在 ${east8Time(at)}（东八区）核实这封没进群（依据：${words}），补发了第 ${numbers.join('、')} 段，${outcome}。`;
  }
  const effectLabel = effect => `${east8Time(effect.attemptedAt ?? effect.resultAt ?? effect.committedAt)} · ${recipientOf(effect)} · ${compact(effect.opening ?? effect.text, 14)}`;

  async function sendList(chatId, page) {
    const effects = (await request('heartbeat_delivery_review', {})).effects || [];
    const visible = visibleOf(effects);
    const pending = new Set(visible.map(effect => effect.effectId));
    const since = clock() - 7 * 24 * 3600_000;
    const autoDone = effects.filter(effect => !pending.has(effect.effectId))
      .filter(effect => Number(autoRecordOf(effect.effectId)?.payload.at) >= since).slice(-5);
    if (!visible.length && !autoDone.length) { await sendReply(chatId, '现在没有待核对的信，都送到了或者你都确认过了。'); return; }
    const pages = Math.max(1, Math.ceil(visible.length / PAGE_BUTTONS));
    const current = Math.min(Math.max(1, page), pages);
    const parents = new Set(visible.flatMap(effect => effect.waitingFor || []));
    const label = effect => {
      const note = dependencyNote(effect);
      if (note) return `${note} · ${recipientOf(effect)} · ${effect.opening}`;
      if (parents.has(effect.effectId)) return `主回复 ${token(effect.effectId)} · ${effectLabel(effect)}`;
      return effectLabel(effect);
    };
    const rows = visible.slice((current - 1) * PAGE_BUTTONS, current * PAGE_BUTTONS).map(effect => [{
      text: compact(normalizeText(label(effect)), 40),
      callback_data: `dr|s|${token(effect.effectId)}`,
    }]);
    if (current === 1) for (const effect of autoDone) {
      rows.push([{ text: compact(normalizeText(`✓ 桥已补发 · ${effectLabel(effect)}`), 40), callback_data: `dr|s|${token(effect.effectId)}` }]);
    }
    const nav = [];
    if (current > 1) nav.push({ text: '‹ 上一页', callback_data: `dr|l|${current - 1}` });
    if (current < pages) nav.push({ text: '下一页 ›', callback_data: `dr|l|${current + 1}` });
    if (nav.length) rows.push(nav);
    const head = visible.length ? `没确认送到的信 ${visible.length} 封${pages > 1 ? `（第 ${current}/${pages} 页）` : ''}。点一封看原稿，缺哪段补哪段。`
      : '现在没有待核对的信。';
    await sendButtons(chatId, `${head}${autoDone.length ? `\n另有 ${autoDone.length} 封是桥自己核实没进群后补发的（最近 7 天），点开看依据。` : ''}`, rows);
  }
  async function sendShow(chatId, key) {
    const loaded = await loadClaim(key, (await request('heartbeat_delivery_review', {})).effects || []);
    const { effect, listed, parts, rev } = loaded;
    const when = east8Time(effect.attemptedAt ?? effect.resultAt ?? effect.committedAt);
    // 单封原件只带群的内部代号；群名用清单里那份，和按钮清单、快照写的是同一个名字。
    const recipient = recipientOf({ ...effect, recipientDisplayName: effect.recipientDisplayName ?? listed?.recipientDisplayName });
    await sendReply(chatId, `${when}（东八区）写给 ${recipient} 的原稿：\n\n${effect.messages ? effect.messages.map(m => m.text).join('\n\n') : effect.text}`);
    const settled = disposed(effect);
    const conflict = receipts.targetConflict(effect, loaded.claim.chatId);
    const todo = settled ? [] : eligible(parts);
    const rows = [];
    const waiting = effect.status === 'dependency_wait';
    if (!waiting && todo.length) rows.push([{ text: `补发第 ${todo.map(p => p.number).join('、')} 段`, callback_data: `dr|r|${key}|${rev}` }]);
    if (!settled && effect.status === 'dependency_abandoned') {
      rows.push([{ text: '放弃这封信', callback_data: `dr|a|${key}|${rev}` }]);
    } else if (!settled && !conflict && canConfirm(effect)) rows.push([{ text: '这封我已经收到了', callback_data: `dr|k|${key}|${rev}` }]);
    const details = [`稿件 ${key} ｜ 版本 ${rev}`];
    if (parts.some(p => p.status === '目标聊天冲突')) details.push('原投递目标与当前聊天冲突，已保留整封原稿。');
    if (parts.some(p => p.status === 'receipt_unavailable')) {
      details.push('本次尝试缺少可核对的冻结计划，不能按旧分段补发。请对照聊天记录确认。');
    }
    if (!settled && canAbandonMain(effect)) {
      rows.push([{ text: '放弃主回复，独立信逐封处理', callback_data: `dr|a|${key}|${rev}` }]);
    }
    if (!settled && (canAbandonMain(effect) || effect.status === 'dependency_abandoned')) {
      details.push(`放弃：/${agentCommand('delivery')} abandon ${key} ${rev}`);
    }
    if (!waiting && todo.length) {
      details.push(`补选中分片（可改段号）：/${agentCommand('delivery')} resend ${key} ${rev} ${todo.map(p => p.number).join(',')}`);
    }
    rows.push([{ text: '‹ 回到清单', callback_data: 'dr|l|1' }]);
    const unknown = parts.some(p => p.manualOutcome === 'delivery_unknown'
      || (p.status === 'delivery_unknown' && p.manualOutcome !== 'acked'));
    const auto = autoRecordOf(effect.effectId);
    await sendButtons(chatId, `${details.join('\n')}\n\n${dependencyNote(effect) ? dependencyNote(effect) + '\n' : ''}这封一共 ${parts.length} 段：\n${parts.map(p => `${p.number}. ${statusWord(p)}`).join('\n')}${unknown ? '\n\n「不确定到没到」的那段可能其实已经到了，对一眼聊天再补，免得重复。' : ''}${auto ? `\n\n${autoNote(auto, parts)}` : ''}`, rows);
  }

  // 给桥自己核实用：只读各段状态、各段那次请求的起止时刻、这封最早开始发送的时刻，不发任何东西。
  const recordAt = id => { const at = Number(store.get(id)?.at); return Number.isFinite(at) ? at : null; };
  const touched = effectId => receipts.operatorRecords('effectId', effectId).some(r => ['abandon', 'resend'].includes(r.payload.action));
  async function inspect(effectId) {
    const loaded = await loadClaim(token(effectId), (await request('heartbeat_delivery_review', {})).effects || []);
    const frozen = receipts.plan(effectId);
    const parts = loaded.parts.map(({ key, number, status, proven, manualOutcome, original }) => ({ key, number, status, proven,
      manualOutcome, original, startedAt: original?.requestId ? recordAt(original.requestId) : null,
      endedAt: original?.requestId ? recordAt(`${original.requestId}:result`) : null }));
    const starts = [frozen?.attemptId ? recordAt(`${frozen.attemptId}:bridge-plan`) : null, ...parts.map(p => p.startedAt)]
      .filter(value => value !== null);
    return { handled: touched(effectId), rev: loaded.rev, sentAt: starts.length ? Math.min(...starts) : null, parts };
  }
  // 桥自己核实没进群后补发一次。和「补发」按钮同一条路（resendParts）、同一套防重；
  // 授权编号按这封固定成 auto:<编号>，整本账里只可能有一次，重启也不会再补。
  // 人类已经点过「补发」或「已经收到了」、或者核实以后记录又变了，就不动。
  async function autoResend(effectId, evidence, expectedRev) {
    const loaded = await loadClaim(token(effectId), (await request('heartbeat_delivery_review', {})).effects || []);
    if (touched(effectId)) return { status: 'handled', allAcked: false, parts: [] };
    if (loaded.rev !== expectedRev) return { status: 'changed', allAcked: false, parts: [] };
    const todo = eligible(loaded.parts);
    const plan = receipts.plan(effectId);
    const emptyDeferred = plan?.attemptId === effectId + ':deferred-attempt'
      && !receipts.attemptParts(effectId, plan.attemptId).length;
    if (emptyDeferred || loaded.claim.unreportedAttempt || todo.some(p => p.canPrepare)) {
      return { status: 'manual_review', allAcked: false, parts: [] };
    }
    if (!todo.length) return { status: 'nothing', allAcked: false, parts: [] };
    const results = await resendParts(loaded, todo.map(p => p.number), `auto:${token(effectId)}`, 'bridge',
      { by: 'bridge', evidence, at: clock() });
    if (!results) return { status: 'handled', allAcked: false, parts: [] };
    const acked = new Set(results.filter(r => r.payload.outcome === 'acked').map(r => r.payload.partKey));
    return { status: 'sent', allAcked: todo.every(p => acked.has(p.key)), parts: todo.map(p => ({ number: p.number, acked: acked.has(p.key) })) };
  }

  // 反馈晚于处置。回话故障不能改变已提交的命令，也不能触发第二次按钮回答。
  async function feedback(send, ...args) {
    try { await send(...args); }
    catch { console.error('[delivery-review] 处置反馈发送失败，请按命令号核对原记录'); }
  }
  function recorded(commandId) {
    try { return receipts.hasOperatorAction('operator:' + commandId + ':authorize'); }
    catch { return null; }
  }

  async function handleCallback({ data, chatId, senderId, isPrivate, senderIsBot, commandId, messageId, answer: respond = async () => {} }) {
    if (!String(data).startsWith('dr|')) return false;
    let answered = false;
    const answer = async (...args) => {
      if (answered) return;
      answered = true;
      await feedback(respond, ...args);
    };
    if (!isPrivate || senderIsBot || String(chatId) !== String(senderId) || !owners.has(String(senderId))) {
      await answer(requirePersonaSection('ui').OWNER_ONLY_BUTTON, true); return true;
    }
    const [, op, key, rev] = String(data).split('|');
    return exclusive(async () => {
      try {
        if (op === 'l') { await answer(); await sendList(chatId, Number(key) || 1); return true; }
        if (op === 's') { await answer(); await sendShow(chatId, key); return true; }
        if (!['r', 'k', 'a'].includes(op) || !/^\d+$/.test(String(commandId))) throw new Error('delivery_review_command_format');
        const loaded = await loadClaim(key, (await request('heartbeat_delivery_review', {})).effects || []);
        if (loaded.rev !== rev) {
          await answer('这封的记录刚变过，我把最新的样子重新发给你。', true);
          await clearButtons(chatId, messageId);
          await sendShow(chatId, key);
          return true;
        }
        if (loaded.effect.status === 'acked' || loaded.effect.status === 'dependency_wait' || (op === 'k' && loaded.effect.status === 'dependency_abandoned')
            || (op === 'a' && loaded.effect.status !== 'dependency_abandoned' && !canAbandonMain(loaded.effect))) throw new Error('delivery_review_command_format');
        await clearButtons(chatId, messageId);
        if (op === 'a') {
          await decide(loaded, commandId, senderId, rev);
          await answer('已放弃这封信，原稿保留。');
          return true;
        }
        if (op === 'k') {
          await decide(loaded, commandId, senderId, rev, { messageId });
          await answer('记下了');
          await feedback(sendReply, chatId, '记下了：这封你收到了，它不会再出现在清单里。原稿和发送记录都还留着。');
          return true;
        }
        const todo = eligible(loaded.parts);
        if (!todo.length) { await answer('这封没有能补的段了。', true); return true; }
        await answer('正在补发…');
        const results = await resendParts(loaded, todo.map(p => p.number), commandId, senderId);
        // 只有 attempt 没有 result = 发出去了但没拿到回执，同样算「没拿到确认」，不能说成没发。
        const byPart = new Map(receipts.operatorRecords('commandId', String(commandId)).filter(r => r.payload.action === 'attempt')
          .map(r => [r.payload.partKey, 'delivery_unknown']));
        for (const r of results || []) byPart.set(r.payload.partKey, r.payload.outcome);
        const lines = todo.map(p => `第 ${p.number} 段：${byPart.get(p.key) === 'acked' ? '送到了' : byPart.has(p.key) ? '这次也没拿到确认' : '没有发'}`);
        const allOk = todo.every(p => byPart.get(p.key) === 'acked');
        await feedback(sendReply, chatId, `${lines.join('\n')}${allOk ? '' : '\n\n没拿到确认的段不会自己重发，原稿还留着，可以再从清单里点进来。'}`);
        return true;
      } catch (error) {
        const saved = recorded(commandId);
        const reason = saved ? '处置已记录，请核对最新清单和回执。' : error.message === 'held_group_closed' ? '这个群现在关着，补发会被挡住。'
          : error.message === 'held_emergency_off' ? '心跳急停开着，补发会被挡住。'
            : error.message === 'delivery_review_identity_not_unique' ? '这封已经不在待核对清单里了。'
              : '暂时无法核实处置结果，请重新查看清单和回执。';
        if (answered) await feedback(sendReply, chatId, reason);
        else await answer(reason, true);
        return true;
      }
    });
  }

  async function handle({ text, chatId, senderId, isPrivate, senderIsBot, commandId }) {
    if (!isDeliveryReviewRequest({ text, chatId, senderId, isPrivate, senderIsBot }, owners)) return false;
    const args = String(text).trim().split(/\s+/).slice(1);
    const help = requirePersonaSection('ui').DELIVERY_REVIEW_HELP;
    const reply = value => feedback(sendReply, chatId, value);
    try {
      const listed = await request('heartbeat_delivery_review', {});
      const effects = listed.effects || [];
      if (!args.length && sendButtons) { await sendList(chatId, 1); return true; }
      if (!args.length || (args.length === 2 && args[0] === 'page' && /^[1-9]\d*$/.test(args[1]))) {
        const visible = visibleOf(effects);
        const page = args.length ? Number(args[1]) : 1;
        const pages = Math.max(1, Math.ceil(visible.length / 30));
        if (!Number.isSafeInteger(page) || page > pages) throw new Error('delivery_review_page_invalid');
        await reply(`${help}\n\n待核对 ${visible.length} 份 ｜ 第 ${page}/${pages} 页：\n${visible.slice((page - 1) * 30, page * 30).map(reviewListLine).join('\n')}${page < pages ? `\n下一页：/${agentCommand('delivery')} page ${page + 1}` : ''}`);
        return true;
      }
      if (args.length === 1 && sendButtons) { await sendShow(chatId, args[0]); return true; }
      const action = ['abandon', 'resend'].includes(args[0]) ? args.shift() : 'show';
      if (args.length !== (action === 'show' ? 1 : action === 'abandon' ? 2 : 3)) throw new Error('delivery_review_command_format');
      const { claim, effect, parts, rev } = await loadClaim(args[0], effects);
      if (action === 'show') {
        if (effect.status === 'dependency_wait') {
          await reply(`稿件 ${args[0]} ｜ ${dependencyNote(effect)}\n\n原稿：\n${effect.text}`);
          return true;
        }
        const settled = disposed(effect);
        await reply(`稿件 ${args[0]} ｜ 版本 ${rev}\n目标 ${effect.chatRef}\n${parts.map(p => `${p.number}. ${p.key} ｜ ${p.status}${p.manualOutcome ? ` ｜ 人工补发 ${p.manualOutcome}` : ''}${p.original?.result ? ` ｜ message_id ${(p.original.result.result ?? p.original.result).message_id}` : ''}`).join('\n')}\n\n原稿：\n${effect.messages ? effect.messages.map(m => m.text).join('\n\n') : effect.text}\n\n已有处置：${receipts.operatorRecords('effectId', effect.effectId).filter(r => ['abandon', 'resend'].includes(r.payload.action)).map(r => `${r.payload.commandId}: ${r.payload.action}`).join('；') || '无'}\n\n附件：${(claim.artifacts || []).map(a => a.fileName).join('、') || '无'}${settled ? '' : `\n\n放弃：/${agentCommand('delivery')} abandon ${args[0]} ${rev}\n补选中分片：/${agentCommand('delivery')} resend ${args[0]} ${rev} 2,3`}`);
        return true;
      }
      if (!/^\d+$/.test(String(commandId))) throw new Error('delivery_review_command_identity_required');
      const authorizationId = `operator:${commandId}:authorize`;
      if (receipts.hasOperatorAction(authorizationId)) {
        await reply('这次选择已记录，不会再次自动补发；重新查看原稿可核对追加的处置结果。');
        return true;
      }
      if (args[1] !== rev) throw new Error('delivery_review_revision_changed');
      if (action === 'abandon') {
        await decide({ claim, effect, parts }, commandId, senderId, rev);
        await reply('已追加“放弃补发”记录。原稿、旧 ACK 和 unknown 均保留，没有改成发送成功。');
        return true;
      }
      if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(args[2])) throw new Error('delivery_review_parts_invalid');
      const selected = args[2].split(',').map(Number);
      if (new Set(selected).size !== selected.length || selected.some(n => !parts[n - 1] || (parts[n - 1].status === 'acked' || parts[n - 1].manualOutcome === 'acked'))) throw new Error('delivery_review_parts_invalid');
      if (selected.some(n => !parts[n - 1].proven)) throw new Error('delivery_review_frozen_parts_unavailable');
      const results = await resendParts({ claim, effect, parts, rev }, selected, commandId, senderId);
      await reply(`本次明确选择已留档：${results.map(r => `${parts.find(p => p.key === r.payload.partKey)?.number}: ${r.payload.outcome}`).join('；') || '尚无确认回执'}。未取得 ACK 的分片不算成功，不自动重发；旧记录未改。`);
    } catch (error) {
      const messages = {
        delivery_review_revision_changed: '发送或处置记录刚有变化，请重新查看原稿后再选择。',
        delivery_review_parts_invalid: '分片号不正确、重复，或已经取得 ACK；请按原稿里列出的号选择。',
        delivery_review_frozen_parts_unavailable: '这份旧稿缺少一致的原始分片依据，不能猜着补发；原记录完整保留。',
      };
      await reply(recorded(commandId) ? '处置已记录，请核对最新清单和回执。'
        : Object.hasOwn(messages, error.message) ? messages[error.message] : `暂时无法核实处置结果，请重新查看清单与原稿。\n${help}`);
    }
    return true;
  }
  // 给记忆服务角色窗口看的只读快照（桥定时写盘，适配器只读文件）：和按钮清单同一套判断。
  async function snapshot() {
    const effects = (await request('heartbeat_delivery_review', {})).effects || [];
    // 已隐藏的信也可能占用相同编号，索引必须覆盖整份清单。
    const byToken = new Map();
    for (const effect of effects) {
      const key = token(effect.effectId);
      byToken.set(key, byToken.has(key) ? null : effect);
    }
    const items = [];
    for (const listed of visibleOf(effects)) {
      const key = token(listed.effectId);
      let loaded = null;
      try { loaded = await loadEffectClaim(byToken.get(key)); } catch (_) { /* 原稿取不到也照样列出 */ }
      const effect = loaded?.effect || listed;
      items.push({
        key,
        ...(listed.waitingFor ? { dependency: dependencyNote(listed) } : {}),
        at: listed.attemptedAt ?? listed.resultAt ?? listed.committedAt ?? null,
        recipient: recipientOf(listed),
        opening: normalizeText(compact(listed.opening ?? listed.text, 60)),
        text: loaded ? normalizeText(effect.messages ? effect.messages.map(m => m.text).join('\n\n') : String(effect.text ?? '')) : null,
        parts: loaded ? loaded.parts.map(p => ({ number: p.number, status: statusWord(p), sent: p.status === 'acked' || p.manualOutcome === 'acked' })) : [],
      });
    }
    return { generatedAt: clock(), count: items.length, items };
  }
  const command = input => exclusive(() => handle(input));
  command.callback = handleCallback;
  command.snapshot = () => exclusive(snapshot);
  // 私信重发后仍没确认送到，桥主动把这一封的原稿和补发按钮推给人类（不用人类自己敲投递管理命令）。
  command.show = (chatId, effectId) => exclusive(() => sendShow(chatId, token(effectId)));
  // 桥启动后补推最近还没确认送到的私信，用的就是清单这一套「待核对」判断。
  command.visibleEffects = () => exclusive(async () => visibleOf((await request('heartbeat_delivery_review', {})).effects || []));
  // 群回复扣下后桥自己核实、核实到没进群就补发一次（见 apps/bridge/held-group-recheck.cjs）；和按钮同一条队，不会和人类的点击撞车。
  command.inspect = effectId => exclusive(() => inspect(effectId));
  command.autoResend = (effectId, evidence, expectedRev) => exclusive(() => autoResend(effectId, evidence, expectedRev));
  return command;
}
module.exports = { createDeliveryReviewCommand, deliveryReviewToken: token, isDeliveryReviewRequest,
  deliveryReviewListLine: reviewListLine };
