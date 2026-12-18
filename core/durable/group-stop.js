// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { hash } = require('node:crypto');
const indexes = new WeakMap();

function index(inbox) {
  if (!indexes.has(inbox)) indexes.set(inbox, { updates: new Set(), turns: new Map() });
  return indexes.get(inbox);
}

function indexGroupStop(inbox, record) {
  if (!record.operationKey.startsWith('group-stop:')) return;
  const { updates, turns } = index(inbox);
  for (const id of record.result.updateIds) updates.add(id);
  for (const turn of record.result.turnIds) turns.set(turn, record.result.chatId);
}

function stoppedUpdate(inbox, id) {
  return indexes.get(inbox)?.updates.has(Number(id)) === true;
}

function stoppedTurn(inbox, turnId, chatId) {
  const chat = indexes.get(inbox)?.turns.get(turnId);
  return chat !== undefined && (chatId === undefined || String(chatId) === chat);
}

// 一条原子记录同时覆盖冻结批、正在重试的旧批和未定型的尾部。按成员保存，
// 后来解除静默也不改变它们的决定。群的实时入口已按聊天串行。
function recordGroupStop(inbox, message) {
  const chatId = String(message.chatId);
  const stopId = Number(message.updateId);
  if (!Number.isSafeInteger(stopId) || !inbox.markOperationResult) return;
  const key = 'group-stop:' + stopId;
  if (inbox.getOperationResult(key)) return;
  const updateIds = new Set();
  const batches = new Set();
  // 死信也可以重排。只读索引头，不加载原文及附件。
  const before = new Set();
  for (const entry of inbox.states.headers()) {
    const id = Number(entry.updateId);
    if (id === stopId) break;
    before.add(id);
    if (entry.state === 'done') continue;
    const update = entry.update ?? inbox.updates.header(id);
    if (String(update?.message?.chat?.id) !== chatId || stoppedUpdate(inbox, id)) continue;
    updateIds.add(id);
    const batch = inbox.groupBatchForUpdate(id);
    if (batch) batches.add(batch);
  }
  // 主稿已结案时，定时投递仍可能持有同轮独立信。只增加轮次索引，不重复保留完成件正文。
  for (const batch of inbox.groupBatches.values()) {
    if (String(batch.chatId) === chatId && batch.updateIds.every(id => before.has(Number(id)))) batches.add(batch);
  }
  const turns = new Set(inbox.heartbeatReceiptRecovery?.groupTurns(chatId));
  for (const batch of batches) {
    if (batch.updateIds.some(id => updateIds.has(Number(id)))) {
      for (const id of batch.updateIds) updateIds.add(Number(id));
    }
    // 与请求上下文和前台发布共用输入顺序，不能取按编号排序的冻结索引。
    const ids = [...new Set(batch.messages.map(item => String(item.updateId)))].slice(0, 100);
    const turn = 'foreground:' + hash('sha256', JSON.stringify(ids));
    turns.add(turn);
  }
  const turnIds = [...turns].filter(turn => !stoppedTurn(inbox, turn));
  inbox.markOperationResult(key, stopId, { chatId, updateIds: [...updateIds], turnIds });
}

module.exports = { indexGroupStop, recordGroupStop, stoppedUpdate, stoppedTurn };
