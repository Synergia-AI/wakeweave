// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');

const GiB = 1024 ** 3;
const DEFAULT_ATTACHMENT_BUDGET = Object.freeze({ globalBytes: 8 * GiB, groupBytes: 2 * GiB, diskReserveBytes: 4 * GiB, cleanup: false });
const INVENTORY_RECHECK_MS = 2_000;
const GROUP_LIMIT = '逐群上限';
const GLOBAL_LIMIT = '全局上限';
const DISK_RESERVE = '收件账、状态与对话记录的磁盘预留';

const budgetFailures = new WeakSet();
function budgetError(reason) {
  const error = Object.assign(new Error(`附件缓存预算不足（${reason}），仅此附件未接收，消息继续处理。`), {
    code: 'ATTACHMENT_CACHE_BUDGET', telegramStage: 'cache-budget',
  });
  budgetFailures.add(error);
  return error;
}

function cacheIdentity(name) {
  // Bot API 的旧文件名包含时间戳。适配器的确定性文件名没有时间戳。
  const match = /^\d+-(-?\d+)-(\d+)-[a-f0-9]{16}(?:[.-]|$)/.exec(name)
    || /^(-?\d+)-(\d+)-[a-f0-9]{20}(?:[.-]|$)/.exec(name);
  return match ? { chatId: match[1], messageKey: `${match[1]}:${match[2]}` } : {};
}

function availableBytes(directory) {
  const { bavail, bsize } = fs.statfsSync(directory);
  return { free: bavail * bsize, block: bsize };
}

function createAttachmentBudget({ directories, protectedPaths, readDisk = availableBytes, log = () => {},
  globalBytes = DEFAULT_ATTACHMENT_BUDGET.globalBytes, groupBytes = DEFAULT_ATTACHMENT_BUDGET.groupBytes,
  diskReserveBytes = DEFAULT_ATTACHMENT_BUDGET.diskReserveBytes, cleanup = DEFAULT_ATTACHMENT_BUDGET.cleanup }) {
  const roots = directories.map(dir => path.resolve(dir));
  let entries = null;
  let nextInventoryRecheckAt = 0;
  let usedBytes = 0;
  const usedByChat = new Map();
  const reservations = new Set();
  const groupId = id => /^-\d+$/.test(id) ? id : null;

  function account(entry, sign) {
    usedBytes += sign * entry.size;
    if (groupId(entry.chatId)) {
      const next = (usedByChat.get(entry.chatId) || 0) + sign * entry.size;
      if (next) usedByChat.set(entry.chatId, next);
      else usedByChat.delete(entry.chatId);
    }
  }

  function inventory() {
    const found = new Map();
    for (const dir of roots) {
      let files;
      try { files = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const file of files) {
        if (!file.isFile()) continue;
        const filePath = path.join(dir, file.name);
        const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
        if (stat?.isFile()) found.set(filePath, { path: filePath, size: stat.size, at: stat.mtimeMs, ...cacheIdentity(file.name) });
      }
    }
    usedBytes = 0;
    usedByChat.clear();
    for (const entry of found.values()) account(entry, 1);
    entries = found;
  }

  function shortage(token, bytes) {
    let pending = 0, groupPending = 0;
    const group = groupId(token.chatId);
    const { free, block } = readDisk(token.dir);
    let diskPending = 0;
    for (const other of reservations) {
      if (other === token) continue;
      pending += other.bytes;
      diskPending += Math.ceil(other.bytes / block) * block;
      if (group && other.chatId === group) groupPending += other.bytes;
    }
    // 磁盘预留优先判断，避免同时超过缓存额度时先删旧件。
    if (free - diskPending - Math.ceil(bytes / block) * block < diskReserveBytes) return { reason: DISK_RESERVE, free };
    if (group && (usedByChat.get(group) || 0) + groupPending + bytes > groupBytes) return { reason: GROUP_LIMIT };
    if (usedBytes + pending + bytes > globalBytes) return { reason: GLOBAL_LIMIT };
    return null;
  }

  function reclaim(token, bytes) {
    inventory();
    let issue = shortage(token, bytes);
    if (!issue || issue.reason === DISK_RESERVE) return issue;
    const { paths, messages } = protectedPaths();
    for (const other of reservations) messages.add(other.messageKey);
    const candidates = [...entries.values()].filter(entry => entry.messageKey && entry.size
      && !paths.has(entry.path) && !messages.has(entry.messageKey) && entry.messageKey !== token.messageKey);
    candidates.sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
    function sweep(reason) {
      let freedBytes = 0, count = 0;
      for (const entry of candidates) {
        if (issue?.reason !== reason) break;
        if (!entries.has(entry.path) || (reason === GROUP_LIMIT && entry.chatId !== token.chatId)) continue;
        try { fs.unlinkSync(entry.path); }
        catch (error) {
          if (error.code !== 'ENOENT') {
            log(`[telegram-media] 缓存清理失败：${diagnosticError(error)}`);
            continue;
          }
        }
        entries.delete(entry.path);
        account(entry, -1);
        freedBytes += entry.size;
        count++;
        issue = shortage(token, bytes);
      }
      if (count) log(`[telegram-media] 清理未引用缓存 files=${count} bytes=${freedBytes}`);
    }
    if (issue.reason === GROUP_LIMIT) sweep(GROUP_LIMIT);
    if (issue?.reason === GLOBAL_LIMIT) sweep(GLOBAL_LIMIT);
    return issue;
  }

  function admit(token, bytes, allowCleanup) {
    try {
      const needsInventory = !entries;
      if (needsInventory) inventory();
      let issue = shortage(token, bytes);
      if (issue && issue.reason !== DISK_RESERVE) {
        if (cleanup === true && allowCleanup) {
          issue = reclaim(token, bytes);
        } else if (!needsInventory && performance.now() >= nextInventoryRecheckAt) {
          // 运行中人工迁走的附件也会释放额度。短时间内连续拒收共用这一份盘点。
          try { inventory(); }
          finally { nextInventoryRecheckAt = performance.now() + INVENTORY_RECHECK_MS; }
          issue = shortage(token, bytes);
        }
      }
      if (!issue) return;
      if (issue.reason === DISK_RESERVE) {
        log(`[telegram-media] 磁盘预留不足 free_bytes=${issue.free} reserve_bytes=${diskReserveBytes} attachment_bytes=${bytes}`);
      }
      throw budgetError(issue.reason);
    } catch (error) {
      if (error.code === 'ATTACHMENT_CACHE_BUDGET') throw error;
      log(`[telegram-media] 无法核对缓存预算：${diagnosticError(error)}`);
      throw budgetError('暂时无法核对缓存或恢复记录');
    }
  }

  function reserve(message, dir, bytes) {
    const chatId = String(message.chat?.id);
    const token = { chatId, messageKey: `${chatId}:${message.message_id}`, dir, bytes };
    admit(token, bytes, true);
    reservations.add(token);
    return {
      write(filePath, buffer, store) {
        // 返回的体积可能与 getFile 不同。同步复查后写盘，途中无其他下载能取得同一份额度。
        admit(token, buffer.length, buffer.length > token.bytes);
        try {
          store(filePath, buffer);
        } catch (error) {
          entries = null; // 下一次预留重新统计，计入失败留下的 .part。
          throw error;
        }
        const absolute = path.resolve(filePath);
        const prior = entries.get(absolute);
        if (prior) account(prior, -1);
        const entry = { path: absolute, size: buffer.length, at: Date.now(), chatId, messageKey: token.messageKey };
        entries.set(absolute, entry);
        account(entry, 1);
      },
      release() { reservations.delete(token); },
    };
  }
  return { reserve };
}

module.exports = { isBudgetFailure: error => budgetFailures.has(error), createAttachmentBudget, DEFAULT_ATTACHMENT_BUDGET };
