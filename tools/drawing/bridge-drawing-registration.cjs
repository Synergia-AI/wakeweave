// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { writeAtomic } = require('../../core/durable/durable-inbox.js');

function withDrawingDeadline(call, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`drawing rpc no answer within ${ms}ms; outcome unknown`), { code: 'DRAWING_RPC_TIMEOUT' })), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(call), deadline]).finally(() => clearTimeout(timer));
}

function createDrawingRegistration({ drawingPort, directory, downloadTelegramImagesRaw, timeoutMs = 10_000, log = console }) {
  async function downloadTelegramImages(msg,options) {
    const result=await downloadTelegramImagesRaw(msg,options);
    const p=msg.photo?.at(-1) ?? msg.document;
    // 这只是给画图服务登记「这张是不是它画的」的旁路；服务停机或不回话时
    // 只记日志，这条消息照常收件，不能因此烧重试次数进死信。
    if (p && drawingPort) {
      try {
        if (await withDrawingDeadline(() => drawingPort.knownDownload(p.file_id,p.file_unique_id), timeoutMs)) {
          for (const entry of result.images) await withDrawingDeadline(() => drawingPort.trackDownload(p.file_id,p.file_unique_id,fs.readFileSync(entry.path)), timeoutMs);
        }
      } catch (error) {
        log.error(`[drawing] 下载登记没做成，不影响这条消息收件：${error.code || ''} ${error.message}`);
        // 登记是 denyLegacy 认出托管画的依据，不能悄悄丢：只记指纹进待补清单，出站附件检查前补做。
        try {
          rememberPendingDrawingRegistration(p.file_id, p.file_unique_id,
            result.images.map(entry => createHash('sha256').update(fs.readFileSync(entry.path)).digest('hex')));
        } catch (recordError) {
          log.error(`[drawing] 待补登记清单没记上：${recordError.message}`);
        }
      }
    }
    return result;
  }
  // 登记没做成的下载，只记 file_id、file_unique_id 和每份字节的 sha256（不存内容），原子写。
  // 清单坏了当空清单并记日志，不影响收发。
  const DRAWING_PENDING_REGISTRATION_FILE = path.join(directory, '.drawing-registration-pending.json');
  function readPendingDrawingRegistrations() {
    let raw;
    try { raw = fs.readFileSync(DRAWING_PENDING_REGISTRATION_FILE, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') log.error(`[drawing] 待补登记清单读不了，按空清单处理：${error.message}`);
      return [];
    }
    try {
      const entries = JSON.parse(raw)?.entries;
      if (!Array.isArray(entries)) throw new Error('entries 不是数组');
      return entries.filter(e => e && typeof e.fileId === 'string' && Array.isArray(e.sha256));
    } catch (error) {
      log.error(`[drawing] 待补登记清单坏了，按空清单处理：${error.message}`);
      return [];
    }
  }
  function writePendingDrawingRegistrations(entries) {
    writeAtomic(DRAWING_PENDING_REGISTRATION_FILE, `${JSON.stringify({ version: 1, entries })}\n`);
  }
  function rememberPendingDrawingRegistration(fileId, fileUniqueId, sha256) {
    const entries = readPendingDrawingRegistrations().filter(e => e.fileUniqueId !== fileUniqueId);
    entries.push({ fileId, fileUniqueId, sha256, at: new Date().toISOString() });
    writePendingDrawingRegistrations(entries);
  }
  // 出站附件检查前：要发的字节在待补清单里，就先补做登记；画图服务仍不可达时直接抛出，
  // 和 denyLegacy 自己不可达时一样（这次附件不发）。补成后从清单去掉，再照常走 denyLegacy。
  async function catchUpPendingDrawingRegistration(bytes) {
    const entries = readPendingDrawingRegistrations();
    if (!entries.length) return;
    const sha = createHash('sha256').update(bytes).digest('hex');
    const hit = entries.find(e => e.sha256.includes(sha));
    if (!hit) return;
    if (await drawingPort.knownDownload(hit.fileId, hit.fileUniqueId)) await drawingPort.trackDownload(hit.fileId, hit.fileUniqueId, bytes);
    const left = hit.sha256.filter(h => h !== sha);
    writePendingDrawingRegistrations(readPendingDrawingRegistrations()
      .map(e => e.fileUniqueId === hit.fileUniqueId ? { ...e, sha256: left } : e)
      .filter(e => e.sha256.length));
    log.log(`[drawing] 补做了一次下载登记 file_unique_id=${hit.fileUniqueId}`);
  }
  async function checkLegacyUpload(bytes) {
    if (!drawingPort) return;
    await catchUpPendingDrawingRegistration(bytes);
    await drawingPort.denyLegacy(bytes);
  }
  return { downloadTelegramImages, checkLegacyUpload };
}

module.exports = { createDrawingRegistration, withDrawingDeadline };
