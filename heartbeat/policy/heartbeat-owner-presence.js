// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

function createOwnerPresence({ redactSensitiveText, policy, activitySource, publication, controller }) {
  const names = requirePersonaSection('names');
  // 连发开始时需要用户的当前聊天活动作为上下文，即使用户没有处于静默状态，
  // 刚说了什么，从这一刻直接来。主人每条真实消息都经过 observeMessage，这里只在内存里留主人最近三句（前 60 个字，去掉密钥），
  // 不写账本；引擎重启后清空，主人再说话就有了，没有时只给「最后一次说话的时间和地点」。
  const ownerRecent = [];
  const rememberOwnerMessage = (messageKey, chatRef, text, at) => {
    const excerpt = redactSensitiveText(String(text || '').replace(/\s+/g, ' ').trim());
    if (!excerpt || ownerRecent.some(item => item.key === messageKey)) return;
    ownerRecent.push({ key: messageKey, chatRef, at, text: [...excerpt].slice(0, 60).join('') + ([...excerpt].length > 60 ? '……' : '') });
    if (ownerRecent.length > 3) ownerRecent.splice(0, ownerRecent.length - 3);
  };
  const chatName = chatRef => chatRef === 'owner_dm' ? '私聊'
    : policy.roster.targetCatalog?.find(target => target.chatRef === chatRef)?.displayName ?? chatRef ?? '不知道哪里';
  const hhmm = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  const agoText = ms => {
    const minutes = Math.max(0, Math.floor(ms / 60000));
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}前`;
  };
  const dayOf = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(ms);
  const whenText = (ms, now) => dayOf(ms) === dayOf(now) ? hhmm(ms) : `${dayOf(ms).slice(5)} ${hhmm(ms)}`;
  // 用户状态只能以本人消息为证据。最近消息从桥的收件档读取，重启后仍可用，
  // 每句给到 300 字，长的标出后面还有多少；取不到原文就明说没取到，不当成主人没说。收件档读不到时才退回内存里那三句。
  const OWNER_QUOTE_CHARS = 300;
  const ownerRecentMessages = () => {
    const durable = activitySource?.recentOwnerMessages?.(12);
    if (!durable?.length) return ownerRecent.map(item => ({ at: item.at, chatRef: item.chatRef, text: item.text }));
    return durable.map(p => ({ ...p, chatRef: policy.activityRef(String(p.chatId)) })).filter(p => p.chatRef).slice(-3).map(p => {
      if (p.text === null) return { at: p.observedAt, chatRef: p.chatRef, text: null };
      const chars = [...redactSensitiveText(p.text.replace(/\s+/g, ' ').trim())];
      const body = chars.length > OWNER_QUOTE_CHARS
        ? `${chars.slice(0, OWNER_QUOTE_CHARS).join('')}……（后面还有 ${chars.length - OWNER_QUOTE_CHARS} 字${p.messageId ? `，原文在 msg#${p.messageId}` : ''}）`
        : chars.join('');
      return { at: p.sentAt ?? p.observedAt, chatRef: p.chatRef, text: p.media ? `（发了${p.media}）${body}` : body };
    });
  };
  // 自主心跳的固定历史标签没有检索信息，每次使用都会召回同一批无关卡片。
  // 改用最近一条用户私聊消息作为召回查询。超过二十四小时无私聊则跳过召回，历史标签保持原样。
  const OWNER_RECALL_WINDOW_MS = 24 * 60 * 60 * 1000;
  const ownerRecallQuery = now => {
    const durable = activitySource?.recentOwnerMessages?.(200) || [];
    const last = durable.filter(p => policy.activityRef(String(p.chatId)) === 'owner_dm' && typeof p.text === 'string' && p.text.trim()).at(-1);
    const at = Number(last?.sentAt ?? last?.observedAt);
    if (!last || !Number.isFinite(at) || now - at > OWNER_RECALL_WINDOW_MS) return null;
    return [...redactSensitiveText(last.text.replace(/\s+/g, ' ').trim())].slice(0, 500).join('');
  };
  // 从主人最后一次说话以后，他往私聊给主人发了几封、送达几封。草稿不算发出，结果不明的单说。
  const lettersSinceOwnerText = lastAt => {
    // 只统计角色主动写给用户的信。普通私聊回复已有对应用户消息，不计入等待回应的信件。
    const sent = publication.state(s => [...s.effects.values()].filter(e => e.chatRef === 'owner_dm' && e.source !== 'foreground'
      && (e.committedAt ?? 0) > (lastAt ?? 0)).map(e => ({ status: e.status }))); // 只取要数的那几条
    if (!sent.length) return null;
    const acked = sent.filter(e => e.status === 'acked').length;
    const failed = sent.filter(e => e.status === 'failed').length;
    const unsure = sent.length - acked - failed;
    const parts = [`送达 ${acked} 封`, ...(failed ? [`没发出去 ${failed} 封`] : []), ...(unsure ? [`还不确定送没送到 ${unsure} 封`] : [])];
    return `从${names.ownerPronoun}最后一次说话以后，你往私聊给${names.ownerPronoun}写了 ${sent.length} 封（${parts.join('，')}），${names.ownerPronoun}一句都没有回。`;
  };
  const ownerNowText = now => {
    const last = controller.state(value => ({ at: value.lastOwnerMessageAt, chatRef: value.lastOwnerMessageSource }));
    const lines = [`【${names.ownerPronoun}此刻】`];
    lines.push(Number.isFinite(last.at)
      ? `${names.ownerPronoun}最后一次说话是 ${whenText(last.at, now)}（东八区），${agoText(now - last.at)}，在${chatName(last.chatRef)}。`
      : `还不知道${names.ownerPronoun}最后一次是在哪里说的话。`);
    const recent = ownerRecentMessages();
    if (recent.length) lines.push(`${names.ownerPronoun}最近说的（原文）：`, ...recent.map(item => item.text === null
      ? `- ${whenText(item.at, now)} ${chatName(item.chatRef)}：（这一句的原文没取到）`
      : `- ${whenText(item.at, now)} ${chatName(item.chatRef)}：「${item.text}」`));
    const letters = Number.isFinite(last.at) ? lettersSinceOwnerText(last.at) : null;
    if (letters) lines.push(letters);
    return lines.join('\n');
  };
  return { rememberOwnerMessage, chatName, ownerNowText, ownerRecallQuery };
}

module.exports = { createOwnerPresence };
