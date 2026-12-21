// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { factReplayKey, emptyCard, mutateCard } = require('./status-card-reducer');
const { SCHEMA_VERSION, ROLLING_WINDOW_MS, SLEEP_SILENCE_MIN_MS } = require('./status-card-limits');
const { buildCardView } = require('./status-card-presentation');
const { rollSleepWindow, rollSymptomWindow, rollMealWindow,
  SLEEP_TYPE_ORDER } = require('./status-card-windows');
const { isSaidNow, resolveWhenAt } = require('./status-card-time');
const { statusLogRows, scanStatusLog, retractedCommits } = require('./status-log');

class StatusCardStore {
  constructor({ directory, now = () => Date.now(), log = () => {} } = {}) {
    if (!directory) throw new Error('StatusCardStore 缺少 directory');
    this.directory = path.resolve(directory);
    this.file = path.join(this.directory, 'status.json');
    this.logFile = path.join(this.directory, 'status-log.jsonl');
    this.versionFile = path.join(this.directory, 'status-version.json');
    this.now = now;
    this.log = log;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const { latestCommitId, appliedFacts, legacyFacts } = scanStatusLog(this.logFile);
    this.card = this._load(latestCommitId);
    this.appliedFacts = appliedFacts;
    this.legacyFacts = legacyFacts;
    this.snapshotVersion = this._loadSnapshotVersion();
    if (this.needsRecoveryPersist
      || this.snapshotVersion > Number(this.card.snapshotVersion || 0)
      || (fs.existsSync(this.file) && this.snapshotVersion === 0)) this._persist();
  }

  // 洞4：区分「首次不存在」与「已有文件损坏」。损坏时保留原件、显式报警、
  // 从 append-only 履历重放重建；重放不出才空卡，且报警说明。
  _load(latestCommitId) {
    if (!fs.existsSync(this.file)) {
      if (!latestCommitId) return emptyCard();
      const rebuilt = this._replayFromLog();
      if (!rebuilt) throw new Error('状态主卡缺失，履历领先但无法重放');
      rebuilt.lastFactCommitId = latestCommitId;
      this.needsRecoveryPersist = true;
      this.log('[status-card] 主卡缺失，已从已提交履历恢复');
      return rebuilt;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed?.schemaVersion === SCHEMA_VERSION) {
        if (latestCommitId && latestCommitId !== parsed.lastFactCommitId) {
          const rebuilt = this._replayFromLog();
          if (!rebuilt) {
            const recoveryError = new Error('状态履历领先主卡，但无法重放');
            recoveryError.code = 'STATUS_LOG_RECOVERY_FAILED';
            throw recoveryError;
          }
          rebuilt.lastActiveAt = parsed.lastActiveAt || null;
          rebuilt.ownerActivityTimes = parsed.ownerActivityTimes || [];
          rebuilt.lastFactCommitId = latestCommitId;
          this.needsRecoveryPersist = true;
          this.log('[status-card] 检测到履历领先主卡，已重放并准备重写 status.json');
          return rebuilt;
        }
        return { ...emptyCard(), ...parsed };
      }
      throw new Error(`schemaVersion 异常：${parsed?.schemaVersion}`);
    } catch (error) {
      if (error.code === 'STATUS_LOG_RECOVERY_FAILED') throw error;
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      const corrupt = `${this.file}.corrupt-${stamp}`;
      try { fs.copyFileSync(this.file, corrupt); } catch (_) { /* 尽力保留 */ }
      this.log(
        `[status-card] ⚠️ status.json 损坏（${diagnosticError(error)}），原件已保留为 `
        + `${path.basename(corrupt)}，正在从履历 log 重放重建`,
      );
      const rebuilt = this._replayFromLog();
      if (rebuilt) {
        rebuilt.lastFactCommitId = latestCommitId;
        this.log('[status-card] 已从 status-log.jsonl 重放重建（lastActiveAt 待她下一条消息恢复）');
        return rebuilt;
      }
      this.log('[status-card] ⚠️ 履历重放失败，从空卡开始——这不是「从未记录过」，损坏原件在场');
      return emptyCard();
    }
  }

  _replayFromLog() {
    try {
      return fs.existsSync(this.logFile) ? this._replay(retractedCommits(this.logFile)) : null;
    } catch (_) { return null; }
  }

  _replay(retracted) {
    const card = emptyCard();
    for (const entry of statusLogRows(this.logFile)) {
      if (entry.kind !== 'fact_applied') continue;
      if (retracted.has(entry.commitId)) {
        // Removing a body fact must not renumber later symptoms or break their clear-by-ID references.
        if (entry.field === 'body' && entry.action === 'add') card.symptomSeq += 1;
        continue;
      }
      mutateCard(card, entry, this.now());
    }
    return card;
  }

  _persist() {
    // The watermark is written before the card: a crash may skip a version,
    // but can never publish an older version after restart or log replay.
    const nextVersion = this.snapshotVersion + 1;
    const versionTmp = `${this.versionFile}.tmp`;
    fs.writeFileSync(versionTmp, `${JSON.stringify({ version: nextVersion })}\n`, { mode: 0o600 });
    fs.renameSync(versionTmp, this.versionFile);
    this.snapshotVersion = nextVersion;
    this.card.snapshotVersion = nextVersion;
    this.card.updatedAt = new Date(this.now()).toISOString();
    // 把结论和卡片一起持久化，使网页、Hub 和模型读取同一份结论，
    // 不必各自再算一遍。原话仍在各条事实与履历里，view 只放结论和编号。
    try { this.card.view = buildCardView(this.card, this.now()); } catch (_) { /* 结论算失败不拦落盘 */ }
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.card, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  _loadSnapshotVersion() {
    const cardVersion = Number(this.card.snapshotVersion || 0);
    if (!Number.isSafeInteger(cardVersion) || cardVersion < 0) throw new Error('状态快照版本无效');
    if (!fs.existsSync(this.versionFile)) return cardVersion;
    const version = JSON.parse(fs.readFileSync(this.versionFile, 'utf8')).version;
    if (!Number.isSafeInteger(version) || version < cardVersion) {
      throw new Error('状态快照版本水位损坏或倒退；拒绝发布');
    }
    return version;
  }

  _appendLog(entry, { critical = false } = {}) {
    try {
      const line = `${JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry })}\n`;
      if (critical) {
        const fd = fs.openSync(this.logFile, 'a', 0o600);
        try {
          const size = fs.fstatSync(fd).size;
          let prefix = '';
          if (size) {
            const check = fs.openSync(this.logFile, 'r');
            try {
              const last = Buffer.alloc(1);
              fs.readSync(check, last, 0, 1, size - 1);
              // 以前这里直接抛「状态履历末尾不完整」，之后每次 applyFact
              // 都失败，状态卡永久冻住。残行是上一次写到一半就报错的追加（从未提交），
              // 补一个换行把它隔成独立坏行，新事实照常落盘。
              if (last[0] !== 10) {
                prefix = '\n';
                this.log('[status-card] 状态履历末尾有残行，已用换行隔开后继续写入');
              }
            } finally { fs.closeSync(check); }
          }
          const bytes = Buffer.from(prefix + line, 'utf8');
          for (let written = 0; written < bytes.length;) {
            const count = fs.writeSync(fd, bytes, written, bytes.length - written);
            if (count <= 0) throw new Error('状态履历写入未前进');
            written += count;
          }
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
      } else {
        fs.appendFileSync(this.logFile, line, { encoding: 'utf8', mode: 0o600 });
      }
    } catch (error) {
      this.log(`[status-card] 履历写入失败：${diagnosticError(error)}`);
      if (critical) throw error;
    }
  }

  _applyLoggedFact(fact, { derived = false } = {}) {
    const replayKey = factReplayKey(fact);
    if (this._factWasApplied(fact)) {
      if (this.needsRecoveryPersist) { this._persist(); this.needsRecoveryPersist = false; }
      return { applied: false, reason: 'fact_duplicate_replay' };
    }
    const next = structuredClone(this.card);
    // commitId 先生成再落卡：卡面的〔#编号〕就是它的前 8 位，履历里同一行带全号，可互查
    const commitId = randomUUID();
    const result = mutateCard(next, { ...fact, commitId }, this.now());
    if (!result.applied) return result;
    this._appendLog({ kind: 'fact_applied', ...fact, ...(derived ? { derived: true } : {}),
      ...(result.merged ? { merged: true } : {}), commitId }, { critical: true });
    next.lastFactCommitId = commitId;
    this.appliedFacts.add(replayKey);
    if (!fact.sourceId) this.legacyFacts.add(replayKey);
    this.card = next;
    this.needsRecoveryPersist = true;
    this._persist();
    this.needsRecoveryPersist = false;
    return result;
  }

  // 人类的任意消息（不经粗筛）都更新静默计时。不进履历 log（量大且可由下一条消息恢复）。
  // 这里是睡眠段唯一的闭合入口。出现可证实的用户活动时自动闭合前一段睡眠，避免还在聊天却仍显示入睡。
  // 只保存真实发言时间，供亲口醒来后的注明估算；不新增入睡事实。
  rememberActivityTimes(entries, { persist = false } = {}) {
    const before = JSON.stringify(this.card.ownerActivityTimes || []);
    const cutoff = this.now() - ROLLING_WINDOW_MS;
    this.card.ownerActivityTimes = [...new Set([
      ...(this.card.ownerActivityTimes || []),
      ...entries.map((entry) => entry.at),
    ].filter((at) => Number.isFinite(Date.parse(at))
      && Date.parse(at) >= cutoff && Date.parse(at) <= this.now()))].sort();
    const changed = JSON.stringify(this.card.ownerActivityTimes) !== before;
    if (persist && changed) this._persist();
    return changed;
  }

  recordActivity(messageAtIso, { chatId = null } = {}) {
    const learnedTime = this.rememberActivityTimes([{ at: messageAtIso }]);
    const at = messageAtIso || new Date(this.now()).toISOString();
    const closed = this._closeSleepOnActivity(at, chatId);
    rollSleepWindow(this.card, this.now());
    rollSymptomWindow(this.card, this.now());
    rollMealWindow(this.card, this.now());
    if (this.card.lastActiveAt && this.card.lastActiveAt >= at) {
      if (closed || learnedTime) this._persist();
      return;
    }
    this.card.lastActiveAt = at;
    this._persist();
  }

  // 本条消息之前的最后一个睡眠事件是 fell_asleep，本条严格晚于它、且与上一条消息之间
  // 隔着一段长静默 → 插一条 active_after_sleep。这是推导事实，quote 明写「非原话」，
  // msgAt 指向用于推导的真实消息，保留证据锚点。
  // 看「本条之前的最后一个」而不是链尾：worker 先把整批的入睡写进链再逐条跑活动，
  // 同一批里可能先写入多个入睡提案。若用链尾代替当前消息之前的最后一项，早先的睡眠段会一直无法闭合。
  // 必须在更新 lastActiveAt **之前**调用：lastActiveAt 此刻就是「上一条消息」。
  _closeSleepOnActivity(atIso, chatId) {
    const atMs = Date.parse(atIso);
    if (!Number.isFinite(atMs)) return false;
    // 按真实钟点找「本条之前的最后一个睡眠事件」（说了钟点就用钟点）：「七点睡到十点多」
    // 这一句的入睡和醒来同一个消息时刻，按消息时刻找会把入睡当成最后一个，平白再推一条醒
    const effective = (e) => Date.parse(e.whenAt
      || (e.when && !isSaidNow(e.when) ? resolveWhenAt(e.when, e.saidAt || e.at)?.iso : null)
      || e.at);
    const last = this.card.sleepEvents
      .filter((e) => Date.parse(e.at) < atMs && effective(e) < atMs)
      .sort((a, b) => effective(a) - effective(b) || (SLEEP_TYPE_ORDER[a.type] ?? 2) - (SLEEP_TYPE_ORDER[b.type] ?? 2))
      .at(-1);
    if (!last || last.type !== 'fell_asleep') return false;
    // 这条消息本身就是人类亲口的「我醒了」（同批已入链）：段已闭合，不再叠一条推导
    if (this.card.sleepEvents.some((e) => e.type !== 'fell_asleep' && Date.parse(e.at) === atMs)) return false;
    const asleepMs = Date.parse(last.at);
    const prevMs = Date.parse(this.card.lastActiveAt || last.at);
    const prev = Number.isFinite(prevMs) ? Math.max(prevMs, asleepMs) : asleepMs;
    if (atMs - prev <= SLEEP_SILENCE_MIN_MS) return false; // 跟上一条连着：还在入睡尾巴
    const fact = {
      field: 'sleep',
      action: 'add',
      value: { type: 'active_after_sleep' },
      quote: '（睡后首次可证实活动：她本人发了消息，非原话）',
      msgAt: atIso,
      chatId: chatId == null ? null : String(chatId),
    };
    const result = this._applyLoggedFact(fact, { derived: true });
    return result.applied;
  }

  // 只接受已过裁决门的事实。返回 {applied, reason}——clear 不唯一匹配会在这里被拒。
  _factWasApplied(fact) {
    return this.appliedFacts.has(factReplayKey(fact))
      || (fact.sourceId && this.legacyFacts.has(factReplayKey({ ...fact, sourceId: null })));
  }

  applyFact({ field, action, value, quote, msgAt, chatId, sourceId }) {
    const fact = {
      field, action, value, quote,
      msgAt: msgAt || null,
      chatId: chatId == null ? null : String(chatId),
      ...(sourceId ? { sourceId } : {}),
    };
    if (this._factWasApplied(fact)) return this._applyLoggedFact(fact);
    const next = structuredClone(this.card);
    const result = mutateCard(next, fact, this.now());
    if (!result.applied) {
      this._appendLog({ kind: 'fact_rejected_at_apply', reason: result.reason, ...fact });
      return result;
    }
    return this._applyLoggedFact(fact);
  }

  // 撤销需精确指向履历中实际存在的 fact_applied，避免撤掉无关事实。
  // commitId（前缀唯一即可）；从卡上拿掉对应那一条，履历只追加一行 fact_retracted，原事实一字不改。
  retractFact(commitIdPrefix, reason) {
    const prefix = String(commitIdPrefix || '').trim();
    if (!/^[0-9a-f]{6,}$/.test(prefix)) return { applied: false, reason: 'retract_id_invalid' };
    if (!String(reason || '').trim()) return { applied: false, reason: 'retract_reason_empty' };
    const matches = [], retracted = new Set();
    for (const row of statusLogRows(this.logFile)) {
      if (row.kind === 'fact_applied' && String(row.commitId || '').startsWith(prefix)) matches.push(row);
      else if (row.kind === 'fact_retracted') retracted.add(row.targetCommitId);
    }
    if (matches.length !== 1) return { applied: false, reason: matches.length ? 'retract_id_ambiguous' : 'retract_not_found' };
    const target = matches[0];
    if (retracted.has(target.commitId)) return { applied: false, reason: 'retract_already' };
    if (!['sleep', 'meal', 'body'].includes(target.field)) return { applied: false, reason: `retract_field_unsupported:${target.field}` };
    if (target.field === 'body') {
      const commitId = randomUUID();
      const receipt = { kind: 'fact_retracted', targetCommitId: target.commitId, reason: String(reason).trim(), commitId };
      const restored = this._replay(retracted.add(target.commitId));
      const next = structuredClone(this.card);
      next.symptoms = restored.symptoms;
      next.symptomSeq = restored.symptomSeq;
      this._appendLog(receipt, { critical: true });
      next.lastFactCommitId = commitId;
      this.card = next;
      this._persist();
      return { applied: true, targetCommitId: target.commitId };
    }
    const next = structuredClone(this.card);
    const type = target.field === 'sleep' ? (target.value?.type || null) : null;
    const sameFact = (item) => (item.ref && item.ref === target.commitId.slice(0, 8))
      || (String(item.saidAt || item.at) === String(target.msgAt) && item.quote === target.quote
        && (type == null || item.type === type || (item.type === 'active_after_sleep' && type === 'active_after_sleep')));
    const list = target.field === 'sleep' ? next.sleepEvents : (next.meals || []);
    const index = list.findIndex(sameFact);
    if (index < 0) return { applied: false, reason: 'retract_not_on_card' };
    list.splice(index, 1);
    const commitId = randomUUID();
    this._appendLog({ kind: 'fact_retracted', targetCommitId: target.commitId, reason: String(reason).trim(), commitId }, { critical: true });
    next.lastFactCommitId = commitId;
    this.card = next;
    this._persist();
    return { applied: true, targetCommitId: target.commitId };
  }

  rejectLog(reason) {
    // 拒绝原因的冒号后面可能是上游原样返回的字段或引文。
    const category = String(reason).split(':', 1)[0];
    this._appendLog({
      kind: 'proposal_rejected',
      reason: /^[a-z_]{1,48}$/.test(category) ? category : 'invalid_proposal',
    });
  }
}

module.exports = { StatusCardStore };
