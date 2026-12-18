// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 模型交正文，桥把它变成历史、发布计划和重放共用的旧信封。
// 只在行首认控制词。引用、围栏里的示例和行中文字不解释。
const MARK = /^\[\s*(回复|全群|沉默|表情)\s*(?:[:：]\s*([^\]\n]*))?\]/u;
const STICKER = /^\[\s*(?:贴纸|sticker)\s*[:：][^\]\n]{1,40}\]$/iu;
const PRIVATE = /^[\[【]\s*(?:感受|驱动|念头|了结|heartbeat|look)(?=[:：\]】\s]|$)/iu;
// 一次回复默认只发一条：换行和空行都留在同一条里。每多一条都算一次 bot 连发，
// 会把家里其他 bot 的防刷屏额度用光。只有回复标记指向不同的人或消息时才分开发，
// 连贴纸在内最多两条。多出来的正文并进最后一条，正文一个字不丢；正文占满时贴纸不再另发。
const MAX_BUBBLES = 2;

// 围栏要有收尾行才算数。没收尾的、写在一行里的三反引号都当普通正文，
// 否则后面的回复标记和 [感受] 会被当成代码原样发进群。
function closingFence(line, lines, index) {
  const mark = line.match(/^(?:(`{3,})[^`]*|(~{3,}).*)$/u);
  if (!mark) return null;
  const fence = mark[1] ?? mark[2];
  const closing = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`, 'u');
  return lines.some((next, at) => at > index && closing.test(next)) ? closing : null;
}

function isSticker(reply) {
  return STICKER.test(reply.text.trim());
}

function capReplies(items) {
  const bodies = items.filter(item => item.text);
  const texts = bodies.filter(item => !isSticker(item));
  const kept = new Set(texts.slice(0, MAX_BUBBLES));
  const last = texts[MAX_BUBBLES - 1];
  const merged = last && { ...last, text: [last, ...texts.slice(MAX_BUBBLES)].map(item => item.text).join('\n\n') };
  let stickerSlots = MAX_BUBBLES - kept.size;
  return bodies.flatMap(item => {
    if (kept.has(item)) return [item === last ? merged : item];
    if (isSticker(item) && stickerSlots > 0) {
      stickerSlots -= 1;
      return [item];
    }
    return [];
  });
}

function privateNote(lines) {
  const note = {};
  const prose = [];
  for (const line of lines) {
    const match = line.trim().match(/^\[(驱动|念头|了结)[:：]([^\]]+)\]\s*(.*)$/u);
    if (!match) {
      prose.push(line);
      continue;
    }
    const [, kind, fields, text] = match;
    const [name, second, third] = fields.split(/[:：]/u).map(value => value.trim());
    if (kind === '了结') (note.settleThoughts ??= []).push(name);
    if (kind === '驱动' && text && second && Number.isFinite(Number(second))) {
      (note.stateDelta ??= []).push({ drive: name, delta: Number(second), fact: text, reason: text });
    }
    if (kind === '念头' && text && second && third && Number.isFinite(Number(third))) {
      (note.thoughtTouches ??= []).push({ topicKeys: [name], drive: second, strength: Number(third), text });
    }
  }
  const experience = prose.join('\n').trim();
  if (experience) note.experience = experience;
  return Object.keys(note).length ? note : undefined;
}

function naturalDraft(text, ids) {
  const latest = ids.at(-1) ?? null;
  let target = latest;
  // 按出现顺序收正文段和贴纸。正文段只在回复标记换了指向时才另起一段，空行不切。
  const items = [];
  let open = null;
  let silent = false;
  let react;
  let heartbeat;
  let closing = null;
  const lines = text.split(/\r?\n/u);
  function push(line) {
    if (!open || (open.replyToMessageId !== target && open.lines.some(value => value.trim()))) {
      open = { replyToMessageId: target, lines: [] };
      items.push(open);
    } else open.replyToMessageId = target;
    open.lines.push(line);
  }
  for (const [index, original] of lines.entries()) {
    let line = original.trimStart();
    if (closing) {
      push(original);
      if (closing.test(original)) closing = null;
      continue;
    }
    if (!line) {
      if (open) open.lines.push('');
      continue;
    }
    let mark;
    while ((mark = MARK.exec(line))) {
      const [, key, arg] = mark;
      if (key === '回复' || key === '全群') {
        const id = /^#?\d+$/u.test(arg ?? '') ? Number(arg.replace('#', '')) : null;
        target = key === '全群' ? null : ids.includes(id) ? id : latest;
      } else {
        silent = true;
        if (key === '表情' && arg?.trim()) react = arg.trim();
      }
      line = line.slice(mark[0].length).trimStart();
    }
    if (!line) continue;
    // 感受必须放在末尾。其后即使有换行或坏字段也不送群。
    if (PRIVATE.test(line)) {
      const first = line.replace(/^[\[【]\s*感受\s*[\]】]/u, '');
      heartbeat = privateNote([first, ...lines.slice(index + 1)]);
      break;
    }
    if (STICKER.test(line)) {
      items.push({ text: line.trim(), replyToMessageId: target });
      continue;
    }
    closing = closingFence(line, lines, index);
    push(line === original.trimStart() ? original : line);
  }
  const replies = capReplies(items.map(item => item.lines
    ? { text: item.lines.join('\n').trim(), replyToMessageId: item.replyToMessageId }
    : item));
  if (!replies.length && !silent) return null;
  return { replies, ...(!replies.length && react ? { react } : {}), ...(heartbeat ? { heartbeat } : {}) };
}

function groupDraft(raw, allowed = []) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const ids = allowed.map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
  const inner = text.match(/^```[\w-]*\s*([\s\S]*?)\s*```$/u)?.[1]?.trim() ?? text;
  // 有些老窗在信封前后加了一句说明。不能把夹在中间的私稿和工具账当作正文。
  const first = inner.indexOf('{');
  const last = inner.lastIndexOf('}');
  const wrapped = first >= 0 && /["'](?:look|replies|heartbeat|publicText|tool_calls|stateDelta|thoughtTouches|deliveryRefs)["']\s*:/u.test(inner);
  const candidate = wrapped && last > first && !/^\[\s*\{/u.test(inner) ? inner.slice(first, last + 1) : inner;
  if (/^[{[]/u.test(candidate)) {
    let value;
    try { value = JSON.parse(candidate); } catch { /* 下面区分旧信封与普通正文 */ }
    if (value && typeof value === 'object') {
      if (['completed_tool_calls', 'completed_tool_result', 'completed_tool_exchange'].includes(value.kind)
          || 'publicText' in value || 'tool_calls' in value) return null;
      const items = Array.isArray(value) ? value : value.replies;
      if (Array.isArray(items) && (!Array.isArray(value) || items.some(item => item?.text || typeof item === 'string'))) {
        const bodies = [];
        for (const item of items) {
          const body = typeof item === 'string' ? item : item?.text;
          if (typeof body !== 'string') continue;
          const id = Number.isSafeInteger(item?.replyToMessageId) ? item.replyToMessageId : null;
          bodies.push({ text: body.trim(), replyToMessageId: ids.includes(id) ? id : null });
        }
        const replies = capReplies(bodies);
        if (items.length && !replies.length) return null;
        const draft = {};
        if (typeof value.look === 'string') draft.look = value.look;
        draft.replies = replies;
        if (typeof value.react === 'string' && value.react.trim()) draft.react = value.react.trim();
        if (value.heartbeat !== undefined) draft.heartbeat = value.heartbeat;
        return draft;
      }
    }
  }
  // 破损的旧私稿不能当作正文。交回已有的有界纠正路径。
  if (wrapped) return null;
  return naturalDraft(text, ids);
}

module.exports = { groupDraft };
