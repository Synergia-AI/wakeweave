// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { zonedWallClock } = require('../../core/history/memory-time.js');
const { withMemorySyncLock } = require('../cards/period/memory-card-files.js');
const { fsyncDirectoryFor } = require('../../core/history/history-transcript-io.js');

// 折叠日志提取实际档位标记，方便找出被备用档改为委婉转述、需要重折的批次。
function describeFoldRoute(route) {
  if (!route || !route.model) return '';
  const tag = /siliconflow/i.test(String(route.station || '')) ? ' ⚠️兜底档（亲密段可能被净化，待重折）' : '';
  return ` · ${route.station ? `${route.station}:` : ''}${route.model}${tag}`;
}

class HistoryArchive {
  constructor(options, operations) {
    this.options = options;
    this.operations = operations;
  }

  // 改成每次折叠产出一份独立、自成一体的摘要，push 进 summaryHistory[]。只保留
  // 最近 summaryHistoryLimit 份喂给模型上下文；被挤出窗口的更旧摘要不是被删掉，
  // 是归档到 .summary-archive.jsonl（"宁可粗糙，绝不蒸发"原则的延伸）。
  async appendSummary(text, roundCount = null, metadata = {}) {
    await this.operations._mutateState((data) => {
      this._appendSummaryToData(data, text, roundCount, metadata);
      return {};
    });
  }

  _appendSummaryToData(data, text, roundCount = null, metadata = {}) {
    const history = Array.isArray(data.summaryHistory) ? data.summaryHistory : [];
    history.push({
      text: String(text || ''),
      at: new Date().toISOString(),
      roundCount,
      ...(metadata.sourceRange ? { sourceRange: metadata.sourceRange } : {}),
      ...(metadata.provenance ? { provenance: metadata.provenance } : {}),
      ...(metadata.semanticStatus ? { semanticStatus: String(metadata.semanticStatus) } : {}),
      ...(metadata.semanticProjectionId
        ? { semanticProjectionId: String(metadata.semanticProjectionId) }
        : {}),
      ...(Array.isArray(metadata.supportClaimIds)
        ? { supportClaimIds: metadata.supportClaimIds.map(String) }
        : {}),
      ...(Array.isArray(metadata.supportEventIds)
        ? { supportEventIds: metadata.supportEventIds.map(String) }
        : {}),
      // 折叠前核验的结果随摘要一起落盘：verified / unverified / no-packets / disabled。
      // unverified 的那条带着 packetIds 与 nextRetryAt，冷却后据此重试并回头修正。
      ...(metadata.foldVerification
        ? { foldVerification: metadata.foldVerification }
        : {}),
      // 折叠后校对的结果；被改过的摘要留下改前原文，永远能对回去。
      ...(metadata.foldProofread ? { foldProofread: metadata.foldProofread } : {}),
      // 归档记录实际折叠站点和模型，备用档可能净化亲密内容，
      // 有了这个字段才能事后找出要重折的批次
      ...(metadata.foldRoute ? { foldRoute: metadata.foldRoute } : {}),
      ...(metadata.foldCommitId ? { foldCommitId: String(metadata.foldCommitId) } : {}),
      ...(metadata.foldSources ? { foldSources: metadata.foldSources } : {}),
      ...(metadata.proofreadFrom ? { proofreadFrom: String(metadata.proofreadFrom) } : {}),
      ...(metadata.proofreadReason ? { proofreadReason: String(metadata.proofreadReason) } : {}),
    });
    // 先把最旧的摘要可靠写进归档，成功后才移出窗口。
    // 旧实现先 shift 再写归档、写失败只记一句日志，被挤出的摘要随 _saveSync
    // 落盘后就只剩零份。现在归档失败时宁可让窗口暂时超过上限，下次折叠再归档。
    while (history.length > this.options.summaryHistoryLimit) {
      if (!this._archiveSummary(history[0])) break;
      history.shift();
    }
    data.summaryHistory = history;
    delete data.summary; // 清掉旧字段，避免新旧数据混着读
  }

  _archiveSummary(entry) {
    const file = `${this.options.historyFile}.summary-archive.jsonl`;
    let fd = null;
    try {
      fd = fs.openSync(file, 'a+', 0o600);
      // 上次若写到一半（ENOSPC/断电），先补换行，别让这条拼进残行里一起变坏行
      const { size } = fs.fstatSync(fd);
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      const bytes = Buffer.from(`${prefix}${JSON.stringify(entry)}\n`, 'utf8');
      for (let offset = 0; offset < bytes.length;) {
        const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (count <= 0) throw new Error('追加写入未前进');
        offset += count;
      }
      fs.fsyncSync(fd);
      fs.fchmodSync(fd, 0o600);
      return true;
    } catch (error) {
      this.options.log(`[history] 摘要归档失败，这条摘要留在 summaryHistory 里等下次再归档：${diagnosticError(error)}`);
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) { /* ignore */ }
      }
    }
  }

  _archiveSourceParts(parts) {
    if (!Array.isArray(parts) || !parts.length) return [];
    return parts.map((part) => {
      if (part?.type !== 'image') return { type: 'text', text: String(part?.text || '') };
      const bytes = Buffer.from(String(part.data || ''), 'base64');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const mimeType = String(part.mimeType || 'image/jpeg').toLowerCase();
      const extension = ({
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
      })[mimeType] || 'bin';
      fs.mkdirSync(this.options.transcriptAssetDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.options.transcriptAssetDir, 0o700);
      const assetPath = path.join(this.options.transcriptAssetDir, `${sha256}.${extension}`);
      if (!fs.existsSync(assetPath)) {
        const tmp = `${assetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        fs.writeFileSync(tmp, bytes, { mode: 0o600 });
        const fd = fs.openSync(tmp, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, assetPath);
      }
      fs.chmodSync(assetPath, 0o600);
      fsyncDirectoryFor(assetPath);
      return { type: 'image', mimeType, sha256, bytes: bytes.length, assetPath };
    });
  }

  // The human-readable fold log contains summaries only. Raw rounds already
  // live in the append-only transcript and overflow archive. The directory is
  // derived from this history by default so isolated tests cannot touch a live
  // deployment's log directory.
  _appendFoldDiary(newSummary, roundCount, foldRoute = null, sourceRange = null) {
    try {
      const dir = this.options.foldLogDir || path.join(path.dirname(this.options.historyFile), 'folds');
      withMemorySyncLock(dir, () => {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        const localNow = zonedWallClock(Date.now(), this.options.memoryPolicy.time);
        const dateStr = localNow.toISOString().slice(0, 10);
        const timeStr = localNow.toISOString().slice(11, 19);
        const file = path.join(dir, `${dateStr}.md`);
        const isNewFile = !fs.existsSync(file);
        // 正文中的时间窗只有分钟精度；精确范围是 summary source ID 的一部分。
        // 把它随日志持久化，活跃 summaryHistory 滑走后才能重建同一个来源身份。
        const startAt = String(sourceRange?.startAt || '');
        const endAt = String(sourceRange?.endAt || '');
        const isoUtc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
        const exactRange = isoUtc.test(startAt) && isoUtc.test(endAt)
          && !Number.isNaN(Date.parse(startAt))
          && !Number.isNaN(Date.parse(endAt))
          && Date.parse(startAt) <= Date.parse(endAt)
          ? ` · source_range=${startAt}..${endAt}`
          : '';
        const entry = [
          isNewFile
            ? `# ${this.options.memoryPolicy.agent.displayName} fold log · ${dateStr}\n`
            : '',
          `## ${timeStr}（${this.options.memoryPolicy.time.displayLabel}）· 折叠 ${roundCount} 轮${describeFoldRoute(foldRoute)}${exactRange}`,
          '',
          newSummary,
          '',
          '---',
          '',
          '',
        ].filter((line, i) => !(i === 0 && line === '')).join('\n');
        fs.appendFileSync(file, entry, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(file, 0o600);
        const fd = fs.openSync(file, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fsyncDirectoryFor(file);
      }, { memoryPolicy: this.options.memoryPolicy });
    } catch (error) {
      this.options.log(`[history] 折叠日志写入失败（不影响折叠本身）：${diagnosticError(error)}`);
    }
  }

  _archiveOverflow(roundsToArchive) {
    try {
      const file = `${this.options.historyFile}.overflow.jsonl`;
      const lines = roundsToArchive.map((r) => JSON.stringify(r)).join('\n') + '\n';
      fs.appendFileSync(file, lines, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(file, 0o600);
      const fd = fs.openSync(file, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fsyncDirectoryFor(file);
      return true;
    } catch (error) {
      this.options.log(`[history] overflow 存档失败，保留全部 active rounds：${diagnosticError(error)}`);
      return false;
    }
  }

}

module.exports = {
  HistoryArchive,
  describeFoldRoute,
};
