// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const path = require('node:path');
const { redactTelegramId } = require('../../../core/contracts/telegram-log-redact.cjs');

function createGroupContext({ directory, readState, writeState }) {
  // 安静模式下没点名的消息也应进入被动缓冲，否则下次被唤醒时角色缺少前情。
  // 消息按 messageId 存入容量受限的环形缓冲。只附游标之后的增量，避免相邻批次重复展示。
  // 游标持久化以支持重启恢复。缓冲留出足够容量，避免机器人连续聊天且角色被节拍器挡住时过早挤掉前情。
  const GROUP_CONTEXT_RING_SIZE = 120;   // 缓冲最多留几条
  const GROUP_CONTEXT_COLD_START_COUNT = 15;   // 游标缺失/冷启动时展示最近几条
  const GROUP_CONTEXT_CURSORS_FILE = path.join(directory, 'group-context-cursors.json');
  const groupPassiveHistory = new Map();   // chatId -> [{msgId, ts, sender, text}]
  // 被动缓冲落盘，避免桥重启时丢失被节拍器拦下且尚未带入模型上下文的消息。
  const GROUP_PASSIVE_FILE = path.join(directory, 'group-passive-history.json');
  try {
    const raw = JSON.parse(readState(GROUP_PASSIVE_FILE) || '{}');
    for (const [chat, list] of Object.entries(raw)) {
      if (Array.isArray(list)) groupPassiveHistory.set(chat, list.filter((m) => m && Number(m.msgId)).slice(-120));
    }
  } catch (error) {
    console.error(`[group-context] 读取被动缓冲失败，从空缓冲开始: ${diagnosticError(error)}`);
  }
  let groupPassiveSaveTimer = null;
  let groupPassiveDirty = false;
  function saveGroupPassiveSoon() {
    groupPassiveDirty = true;
    if (groupPassiveSaveTimer) return;
    groupPassiveSaveTimer = setTimeout(() => {
      groupPassiveSaveTimer = null;
      try { writeState(GROUP_PASSIVE_FILE, JSON.stringify(Object.fromEntries(groupPassiveHistory))); groupPassiveDirty = false; }
      catch (error) { console.error(`[group-context] 被动缓冲落盘失败: ${diagnosticError(error)}`); }
    }, 1000);
    groupPassiveSaveTimer.unref?.();
  }
  // shown 表示已经拼进批次的边界，避免正常路径重复展示。confirmed 表示批次确已成功送达的边界。
  // 批次生成失败或被丢弃时回滚 shown 到 confirmed，让下一批补上未确认的前情。必要时容许重现同一段，避免漏记。
  const groupContextCursors = new Map();   // chatId -> { shown, confirmed }
  try {
    const raw = JSON.parse(readState(GROUP_CONTEXT_CURSORS_FILE) || '{}');
    for (const [k, v] of Object.entries(raw)) {
      if (Number.isFinite(Number(v))) {
        // 旧格式（单 number）迁移：当作两者相等
        groupContextCursors.set(k, { shown: Number(v), confirmed: Number(v) });
      } else if (v && Number.isFinite(Number(v.shown)) && Number.isFinite(Number(v.confirmed))) {
        groupContextCursors.set(k, { shown: Number(v.shown), confirmed: Number(v.confirmed) });
      }
    }
  } catch (error) {
    console.error(`[group-context] 读取游标文件失败，使用空游标: ${diagnosticError(error)}`);
  }
  function saveGroupContextCursors() {
    writeState(GROUP_CONTEXT_CURSORS_FILE, JSON.stringify(Object.fromEntries(groupContextCursors)));
  }
  function rememberGroupPassive(chatId, entry) {
    let buf = groupPassiveHistory.get(chatId);
    if (!buf) { buf = []; groupPassiveHistory.set(chatId, buf); }
    // 按 msgId 去重：durable retry 重放同一条消息时不重复入账
    if (entry.msgId && buf.some((m) => m.msgId === entry.msgId)) return;
    buf.push(entry);
    if (buf.length > GROUP_CONTEXT_RING_SIZE) buf.shift();
    saveGroupPassiveSoon();
  }
  // 只读增量：游标存在 → 只取 msgId 大于 shown 的（新内容）；游标不存在（冷启动，
  // 这个群从没触发过）→ 退回展示最近 N 条。不清空缓冲，缓冲按容量自然滚动。
  function deltaGroupContext(chatId) {
    const buf = groupPassiveHistory.get(chatId) || [];
    if (!buf.length) return '';
    const cursor = groupContextCursors.get(chatId);
    const toShow = cursor == null
      ? buf.slice(-GROUP_CONTEXT_COLD_START_COUNT)
      : buf.filter((m) => m.msgId > cursor.shown);
    if (!toShow.length) return '';
    const lines = toShow.map((m) => `[${m.ts}] ${m.sender}: ${m.text}`).join('\n');
    const note = cursor == null
      ? '[这是这个群最近的对话——之前没触发过你，先补上最近这些：]'
      : '[你上一轮回复之后（或没被点名期间），这个群发生的对话：]';
    return `${note}\n${lines}\n[以上是前情，接下来是本次触发的消息：]\n`;
  }
  function getGroupCursor(chatId) {
    let cursor = groupContextCursors.get(chatId);
    if (!cursor) { cursor = { shown: 0, confirmed: 0 }; groupContextCursors.set(chatId, cursor); }
    return cursor;
  }
  // shown 推进：消息拼进批次时调用，只推到这条消息自己的 msgId（不推缓冲最大值——
  // 被限流记档但没进批的消息不能被跳过）。
  function advanceGroupContextCursor(chatId, msgId) {
    const id = Number(msgId) || 0;
    if (!id) return;
    const cursor = getGroupCursor(chatId);
    if (id <= cursor.shown) return;
    cursor.shown = id;
    saveGroupContextCursors();
  }
  // confirmed 推进：这批消息的回复真正发送成功后调用——只有送到他眼前的才算数。
  function confirmGroupContextCursor(chatId, batch) {
    const maxId = (batch || []).reduce((max, m) => Math.max(max, Number(m.messageId) || 0), 0);
    if (!maxId) return;
    const cursor = getGroupCursor(chatId);
    if (maxId > cursor.confirmed) {
      cursor.confirmed = maxId;
      if (cursor.shown < cursor.confirmed) cursor.shown = cursor.confirmed;
      saveGroupContextCursors();
    }
  }
  // shown 回滚：批被丢弃/生成失败时调用——未确认的段落重新打开，下一批前情补上。
  function rollbackGroupContextCursor(chatId, reason) {
    const cursor = groupContextCursors.get(chatId);
    if (!cursor || cursor.shown <= cursor.confirmed) return;
    console.log(`[group-context] 回滚 shown 游标 chat=${redactTelegramId(chatId)} ${cursor.shown} -> ${cursor.confirmed}（${reason}）`);
    cursor.shown = cursor.confirmed;
    saveGroupContextCursors();
  }
  function flushPassiveHistory() {
    if (groupPassiveDirty) writeState(GROUP_PASSIVE_FILE, JSON.stringify(Object.fromEntries(groupPassiveHistory)));
  }
  function close() {
    if (groupPassiveSaveTimer) { clearTimeout(groupPassiveSaveTimer); groupPassiveSaveTimer = null; }
    flushPassiveHistory();
  }
  return { rememberGroupPassive, deltaGroupContext, advanceGroupContextCursor,
    confirmGroupContextCursor, rollbackGroupContextCursor, flushPassiveHistory, close };
}

module.exports = { createGroupContext };
