// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Own authoritative group envelope binding and the recent per-chat topic window.

// 群消息包装里的群号、时间和协议头会占用查询前缀，让检索偏向群资料而非真实话题。
// 先取触发本轮的原文，有余量再加邻近两句前情。
// 私聊（不是这两种包装）原样返回。
const PRELUDE_SPLIT = /\[以上是前情，接下来是本次触发的消息：\]\n?/;
const PRELUDE_NOTE = /^\[(?:你上一轮回复之后|这是这个群最近的对话)[^\]]*\]$/;

function splitPrelude(text) {
  const raw = String(text || '');
  const parts = raw.split(PRELUDE_SPLIT);
  if (parts.length < 2) return { trigger: raw.trim(), prelude: [] };
  const prelude = parts[0].split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !PRELUDE_NOTE.test(line))
    .map((line) => line.replace(/^\[[^\]]*\]\s*[^:：]{1,40}[:：]\s*/, ''))
    .filter(Boolean);
  return { trigger: parts.slice(1).join('\n').trim(), prelude };
}

function groupRecallTexts(text, messages = null, targetMessageIds = null) {
  const raw = String(text || '');
  if ((raw.startsWith('TG_GROUP_BATCH_V2') || raw.startsWith('【Telegram 群聊'))
    && Array.isArray(messages)) {
    const ids = Array.isArray(targetMessageIds) && targetMessageIds.length
      ? targetMessageIds.map(String) : [...batchSectionIds(raw).target];
    const byId = new Map(messages.map(message => [String(message?.messageId ?? '').split(':').pop(), message]));
    // The readable view may contain a truncated delta prelude. TARGET IDs bind
    // the existing raw-message envelope to complete utterances, never its prefix.
    if (ids.length && ids.every(id => typeof byId.get(id)?.text === 'string')) {
      return { targets: ids.map(id => byId.get(id).text), context: [], authoritative: true };
    }
  }
  const targets = [];
  const context = [];
  if (raw.startsWith('TG_GROUP_BATCH_V2')) {
    let section = '';
    for (const line of raw.split('\n')) {
      if (line === 'CONTEXT' || line === 'TARGET') { section = line; continue; }
      if (!line.startsWith('{')) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (typeof message?.text !== 'string') continue;
      (section === 'TARGET' ? targets : context).push(message.text);
    }
    return { targets, context };
  }
  if (raw.startsWith('【Telegram 群聊')) {
    let section = '';
    const lineRe = /^\[[^\]]*\] .*? \(msg#[^)]*\)：([\s\S]*)$/;
    let current = null;
    const flush = () => { if (current !== null) (section === '【本批】' ? targets : context).push(current); current = null; };
    for (const line of raw.split('\n')) {
      if (line === '【前情】' || line === '【本批】') { flush(); section = line; continue; }
      const m = line.match(lineRe);
      if (m) { flush(); current = m[1]; continue; }
      if (current !== null) current += `\n${line}`;
    }
    flush();
    return { targets, context };
  }
  return null;
}

function recallQueryText(text, messages = null, targetMessageIds = null) {
  const group = groupRecallTexts(text, messages, targetMessageIds);
  if (!group) return String(text || '').trim();
  if (group.authoritative) return group.targets.join(' ').replace(/\s+/g, ' ').trim();
  const triggers = [];
  const prelude = [];
  for (const t of group.targets) {
    const split = splitPrelude(t);
    if (split.trigger) triggers.push(split.trigger);
    prelude.push(...split.prelude);
  }
  prelude.push(...group.context.map((t) => splitPrelude(t).trigger).filter(Boolean));
  const picked = [...triggers];
  // 完整保留本轮触发句；延续旧桥最近一两句前情辅助，不截断触发句。
  picked.push(...prelude.slice(-2).reverse());
  return picked.join(' ').replace(/\s+/g, ' ').trim();
}

// 群聊这一轮的触发句（不含前情）；不是群聊包装返回 null。
function groupTriggerText(text, messages = null, targetMessageIds = null) {
  const group = groupRecallTexts(text, messages, targetMessageIds);
  if (!group) return null;
  return group.targets.map((t) => group.authoritative ? t : splitPrelude(t).trigger).filter(Boolean).join('\n');
}

// 召回话题窗：桥把本轮的消息对象（谁发的、是不是 bot、回复的谁）交进来时，焦点只留人说的话；
// 同一个聊天里最近 15 分钟、最多 8 条人说的话，加上焦点回复的那条，作为 context_lines 单独传给 Hub，
// 不拼进 q。bot 的话不进窗口（被人回复的那条除外）。窗口只用来认话题，权限照旧由 Hub 按语境管。
const WINDOW_MS = 15 * 60 * 1000;
const WINDOW_MAX_LINES = 8;
const recentHumanByChat = new Map(); // chatId → [{ ts, text, key }]，只留最近 15 分钟人说的话

function messageTs(message) {
  const t = Date.parse(message?.sentAt || message?.receivedAt || '');
  return Number.isFinite(t) ? t : Date.now();
}

function squash(text) {
  return String(text || '').split(/\s+/).filter(Boolean).join(' ');
}

// 桥交进来的两种形状都认：
// - 语义消息（openrouter-client 的 context.semanticMessages）：messageId 形如 telegram:<群>:<号>，回复对象是
//   同一批里另一条的 id。本批 / 前情按触发文字「【本批】」「【前情】」下面的 (msg#号) 分；两边都不在的是
//   被回复的旧消息，只拿来查回复对象，不当成这一轮的话。
// - 已经分好的（contextOnly、replyTo）：原样用。
function batchSectionIds(queryText) {
  const ids = { target: new Set(), context: new Set() };
  const raw = String(queryText || '');
  const readable = raw.startsWith('【Telegram 群聊');
  const lines = raw.split('\n');
  const legacyJson = raw.startsWith('TG_GROUP_BATCH_V2') && lines.includes('TARGET');
  let section = null;
  for (const line of lines) {
    if (readable ? line === '【本批】' : /^TARGET(?: |$)/.test(line)) { section = 'target'; continue; }
    if (readable ? line === '【前情】' : /^CONTEXT(?: |$)/.test(line)) { section = 'context'; continue; }
    // A body mentioning (msg#N) is not a message header. Production TARGET
    // identity comes from allowedReplyToMessageIds; these headers are legacy fallback.
    const found = section ? readable
      ? line.match(/^\[\d{4}-\d\d-\d\dT[^\]]+\] .*? \(msg#(\d+)\)：/)
      : line.match(/^#(\d+) .+：$/) : null;
    if (found) ids[section].add(found[1]);
    if (legacyJson && section && line.startsWith('{')) {
      try { const message = JSON.parse(line); if (message.id != null) ids[section].add(String(message.id)); } catch { /* legacy non-JSON line */ }
    }
  }
  return ids;
}

function shapeRecallMessages(messages, queryText, targetMessageIds = null) {
  const semantic = messages.some((m) => m && m.contextOnly === undefined && 'replyToMessageId' in m);
  if (!semantic) return messages;
  const ids = batchSectionIds(queryText);
  if (Array.isArray(targetMessageIds) && targetMessageIds.length) ids.target = new Set(targetMessageIds.map(String));
  const byId = new Map(messages.map((m) => [String(m?.messageId ?? ''), m]));
  const tail = (id) => String(id ?? '').split(':').pop();
  return messages.flatMap((m) => {
    const n = tail(m?.messageId);
    const role = ids.target.has(n) ? 'target' : (ids.context.has(n) ? 'context' : null);
    if (!role) return [];
    const r = m.replyToMessageId ? byId.get(String(m.replyToMessageId)) : null;
    return [{
      messageId: n, sentAt: m.sentAt, senderIsBot: m.senderIsBot === true, text: m.text,
      contextOnly: role === 'context',
      ...(r ? { replyTo: { messageId: tail(r.messageId), senderIsBot: r.senderIsBot === true, text: r.text } } : {}),
    }];
  });
}

function recallFocusAndWindow(rawMessages, chatId, queryText = '', targetMessageIds = null) {
  if (!Array.isArray(rawMessages) || !rawMessages.length) return null;
  const messages = shapeRecallMessages(rawMessages, queryText, targetMessageIds);
  const focusMessages = messages.filter((m) => !m?.contextOnly && m?.senderIsBot !== true && squash(m?.text));
  if (!focusMessages.length) return null; // 只有 bot 的批照旧走原路
  const key = String(chatId || '');
  const focusTs = Math.max(...focusMessages.map(messageTs));
  const focusTexts = new Set(focusMessages.map((m) => squash(m.text)));
  const store = (recentHumanByChat.get(key) || []).slice();
  const known = new Set(store.map((entry) => entry.key));
  for (const m of messages) {
    if (m?.senderIsBot === true) continue;
    const text = squash(m?.text);
    if (!text) continue;
    const id = String(m?.messageId ?? `${messageTs(m)}:${text.slice(0, 40)}`);
    if (known.has(id)) continue;
    known.add(id);
    store.push({ ts: messageTs(m), text, key: id });
  }
  store.sort((a, b) => a.ts - b.ts);
  const kept = store.filter((entry) => focusTs - entry.ts <= WINDOW_MS).slice(-64);
  if (key) recentHumanByChat.set(key, kept);
  const seen = new Set();
  const lines = [];
  for (const entry of kept) {
    if (entry.ts > focusTs || focusTexts.has(entry.text) || seen.has(entry.text)) continue;
    seen.add(entry.text);
    lines.push(entry.text);
  }
  const window = lines.slice(-WINDOW_MAX_LINES);
  for (const m of focusMessages) {
    const reply = squash(m?.replyTo?.text);
    if (reply && !focusTexts.has(reply) && !seen.has(reply)) {
      seen.add(reply);
      window.push(reply);
    }
  }
  return { focus: focusMessages.map((m) => String(m.text)).join('\n'), window };
}

module.exports = { recallFocusAndWindow, groupTriggerText, splitPrelude, recallQueryText };
