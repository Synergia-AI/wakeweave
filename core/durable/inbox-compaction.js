// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { writeAtomic } = require('./inbox-journal-io');
const { InboxRecordIndex, InboxRecordLocation, stateHeader } = require('./inbox-record-index');

function readCompactFloor(filePath, floorFile) {
  // 「压完仍超限、长到 1.25 倍再压」的门槛原来只在内存里，桥一重启就归零。
  // 重启时重置门槛会让收件档反复整份重写。
  // 门槛记在旁边的小文件里，重启接着用；小文件没有、坏了，或者收件档比上次压完时还小（换过文件），就照原样。
  try {
    const saved = JSON.parse(fs.readFileSync(floorFile, 'utf8'));
    const size = fs.statSync(filePath).size;
    if (Number.isSafeInteger(saved?.floor) && saved.floor > 0 && Number.isSafeInteger(saved?.compactedBytes)
        && size >= saved.compactedBytes) return saved.floor;
  } catch (_) { /* 照原样：下一次检查超限就压 */ }
  return 0;
}

function retainedRows(inbox) {
  const sorted = [...inbox.states.headers()].sort((a, b) => Number(a.updateId) - Number(b.updateId));
  // Only successful completion is evictable. A dead-letter still owns an
  // undelivered update and its causal receipts until explicit operator resolution.
  const unresolved = sorted.filter((entry) => entry.state !== 'done'
    || inbox.inflight.has(Number(entry.updateId)));
  const doneLimit = 5000;
  const recentDone = sorted.filter((entry) => entry.state === 'done').slice(-doneLimit);
  const retainedIds = new Set([...unresolved, ...recentDone].map((entry) => Number(entry.updateId)));
  // 停止是对整批的耐久决定。被取消的原件即使已完成，也要能按停止记录核对。
  for (const record of inbox.operationResults.values()) {
    if (!record.operationKey.startsWith('group-stop:')) continue;
    retainedIds.add(record.updateId);
    for (const id of record.result.updateIds) retainedIds.add(id);
  }
  // Pending edits include their actual body and the causal original; neither is disposable
  // simply because the original finished while the edit was waiting. Keep completed edit
  // markers for the same recent-done horizon even if no ordinary model turn was generated.
  const editIntents = [...inbox.operationResults.values()].filter(r =>
    r.operationKey.startsWith('owner-edit:') && r.operationKey.endsWith(':intent')).sort((a,b) => b.updateId-a.updateId);
  for (const [index,r] of editIntents.entries()) {
    const done = inbox.getOperationResult(`owner-edit:${r.updateId}:done`);
    if (!done || index < doneLimit) retainedIds.add(r.updateId);
    if (!done && r.result.parentId != null) retainedIds.add(r.result.parentId);
  }
  // Retain whole prepared batches, including already-done siblings: retry must
  // use the original membership and receipts, never synthesize a smaller batch.
  let changed;
  do {
    changed = false;
    for (const batch of [...inbox.groupBatches.values(), ...inbox.albumBatches.values()]) {
      if (!batch.updateIds.some((id) => retainedIds.has(Number(id)))) continue;
      for (const id of batch.updateIds.map(Number)) {
        if (!retainedIds.has(id)) { retainedIds.add(id); changed = true; }
      }
    }
  } while (changed);
  // 群内按首次收件顺序保留停止边界。私聊等其他记录沿用原先按编号排列的位置。
  const states = sorted.filter(entry => retainedIds.has(Number(entry.updateId)));
  const group = entry => {
    const update = entry.update ?? inbox.updates.header(Number(entry.updateId));
    return Number(update?.message?.chat?.id) < 0;
  };
  const ordered = [...inbox.states.headers()].filter(entry => retainedIds.has(Number(entry.updateId)) && group(entry));
  let next = 0;
  for (let i = 0; i < states.length; i++) {
    if (group(states[i])) states[i] = ordered[next++];
  }
  const deliveries = [...new Set(inbox.deliveries.values())]
    .filter((entry) => (entry.updateIds || []).some((id) => retainedIds.has(Number(id))));
  const outboundAttempts = [...new Set(inbox.outboundAttempts.values())]
    .filter((entry) => (entry.updateIds || []).some((id) => retainedIds.has(Number(id))));
  const batches = [...inbox.groupBatches.values()]
    .filter((entry) => entry.updateIds.some((id) => retainedIds.has(Number(id))));
  const albums = [...inbox.albumBatches.values()]
    .filter((entry) => entry.updateIds.some((id) => retainedIds.has(Number(id))));
  const operations = [...inbox.operationResults.values()]
    .filter((entry) => retainedIds.has(Number(entry.updateId)));
  return { unresolvedCount: unresolved.length, states, outboundAttempts, deliveries, batches, albums, operations };
}

function receiptIndex(rows) {
  const index = new Map();
  for (const entry of rows) {
    for (const id of entry.updateIds) index.set(`${Number(id)}:${entry.deliveryKey}`, entry);
  }
  return index;
}

// 调用方持有当前代。临时账使用独立的原文位置，只有主账改名成功才能发布这些位置。
function rewriteInbox(inbox, retained, withUpdate) {
  const { states, outboundAttempts, deliveries, batches, albums, operations } = retained;
  // Activity observations are a separate projection, not pending model turns.
  // Preserve original timestamps even after their completed raw update is evicted.
  const nextStates = new InboxRecordIndex(), nextUpdates = new InboxRecordIndex(true);
  let next;
  // 相册记录排在状态行之后，重开时由冻结原文覆盖独立的原文索引。
  const frozenOriginals = new Map();
  for (const batch of albums) {
    if (batch.state === 'album-batch') {
      for (const update of batch.updates) frozenOriginals.set(Number(update.update_id), update);
    }
  }
  const publish = [];
  let offset = 0;
  writeAtomic(inbox.filePath, write => {
    const appendLine = line => {
      write(line + '\n');
      offset += Buffer.byteLength(line) + 1;
    };
    for (const entry of inbox.recordType.retainedRecords()) {
      if (!inbox.recordType.writeSnapshot?.(entry, inbox.filePath, offset, publish, appendLine)) {
        appendLine(JSON.stringify(entry));
      }
    }
    for (const head of states) {
      const id = Number(head.updateId);
      const current = inbox.states.get(id);
      const entry = withUpdate(current);
      const line = JSON.stringify(entry);
      // 热写对象可以含 undefined 等不入 JSON 的字段，旧实现会保留它们直到重开。
      const keepHot = head === current && entry.update && !isDeepStrictEqual(entry, JSON.parse(line));
      if (keepHot) {
        nextStates.set(id, entry);
        nextUpdates.set(id, entry.update);
      } else if (entry.update) {
        const location = new InboxRecordLocation(inbox.filePath, offset, Buffer.from(line));
        const header = stateHeader(entry);
        nextStates.locate(id, location, header);
        const frozen = frozenOriginals.get(id);
        if (frozen && !isDeepStrictEqual(entry.update, frozen)) nextUpdates.set(id, frozen);
        else nextUpdates.locate(id, location, header.update);
      } else nextStates.set(id, entry);
      appendLine(line);
    }
    // 没有独立状态行的成员，也要按各批首次出现的次序补回原文。
    for (const batch of albums) {
      for (const update of batch.updates) {
        const id = Number(update.update_id);
        if (!nextUpdates.has(id)) nextUpdates.set(id, update);
      }
    }
    for (const group of [outboundAttempts, deliveries, batches, albums, operations]) {
      for (const entry of group) appendLine(JSON.stringify(entry));
    }
    // 写完正文再构造凭据映射，缩短两代与编码缓冲同时驻留的时间。
    next = {
      states: nextStates, updates: nextUpdates, groups: batches, albums,
      deliveries: receiptIndex(deliveries), outboundAttempts: receiptIndex(outboundAttempts),
      operationResults: new Map(operations.map(entry => [String(entry.operationKey), entry])),
    };
  });
  // Publish the same projection only after the durable replacement succeeds.
  // Prune all indexes, not just states; otherwise raw updates/receipts leak forever.
  return publishIndexes => {
    for (const apply of publish) apply();
    publishIndexes(next);
  };
}

function compactInbox(inbox, withUpdate, publishIndexes) {
  // Never compact away an invalid activity record and silently turn its
  // unavailable source into a ready-empty one. Ordinary dispatch still works.
  if (inbox.recordType.preventsCompaction()) return;
  let size = 0;
  try { size = fs.statSync(inbox.filePath).size; } catch (_) { return; }
  // 首次分块迁移越过旧门槛，只有原子换代成功后才清除迁移标记。
  // 压完仍超限时等待文件再增大四分之一，避免连续写入反复触发昂贵的同步重写。
  if (!inbox.recordType.needsMigration && size <= Math.max(inbox.maxBytes, inbox.compactFloor || 0)) return;
  const guard = inbox.compactionGuard;
  if (guard && !guard.begin()) return;
  let retained, publish;
  try {
    retained = retainedRows(inbox);
    publish = rewriteInbox(inbox, retained, withUpdate);
  } catch (error) {
    if (!guard) throw error;
    guard.failed(error);
    return;
  }
  // 已改名后的索引发布失败不能吞掉，否则会从新文件的旧位置读取。
  publish(publishIndexes);
  let compacted = 0;
  try { compacted = fs.statSync(inbox.filePath).size; } catch (_) { /* 下次照常检查 */ }
  inbox.compactFloor = compacted > inbox.maxBytes ? Math.round(compacted * 1.25) : 0;
  try {
    const marker = { floor: inbox.compactFloor, compactedBytes: compacted, at: new Date().toISOString() };
    writeAtomic(inbox.compactFloorFile, write => write(`${JSON.stringify(marker)}\n`));
  } catch (_) { /* 记不下来只是下次重启后多压一次 */ }
  guard?.complete();
  inbox.log(`[spool] 安全压缩 ${path.basename(inbox.filePath)}，保留 ${retained.unresolvedCount} 个未解决、${retained.states.length} 个完整 update`
    + (inbox.compactFloor ? `；压完仍有 ${Math.round(compacted / 1048576)}MB，长到 ${Math.round(inbox.compactFloor / 1048576)}MB 再压` : ''));
}

module.exports = { compactInbox, readCompactFloor };
