// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { createHash } = require('node:crypto');
const {
  captureFoldSources,
  archivedFoldCommit,
  recoverFoldSources,
} = require('./fold-recovery-sources.js');
const { heartbeatProjection, publicationProjection } = require('../../core/history/round-context-projection');
const { isGroupFoldRound, estimateTokens, projectRound } = require('../../core/history/history-round-projection.js');

class HistoryFoldCycle {
  constructor(options, operations) {
    this.options = options;
    this.operations = operations;
    this._backgroundFold = null;
    this._foldRequested = false;
  }

  get pendingTask() { return this._backgroundFold; }
  get requested() { return this._foldRequested; }

  _activeTokenCount(rounds) {
    return (rounds || []).reduce(
      (sum, round) => sum
        + estimateTokens(this.options.renderOwnerForContext(round.user))
        + estimateTokens(this.options.renderAssistantForContext(round.assistant)),
      0,
    );
  }

  _foldPlan(data) {
    const FOLD_BATCH_MAX = this.options.roundsBudget;
    const allTokensNow = this._activeTokenCount(data.rounds);
    const overSoftWatermark = this.options.tokenDrivenFold
      && allTokensNow > this.options.activeSoftTokenWatermark
      && data.rounds.length > this.options.minimumRawTailRounds;
    const overRoundHardLimit = this.options.tokenDrivenFold && data.rounds.length > this.options.roundHardLimit;
    const overLegacyRoundsBudget = !this.options.tokenDrivenFold
      && data.rounds.length > this.options.roundsBudget + FOLD_BATCH_MAX;
    const overHardTokenCap = allTokensNow > this.options.hardTokenCap;
    if (!overSoftWatermark && !overRoundHardLimit && !overLegacyRoundsBudget && !overHardTokenCap) {
      return { status: 'idle' };
    }

    let batchEnd;
    if (this.options.tokenDrivenFold) {
      const removable = overHardTokenCap && data.rounds.length <= this.options.minimumRawTailRounds
        ? data.rounds.length
        : Math.max(0, data.rounds.length - this.options.minimumRawTailRounds);
      const desiredRemoval = overSoftWatermark
        ? Math.max(1, allTokensNow - this.options.activeTargetTokenWatermark)
        : 1;
      let removedTokens = 0;
      batchEnd = 0;
      const roundTargetFloor = Math.max(
        this.options.minimumRawTailRounds,
        Math.floor(this.options.roundHardLimit * 0.8),
      );
      const roundOverflow = Math.max(0, data.rounds.length - roundTargetFloor);
      for (const round of data.rounds) {
        if (batchEnd >= Math.min(removable, FOLD_BATCH_MAX)) break;
        removedTokens += estimateTokens(this.options.renderOwnerForContext(round.user))
          + estimateTokens(this.options.renderAssistantForContext(round.assistant));
        batchEnd += 1;
        if (removedTokens >= desiredRemoval && batchEnd >= Math.max(1, roundOverflow)) break;
      }
    } else {
      const excessRounds = Math.max(0, data.rounds.length - this.options.roundsBudget);
      batchEnd = Math.min(
        Math.max(excessRounds, overHardTokenCap ? FOLD_BATCH_MAX : 1),
        FOLD_BATCH_MAX,
        data.rounds.length,
      );
    }
    if (!batchEnd) {
      this.options.log(
        `[history] 已超过 token 水位但只剩 ${data.rounds.length} 轮原文保护尾部，`
        + `暂不折叠（tokens=${allTokensNow} soft=${this.options.activeSoftTokenWatermark}）`,
      );
      return { status: 'protected-tail' };
    }
    const foldState = data.foldState || { consecutiveFailures: 0, nextRetryAt: 0 };
    const escalationCap = this.options.hardTokenCap * 1.5;
    if (Date.now() < Number(foldState.nextRetryAt || 0) && allTokensNow <= escalationCap) {
      this.options.log(
        `[history] 折叠退避中，保留全部轮次，nextRetryAt=`
        + `${new Date(foldState.nextRetryAt).toISOString()}`,
      );
      return { status: 'backoff', nextRetryAt: Number(foldState.nextRetryAt || 0) };
    }
    return {
      status: 'ready',
      toFold: structuredClone(data.rounds.slice(0, batchEnd)),
      allTokensNow,
      escalationCap,
      priorFailures: Number(foldState.consecutiveFailures || 0),
    };
  }

  _roundIdentity(round) {
    const causalKey = this.operations._causalKey(round?.causalIds);
    if (causalKey) return `causal:${causalKey}`;
    return `content:${createHash('sha256').update(JSON.stringify({
      ts: round?.ts || null,
      sourceMessageId: round?.sourceMessageId || null,
      user: String(round?.user || ''),
      assistant: String(round?.assistant || ''),
    })).digest('hex')}`;
  }

  _prefixMatches(rounds, expected) {
    if ((rounds || []).length < expected.length) return false;
    return expected.every(
      (round, index) => this._roundIdentity(rounds[index]) === this._roundIdentity(round)
        && JSON.stringify(rounds[index]) === JSON.stringify(round),
    );
  }

  _requestBackgroundFold() {
    if (this.options._closing) return;
    if (this.options.foldExecutionMode === 'external') {
      if (!this.options.onFoldRequested) return;
      this._foldRequested = true;
      if (this._backgroundFold) return;
      const request = (async () => {
        let last = { status: 'idle' };
        while (this._foldRequested && !this.options._closing) {
          this._foldRequested = false;
          last = await this.operations._mutateState((data) => {
            const plan = this.operations._foldPlan(data);
            if (plan.status !== 'ready') return { save: false, value: plan };
            return {
              save: false,
              value: {
                status: 'queued',
                idempotencyKey: `fold:${plan.toFold.map((round) => this._roundIdentity(round)).join('|')}`,
                rounds: structuredClone(plan.toFold),
              },
            };
          });
          if (last.status === 'queued') this.options.onFoldRequested(last);
        }
        return last;
      })();
      this._backgroundFold = request;
      request.catch((error) => {
        this.options.log(`[history] 折叠任务入队失败，原始轮次保持 active：${diagnosticError(error)}`);
      }).finally(() => {
        if (this._backgroundFold === request) this._backgroundFold = null;
      });
      return;
    }
    this._foldRequested = true;
    if (this._backgroundFold) return;
    const worker = (async () => {
      while (this._foldRequested && !this.options._closing) {
        this._foldRequested = false;
        await this._runBackgroundFold();
      }
    })();
    this._backgroundFold = worker;
    worker.catch((error) => {
      this.options.log(`[history] 后台折叠任务失败，原始轮次保持 active：${diagnosticError(error)}`);
    }).finally(() => {
      if (this._backgroundFold === worker) this._backgroundFold = null;
      if (this._foldRequested && !this.options._closing) this._requestBackgroundFold();
    });
  }

  async _runBackgroundFold(foldCommitId = null) {
    const plan = await this.operations._mutateState((data) => ({
      save: false,
      value: this.operations._foldPlan(data),
    }));
    if (plan.status !== 'ready') return plan;

    const foldSources = foldCommitId ? captureFoldSources(this.options.transcriptFile, plan.toFold, projectRound) : null;
    const generated = await this.operations._generateFoldSummary(plan.toFold, plan.toFold.length);
    if (generated) {
      // 摘要刚出炉、原文还在手上，就地跟原文对一遍。一次请求。
      const proofread = await this.operations._proofreadFoldSummary(plan.toFold, generated.text);
      if (proofread.status === 'aborted') {
        return { status: 'aborted' };
      }
      if (proofread.status === 'corrected' && proofread.text) {
        generated.metadata = {
          ...generated.metadata,
          proofreadFrom: generated.text,
          proofreadReason: proofread.reason,
        };
        generated.text = proofread.text;
      }
      if (foldCommitId) generated.metadata = { ...generated.metadata, foldCommitId };
      if (['clean', 'corrected', 'unchecked'].includes(proofread.status)) {
        const { text, ...record } = proofread;
        generated.metadata = { ...generated.metadata, foldProofread: record };
      }
      const committed = await this.operations._mutateState((data) => {
        if (!this._prefixMatches(data.rounds, plan.toFold)) {
          return { save: false, value: { status: 'stale' } };
        }
        this.operations._appendSummaryToData(
          data,
          generated.text,
          plan.toFold.length,
          {...generated.metadata, ...(foldCommitId
            ? {foldSources}
            : {})},
        );
        data.rounds = data.rounds.slice(plan.toFold.length);
        delete data.foldState;
        return { value: { status: 'folded', rounds: plan.toFold } };
      });
      if (committed.status === 'folded') {
        this.operations._appendFoldDiary(
          generated.text,
          plan.toFold.length,
          generated.metadata?.foldRoute,
          generated.metadata?.sourceRange,
        );
        if (this.options.onFolded) {
          try {
            this.options.onFolded({
              foldedRounds: plan.toFold.length,
              rounds: structuredClone(plan.toFold),
              sourceRange: generated.metadata?.sourceRange || null,
            });
          } catch (error) {
            this.options.log(`[history] onFolded 回调失败（折叠已落盘，worker 任务需从日志补录）：${diagnosticError(error)}`);
          }
        }
      } else {
        this._foldRequested = true;
      }
      return committed;
    }

    const failed = await this.operations._mutateState((data) => {
      if (!this._prefixMatches(data.rounds, plan.toFold)) {
        return { save: false, value: { status: 'stale' } };
      }
      const failures = Number(data.foldState?.consecutiveFailures || 0) + 1;
      const activeTokens = this._activeTokenCount(data.rounds);
      data.foldState = {
        consecutiveFailures: failures,
        lastFailureAt: Date.now(),
        nextRetryAt: Date.now()
          + Math.min(60 * 60 * 1000, 30 * 1000 * (2 ** Math.min(failures - 1, 7))),
      };
      if (
        activeTokens > plan.escalationCap
        || (this.options.semanticMemoryMode !== 'full' && failures >= 3)
      ) {
        if (!this.operations._archiveOverflow(plan.toFold)) {
          return { value: { status: 'failed', failures, nextRetryAt: data.foldState.nextRetryAt } };
        }
        const fallbackLabel = this.options.semanticMemoryMode === 'full'
          ? '【未核验原文索引·仅供上下文应急，不得进入日卡、周卡或稳定记忆】'
          : '【未压缩速记·LLM折叠失败期间的粗摘要】';
        const digest = plan.toFold.map((round) => {
          const time = this.operations._localTimeLabel(round.ts);
          const heartbeat = heartbeatProjection(round);
          if (heartbeat) return `${time ? `[${time}] ` : ''}${this.options.memoryPolicy.agent.displayName}自主经历（她不在这一轮里，写到她的都是我写的）：${heartbeat.text}`;
          const owner = this.options.renderOwnerForContext(round.user);
          const assistant = this.options.renderAssistantForContext(round.assistant) + publicationProjection(round);
          const inputLabel = isGroupFoldRound(round)
            ? 'Group transcript (inner sender fields are authoritative)'
            : this.options.memoryPolicy.owner.displayName;
          const input = `${time ? `[${time}] ` : ''}${inputLabel}：${String(owner).slice(0, 80)}…`;
          return round.ingressOnly === true
            ? input
            : `${input}／${this.options.memoryPolicy.agent.displayName}：${String(assistant).slice(0, 120)}…`;
        }).join('\n');
        const stamped = `${this.operations._foldRangeLabel(plan.toFold, plan.toFold.length)}\n`
          + `${fallbackLabel}\n${digest}`;
        this.operations._appendSummaryToData(data, stamped, plan.toFold.length, {
          ...this.operations._summaryMetadata(plan.toFold),
          ...(foldCommitId ? { foldCommitId, foldSources } : {}),
          semanticStatus: this.options.semanticMemoryMode === 'full'
            ? 'unverified_excerpt'
            : 'legacy_mechanical_digest',
        });
        data.rounds = data.rounds.slice(plan.toFold.length);
        delete data.foldState;
        return { value: { status: 'mechanical', failures, text: stamped, rounds: plan.toFold } };
      }
      return { value: { status: 'failed', failures, nextRetryAt: data.foldState.nextRetryAt } };
    });
    if (failed.status === 'mechanical') {
      this.operations._appendFoldDiary(failed.text, plan.toFold.length, null, this.operations._summaryMetadata(plan.toFold).sourceRange);
      this.options.log(
        `[history] LLM 折叠不可用（连败${failed.failures}次），`
        + `降级机械速记折叠 ${plan.toFold.length} 轮（原文已存 overflow 档）`,
      );
    } else if (failed.status === 'stale') {
      this._foldRequested = true;
    }
    return failed;
  }

  runWorkerFoldOnce(foldCommitId = null) {
    if (this.options.foldExecutionMode !== 'worker') {
      throw new Error('runWorkerFoldOnce 只能在 memory worker history 上执行');
    }
    return this._runBackgroundFold(foldCommitId);
  }

  getFoldCommit(foldCommitId) {
    const key = String(foldCommitId || '');
    if (!key) return null;
    return (this.operations._load().summaryHistory || []).find((entry) => entry.foldCommitId === key)
      || archivedFoldCommit(`${this.options.historyFile}.summary-archive.jsonl`, key);
  }

  hasFoldCommit(foldCommitId) {
    return Boolean(this.getFoldCommit(foldCommitId));
  }

  recoverFoldRounds(foldCommitId) {
    const entry = this.getFoldCommit(foldCommitId);
    if (!entry) throw new Error('找不到已提交的 fold commit');
    return recoverFoldSources(this.options.transcriptFile, entry, projectRound);
  }
}

module.exports = {
  HistoryFoldCycle,
};
