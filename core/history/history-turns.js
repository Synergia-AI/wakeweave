// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { fsyncDirectoryFor } = require('./history-transcript-io.js');
const { transcriptRawMessages, projectRound } = require('./history-round-projection.js');

class HistoryTurns {
  constructor(options, operations) {
    this.options = options;
    this.operations = operations;
  }

  async restoreUncommittedTurn(entry) {
    if (!entry || this.operations.isCausalCommitted(entry.causalIds)) return;
    const targetKey = this.operations._causalKey(entry.causalIds);
    await this.operations._mutateState((data) => {
      const alreadyPresent = data.rounds.some(
        (round) => this.operations._causalKey(round.causalIds) === targetKey,
      );
      if (alreadyPresent) return { save: false };
      data.rounds.push(projectRound(entry.user, entry.assistant, entry.at, entry));
      return {};
    });
    this.operations._commitCausal(entry.causalIds);
    this.operations._requestBackgroundFold();
  }

  // Rewind targets the latest direct-message turn so the caller can regenerate
  // it without discarding interleaved group turns from the one shared history.
  //
  // rounds is the single continuous history: private and group messages are
  // interleaved in the same array (only private turns carry sourceMessageId).
  // The target must therefore be
  // "私聊维度里最新的那一轮"，不能是"整条共享历史里字面最后一条"：如果撤回前
  // 群里恰好聊过几句，字面最后一条会是群聊轮次，私聊那句已经不在数组末尾了，
  // 但对这次撤回来说它仍然是"最新的私聊回答"——中间夹着的群聊轮次原样跳过、
  // 不碰，只挪走命中的那一条，跟它前后的内容（含之后的群聊）保持不变。
  //
  // Two caller paths share this method: an explicit rewind command (without a
  // sourceMessageId) and an edited private message (with sourceMessageId).
  // The former rewinds the latest private turn; the latter
  // 只有它确实等于最新私聊轮的来源消息时才撤，否则拒绝——V1 只支持撤"最新
  // 私聊轮"，不支持编辑更早的私聊消息（那会牵扯到它之后所有轮次要不要一起
  // 作废，是更大的"对话分支"设计，这次不做）。已经被折叠进摘要的轮次不在
  // data.rounds 里了，天然撤不了，返回 found:false 而不是静默失败。
  //
  // 撤掉的内容不会真的消失——append 一条 turn_rewind 存进 raw transcript
  // （append-only，类型不会被 _ensureCausalCache 当作有效轮次收录，不会跟
  // 新一轮的 causalIds 冲突），宁可留痕也不悄悄抹掉。
  async rewindLastTurn({ sourceMessageId = null } = {}) {
    const result = await this.operations._mutateState((data) => {
      let targetIndex = -1;
      for (let i = data.rounds.length - 1; i >= 0; i--) {
        if (data.rounds[i].sourceMessageId) { targetIndex = i; break; }
      }
      if (targetIndex < 0) return { save: false, value: { found: false, reason: 'empty' } };
      const target = data.rounds[targetIndex];
      if (sourceMessageId != null && String(target.sourceMessageId) !== String(sourceMessageId)) {
        return { save: false, value: { found: false, reason: 'not_last' } };
      }
      const [removed] = data.rounds.splice(targetIndex, 1);
      return { value: { found: true, removed } };
    });
    if (!result.found) return result;
    const { removed } = result;
    this.operations._appendTranscript({
      type: 'turn_rewind',
      causalIds: Array.isArray(removed.causalIds) ? removed.causalIds : [],
      sourceMessageId: removed.sourceMessageId || null,
      user: removed.user,
      assistant: removed.assistant,
      semanticPacketId: removed.semanticPacketId || null,
    });
    this.operations._requestBackgroundFold();
    return {
      found: true,
      user: removed.user,
      assistant: removed.assistant,
      sourceMessageId: removed.sourceMessageId || null,
      semanticPacketId: removed.semanticPacketId || null,
    };
  }

  async replace(summary = '', metadata = {}) {
    const operationType = String(metadata.operationType || 'replace');
    const causalKey = this.operations._causalKey(metadata.causalIds);
    const operationId = causalKey ? `${operationType}:${causalKey}` : null;
    const result = 'ok';
    const initialSummary = String(summary || '').trim();
    const outcome = await this.operations._mutateState((current) => {
      if (operationId && current.lastManagementOperation?.id === operationId) {
        this.options.log(`[history] management replay 命中，跳过重复 ${operationType} id=${operationId}`);
        return {
          save: false,
          value: {
            duplicate: true,
            result: current.lastManagementOperation.result || result,
            backupFile: current.lastManagementOperation.backupFile || null,
          },
        };
      }
      let backupFile = null;
      if (fs.existsSync(this.options.historyFile)) {
        // A fixed .bak would be overwritten by the next reset. The nonce also
        // prevents two resets in the same millisecond from colliding. Backup
        // failure must stop the reset.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const nonce = Math.random().toString(16).slice(2, 10);
        backupFile = `${this.options.historyFile}.bak-${stamp}-${nonce}`;
        fs.copyFileSync(this.options.historyFile, backupFile);
        fs.chmodSync(backupFile, 0o600);
        const backupFd = fs.openSync(backupFile, 'r');
        try { fs.fsyncSync(backupFd); } finally { fs.closeSync(backupFd); }
        fsyncDirectoryFor(backupFile);
      }
      current.rounds = [];
      current.summaryHistory = initialSummary
        ? [{ text: initialSummary, at: new Date().toISOString(), roundCount: null }]
        : [];
      delete current.summary;
      delete current.foldState;
      if (operationId) {
        current.lastManagementOperation = {
          id: operationId,
          type: operationType,
          at: new Date().toISOString(),
          result,
          backupFile,
        };
      } else {
        delete current.lastManagementOperation;
      }
      return { value: { duplicate: false, result, backupFile } };
    });
    if (outcome.duplicate) return outcome.result;
    this.operations._appendTranscript({
      type: 'management_commit',
      operationId,
      operationType,
      causalIds: metadata.causalIds || [],
      summary: String(summary || ''),
      backupFile: outcome.backupFile,
    });
    return result;
  }

  reset(metadata = {}) {
    return this.replace('', { ...metadata, operationType: metadata.operationType || 'reset' });
  }

  // 折叠不再"融合进单一字符串"（越滚越大、旧细节被反复转述稀释），

  async appendTurn(userText, assistantText, metadata = {}) {
    const causalIds = Array.isArray(metadata.causalIds) ? metadata.causalIds.map(String) : [];
    const existing = this.operations.findTurnByCausalIds(causalIds);
    if (existing) return { duplicate: true, entry: existing };
    const turnAt = new Date().toISOString();
    this.operations._appendTranscript({
      at: turnAt,
      type: 'turn',
      causalIds,
      source: metadata.source || null,
      trustZone: metadata.trustZone || null,
      chatId: metadata.chatId || null,
      senderId: metadata.senderId || null,
      sourceMessageId: metadata.sourceMessageId || null,
      semanticPacketId: metadata.semanticPacketId || null,
      user: userText,
      assistant: assistantText,
      ...(metadata.ingressOnly === true ? { ingressOnly: true } : {}),
      ...(metadata.groupIngress === true ? { groupIngress: true } : {}),
      semanticRawMessages: transcriptRawMessages(metadata.semanticRawMessages),
      chunks: Array.isArray(metadata.chunks) ? metadata.chunks : [],
      sourceParts: this.operations._archiveSourceParts(metadata.sourceParts || []),
      completion: metadata.completion || null,
      outputRoutes: Array.isArray(metadata.outputRoutes) ? metadata.outputRoutes : [],
      ...(metadata.heartbeat ? { heartbeat: structuredClone(metadata.heartbeat) } : {}),
      ...(metadata.publication ? { publication: structuredClone(metadata.publication) } : {}),
    });
    const round = projectRound(userText, assistantText, turnAt, metadata);
    await this.operations._mutateState((data) => {
      const causalKey = this.operations._causalKey(causalIds);
      const alreadyPresent = causalKey && data.rounds.some(
        (entry) => this.operations._causalKey(entry.causalIds) === causalKey,
      );
      if (alreadyPresent) return { save: false };
      data.rounds.push(round);
      return {};
    });
    this.operations._commitCausal(causalIds);
    this.operations._requestBackgroundFold();
    return { duplicate: false, backgroundFoldScheduled: true };
  }

  async correctTurn(causalIds, assistantText, metadata = {}) {
    const ids = [...new Set((causalIds || []).map(String).filter(Boolean))];
    const targetKey = this.operations._causalKey(ids);
    if (!targetKey) throw new Error('turn correction 缺少 causalIds');
    const transcriptEntry = this.operations.findTurnByCausalIds?.(ids) || null;
    const original = await this.operations._mutateState((data) => {
      let index = data.rounds.findIndex(
        (round) => this.operations._causalKey(round.causalIds) === targetKey,
      );
      if (index < 0 && transcriptEntry && this.operations._causalKey(transcriptEntry.causalIds) === targetKey
          && (!this.operations.isCausalCommitted(ids) || (!data.rounds.length && !(data.summaryHistory || []).length))) {
        data.rounds.push(projectRound(transcriptEntry.user, transcriptEntry.assistant, transcriptEntry.at, transcriptEntry));
        index = data.rounds.length - 1;
      }
      if (index < 0) throw new Error(`active history 找不到待纠正 turn: ${ids.join(',')}`);
      const current = data.rounds[index];
      data.rounds[index] = {
        ...current,
        assistant: String(assistantText || ''),
        correctedAt: new Date().toISOString(),
        correctionReason: String(metadata.reason || 'response-contract-invalid'),
        ...(metadata.publication ? { publication: structuredClone(metadata.publication) } : {}),
        ...(metadata.completion ? { completion: metadata.completion } : {}),
        ...(Array.isArray(metadata.outputRoutes) ? { outputRoutes: metadata.outputRoutes } : {}),
        ...(metadata.semanticPacketId
          ? { semanticPacketId: String(metadata.semanticPacketId) }
          : {}),
      };
      return { value: current };
    });
    const transcript = await this.operations._appendTranscript({
      type: 'turn_correction',
      causalIds: ids,
      source: metadata.source || null,
      trustZone: metadata.trustZone || null,
      chatId: metadata.chatId || null,
      senderId: metadata.senderId || null,
      reason: String(metadata.reason || 'response-contract-invalid'),
      user: String(original.user || ''),
      assistant: String(assistantText || ''),
      chunks: [{ kind: 'content', text: String(assistantText || '') }],
      completion: metadata.completion || null,
      outputRoutes: Array.isArray(metadata.outputRoutes) ? metadata.outputRoutes : [],
      semanticPacketId: metadata.semanticPacketId || null,
      ...(metadata.publication ? { publication: structuredClone(metadata.publication) } : {}),
    });
    this.operations._commitCausal(ids);
    this.operations._requestBackgroundFold();
    return transcript;
  }
}

module.exports = {
  HistoryTurns,
};
