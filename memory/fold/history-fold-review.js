// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');


class FoldReview {
  constructor(options, operations) {
    this.options = options;
    this.operations = operations;
  }

  // 折叠前一次核验本批轮次，避免逐条发请求拖慢折叠。
  // 连续重试 5 次；全败就报警一次、如实标记，然后照常折叠——核验是质检不是闸门。
  async _verifyBeforeFold(toFold) {
    if (!this.options.semanticVerifyBatch) return { status: 'disabled' };
    const packetIds = [...new Set(
      (toFold || []).map((round) => String(round?.semanticPacketId || '')).filter(Boolean),
    )];
    if (!packetIds.length) return { status: 'no-packets' };
    const outcome = await this._runVerifyAttempts(packetIds, 'fold');
    if (outcome.status === 'unverified') {
      await this._emitFoldVerifyAlert(packetIds, outcome.error);
      this._scheduleFoldVerifyRetry(this.options.foldVerifyCooldownMs);
    }
    return outcome;
  }

  // 连试 N 次的核心。折叠前那一轮和冷却之后那一轮共用，
  // 免得「5 次」这个数字在两处各写一遍、日后改一处忘一处。
  async _runVerifyAttempts(packetIds, phase) {
    let lastError = null;
    let budgetExceeded = false;
    const deadline = Date.now() + this.options.foldVerifyBudgetMs;
    for (let attempt = 1; attempt <= this.options.foldVerifyRetryLimit; attempt += 1) {
      if (this.options._closing) break;
      try {
        await this.options.semanticVerifyBatch(packetIds, { deadline });
        if (attempt > 1) {
          this.options.log(`[fold-verify:${phase}] 第 ${attempt} 次通过，${packetIds.length} 个片段已核验`);
        }
        return { status: 'verified', packetIds, attempts: attempt, verifiedAt: new Date().toISOString() };
      } catch (error) {
        lastError = error;
        if (error?.code === 'HELPER_QUOTA_WAIT') {
          const now = Date.now();
          return {
            status: 'unverified', packetIds, attempts: attempt, reason: 'quota-wait',
            error: 'helper station quota unavailable until recovery probe',
            quotaWaitStartedAt: now,
            quotaRetryAt: Number(error.retryAt) || now + this.options.foldVerifyCooldownMs,
            // Other stations may recover sooner: retain the existing retry
            // cadence, while station admission prevents quota HTTP requests.
            nextRetryAt: Math.min(now + this.options.foldVerifyCooldownMs,
              Math.max(now + 1000, Number(error.retryAt) || Infinity)),
          };
        }
        // 超时不是「这一次没成功」，是「这一批太大，本轮别再耗了」——重试只会
        // 再烧掉一个预算周期，把折叠拖得更久。直接收工，交给冷却后补验。
        if (error?.code === 'VERIFY_BUDGET_EXCEEDED') {
          budgetExceeded = true;
          this.options.log(`[fold-verify:${phase}] ${diagnosticError(error)}，本轮不再重试，先折叠`);
          break;
        }
        this.options.log(
          `[fold-verify:${phase}] 核验失败 ${attempt}/${this.options.foldVerifyRetryLimit}：${diagnosticError(error)}`,
        );
      }
    }
    return {
      status: 'unverified',
      packetIds,
      attempts: budgetExceeded ? 1 : this.options.foldVerifyRetryLimit,
      reason: budgetExceeded ? 'budget-exceeded' : 'verify-failed',
      ...(Number.isFinite(lastError?.verifiedCount)
        ? { verifiedCount: lastError.verifiedCount, totalCount: lastError.totalCount }
        : {}),
      error: diagnosticError(lastError),
      nextRetryAt: Date.now() + this.options.foldVerifyCooldownMs,
    };
  }

  // 「之后再冷却30分钟重试5次，直到验成功」——到点了把还没验上的那几条摘要
  // 拿出来再试一轮。timer unref，不改变 daemon 的生命周期；进程重启后由
  // restorePendingFoldVerifications() 从落盘的摘要里重新排程，不会静默丢掉。
  _scheduleFoldVerifyRetry(delayMs) {
    if (this._foldVerifyTimer || this.options._closing || !this.options.semanticVerifyBatch) return;
    this._foldVerifyTimer = setTimeout(() => {
      this._foldVerifyTimer = null;
      this.retryPendingFoldVerifications().catch((error) => {
        this.options.log(`[fold-verify:retry] 本轮重试异常：${diagnosticError(error)}`);
      });
    }, Math.max(1000, Number(delayMs) || this.options.foldVerifyCooldownMs));
    this._foldVerifyTimer?.unref?.();
  }

  // 补验通过后按已核验事实修正那条摘要。任何一步不确定就放弃修正——
  // 宁可留着一条没改的摘要，也不能拿一次不可靠的改写覆盖人类的记忆。
  async _correctSummaryFromVerification(index, packetIds) {
    if (!this.options.foldCorrection || !this.options.semanticVerifiedText) return { status: 'disabled' };
    const entry = (this.operations.getData().summaryHistory || [])[index];
    if (!entry) return { status: 'stale' };
    let verifiedText = '';
    try {
      const facts = await this.options.semanticVerifiedText(packetIds);
      verifiedText = String(facts?.text || '').trim();
    } catch (error) {
      this.options.log(`[fold-correct] 取已核验事实失败，放弃修正：${diagnosticError(error)}`);
      return { status: 'facts-unavailable' };
    }
    if (!verifiedText) return { status: 'no-facts' };
    let verdict = null;
    try {
      verdict = await this.options.foldCorrection({
        summaryText: String(entry.text || ''),
        verifiedText,
        roundCount: entry.roundCount || null,
      });
    } catch (error) {
      this.options.log(`[fold-correct] 修正调用失败，保持原摘要：${diagnosticError(error)}`);
      return { status: 'correction-failed' };
    }
    const corrected = String(verdict?.text || '').trim();
    if (!verdict?.changed || !corrected) return { status: 'no-change' };
    const committed = await this.operations._mutateState((data) => {
      const history = Array.isArray(data.summaryHistory) ? data.summaryHistory : [];
      const target = history[index];
      if (!target || target.at !== entry.at || target.roundCount !== entry.roundCount) {
        return { save: false, value: { status: 'stale' } };
      }
      // 原文留底：改过的摘要永远能对回改之前长什么样。
      target.correctedFrom = String(target.text || '');
      target.correctedAt = new Date().toISOString();
      target.correctedReason = String(verdict.reason || 'verified-fact-conflict').slice(0, 500);
      target.text = corrected;
      return { value: { status: 'corrected' } };
    });
    if (committed.status === 'corrected') {
      this.options.log(`[fold-correct] 第 ${index + 1} 条摘要已按已核验事实修正（原文留在 correctedFrom）`);
    }
    return committed;
  }

  pendingFoldVerifications() {
    const history = this.operations.getData().summaryHistory || [];
    return history
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry?.foldVerification?.status === 'unverified');
  }

  restorePendingFoldVerifications() {
    const pending = this.pendingFoldVerifications();
    if (!pending.length) return { scheduled: false, pending: 0 };
    const soonest = Math.min(
      ...pending.map(({ entry }) => Number(entry.foldVerification.nextRetryAt) || 0),
    );
    this._scheduleFoldVerifyRetry(Math.max(1000, soonest - Date.now()));
    return { scheduled: true, pending: pending.length };
  }

  async retryPendingFoldVerifications({ now = Date.now() } = {}) {
    if (!this.options.semanticVerifyBatch || this.options._closing) return { retried: 0 };
    const pending = this.pendingFoldVerifications();
    if (!pending.length) return { retried: 0 };
    let retried = 0;
    let recovered = 0;
    let abandoned = 0;
    let soonestNext = Infinity;
    for (const { entry, index } of pending) {
      const due = Number(entry.foldVerification.nextRetryAt) || 0;
      if (due > now) { soonestNext = Math.min(soonestNext, due); continue; }
      const packetIds = (entry.foldVerification.packetIds || []).map(String);
      if (!packetIds.length) continue;
      const rounds = Number(entry.foldVerification.retryRounds || 0) + 1;
      const waitingForQuota = entry.foldVerification.reason === 'quota-wait';
      const alreadyPaused = Math.max(0, Number(entry.foldVerification.quotaPausedMs) || 0);
      const pauseStart = typeof entry.foldVerification.quotaWaitStartedAt === 'number'
        && Number.isFinite(entry.foldVerification.quotaWaitStartedAt)
        ? entry.foldVerification.quotaWaitStartedAt : now;
      const activePause = waitingForQuota && Number.isFinite(pauseStart)
        ? Math.max(0, now - pauseStart) : 0;
      const agedMs = Math.max(0, (now - Date.parse(entry.at || '') || 0) - alreadyPaused - activePause);
      // A quota-held task must get one real reevaluation after admission is
      // restored; the 6h cutoff must not discard it before that reevaluation.
      if (!waitingForQuota && (rounds > this.options.foldVerifyMaxRounds || agedMs > this.options.foldVerifyAbandonAfterMs)) {
        const reason = rounds > this.options.foldVerifyMaxRounds ? 'max-rounds' : 'too-old';
        await this._updateSummaryVerification(index, entry, {
          ...entry.foldVerification,
          status: 'abandoned',
          abandonedReason: reason,
          abandonedAt: new Date(now).toISOString(),
          retryRounds: rounds - 1,
        });
        abandoned += 1;
        this.options.log(`[fold-verify:retry] 第 ${index + 1} 条摘要放弃补验（${reason}），不再自动重试`);
        continue;
      }
      retried += 1;
      const outcome = await this._runVerifyAttempts(packetIds, 'retry');
      const quotaWaiting = outcome.reason === 'quota-wait';
      await this._updateSummaryVerification(index, entry, {
        ...outcome,
        retryRounds: quotaWaiting ? rounds - 1 : rounds,
        quotaPausedMs: alreadyPaused + (quotaWaiting ? 0 : activePause),
        ...(quotaWaiting ? {
          quotaWaitStartedAt: waitingForQuota ? pauseStart : outcome.quotaWaitStartedAt,
        } : {}),
      });
      if (outcome.status === 'verified') {
        recovered += 1;
        this.options.log(`[fold-verify:retry] 第 ${index + 1} 条摘要补验成功`);
        await this._correctSummaryFromVerification(index, packetIds);
      } else {
        soonestNext = Math.min(soonestNext, outcome.nextRetryAt);
      }
    }
    if (Number.isFinite(soonestNext)) {
      this._scheduleFoldVerifyRetry(Math.max(1000, soonestNext - Date.now()));
    }
    if (abandoned) {
      await this._emitAbandonAlert(abandoned);
    }
    return { retried, recovered, abandoned };
  }

  async _emitAbandonAlert(count) {
    if (!this.options.foldAlert) return;
    try {
      await this.options.foldAlert({
        key: 'fold-verify-abandoned',
        text: `⚠️ 有 ${count} 段折叠摘要始终没能验完，已停止自动补验（不再空转花钱）。\n`
          + '原文和已经验过的部分都留着，想补随时可以手动补。\n'
          + '根因通常是语义积压太大，补验追不上——先把积压清一次会更划算。',
      });
    } catch (error) {
      this.options.log(`[fold-verify] 放弃通知发送失败：${diagnosticError(error)}`);
    }
  }

  // 按 index 定位那条摘要再改，同时用 at + roundCount 做身份校验：
  // 折叠是并发发生的，等这一轮重试跑完，数组里的位置可能已经不是原来那条了。
  async _updateSummaryVerification(index, original, outcome) {
    return this.operations._mutateState((data) => {
      const history = Array.isArray(data.summaryHistory) ? data.summaryHistory : [];
      const target = history[index];
      if (!target || target.at !== original.at || target.roundCount !== original.roundCount) {
        return { save: false, value: { status: 'stale' } };
      }
      target.foldVerification = outcome;
      return { value: { status: 'updated' } };
    });
  }

  async _emitFoldVerifyAlert(packetIds, detail) {
    if (!this.options.foldAlert) return;
    const minutes = Math.round(this.options.foldVerifyCooldownMs / 60000);
    try {
      await this.options.foldAlert({
        key: 'fold-verify-failed',
        text: `⚠️ 折叠前核验连续 ${this.options.foldVerifyRetryLimit} 次都没成功。\n`
          + `这一批 ${packetIds.length} 个片段没验上，已经照常折叠了，没卡住对话。\n`
          + `${minutes} 分钟后自动重试；验成功会按核验结果回头修正这段摘要。\n`
          + `最后一次的报错：${detail.slice(0, 200)}`,
      });
    } catch (error) {
      this.options.log(`[fold-verify] 报警发送异常（不影响折叠）：${diagnosticError(error)}`);
    }
  }
}

module.exports = {
  FoldReview,
};
