// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

const { deliveryFailureMetadata } = require('./delivery-failure-metadata');
const { engineAckRecords } = require('../contracts/inbox-engine-acks');

class InboxTransitions {
  constructor(journal) { this.journal = journal; }
  receive(update, { heartbeatActivity = null } = {}) {
    const updateId = Number(update?.update_id);
    if (!Number.isFinite(updateId)) throw new Error('Telegram update 缺少合法 update_id');
    const current = this.journal.getHeader(updateId);
    if (heartbeatActivity) {
      if (heartbeatActivity.updateId !== updateId) throw new Error('heartbeat_inbox_update_mismatch');
      this.journal.validateActivity({ heartbeatActivity });
    }
    const addActivity = () => { if (heartbeatActivity) this.journal.recordActivity(heartbeatActivity); };
    if (['done', 'dead-letter', 'operator-paused'].includes(current?.state)) { addActivity(); return false; }
    if (this.journal.isInflight(updateId)) { addActivity(); return false; }
    if (!current || !current.update) this.journal.append({ state: 'received', updateId, update,
      ...(heartbeatActivity ? { heartbeatActivity } : {}) });
    else addActivity();
    return true;
  }

  markProcessing(updateId, replay = false) {
    const id = Number(updateId);
    const prior = this.journal.getState(id);
    // 先落盘再标 inflight：append 抛错（磁盘满、权限抖动）时若 id 已在
    // inflight 里就没人清理了，而 inflight 同时是两条恢复通道的过滤条件和
    // 同 chat 顺序屏障——泄漏一个 id 就会把该 chat 堵死到进程重启为止。
    this.journal.append({
      state: 'processing',
      updateId: id,
      replay: Boolean(replay),
      ...(prior?.retryAuthorization ? { retryAuthorization: prior.retryAuthorization } : {}),
      attempts: Number(prior?.attempts || 0),
      update: prior?.update || this.journal.getOriginal(id),
      ...(prior?.preparedMessage ? { preparedMessage: prior.preparedMessage } : {}),
      ...(prior?.engineRecovery ? { engineRecovery: prior.engineRecovery } : {}),
      ...(prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
    });
    this.journal.startInflight(id);
  }

  markEngineRecovery(updateId, requestId, context) {
    const id = Number(updateId);
    const prior = this.journal.getState(id);
    if (!prior || ['done', 'dead-letter', 'operator-paused'].includes(prior.state)) {
      throw new Error(`update ${id} 无法记录原请求`);
    }
    if (prior.engineRecovery && prior.engineRecovery.requestId !== requestId) {
      throw new Error(`update ${id} 已有不同原请求，不能覆盖`);
    }
    const { at, ...state } = prior;
    return this.journal.append({ ...state, engineRecovery: { requestId: String(requestId), context } });
  }

  markGroupQueued(updateId, preparedMessage, replay = false) {
    const id = Number(updateId);
    if (!Number.isFinite(id)) throw new Error('group-queued 缺少合法 updateId');
    if (!preparedMessage || typeof preparedMessage !== 'object') {
      throw new Error(`group-queued update ${id} 缺少 preparedMessage`);
    }
    const prior = this.journal.getState(id);
    const durableMessage = { ...preparedMessage };
    delete durableMessage._delivery;
    const record = this.journal.append({
      state: 'group-queued',
      updateId: id,
      replay: Boolean(replay),
      ...(prior?.retryAuthorization ? { retryAuthorization: prior.retryAuthorization } : {}),
      attempts: Number(prior?.attempts || 0),
      update: prior?.update || this.journal.getOriginal(id),
      preparedMessage: durableMessage,
      ...(prior?.engineRecovery ? { engineRecovery: prior.engineRecovery } : {}),
      ...(prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
    });
    this.journal.startInflight(id);
    return record;
  }

  markDone(updateId) {
    const id = Number(updateId);
    this.journal.finishInflight(id);
    const acks = engineAckRecords(this.journal.getHeader(id), true);
    this.journal.append({ state: 'done', updateId: id, update: this.journal.getOriginal(id), ...(acks.length ? { engineAcks: acks } : {}) });
  }

  archiveTerminal(updateId, reason = 'operator-confirmed-no-replay') {
    const id = Number(updateId);
    if (!Number.isFinite(id)) throw new Error('terminal archive 缺少合法 updateId');
    const prior = this.journal.getState(id);
    if (!['dead-letter', 'operator-paused'].includes(prior?.state)) {
      throw new Error(`update ${id} 不是可归档的 dead-letter/operator-paused`);
    }
    const update = prior.update || this.journal.getOriginal(id);
    if (!update) {
      throw new Error(`update ${id} 缺少原始 update；请使用 archiveUnrecoverableOrphan`);
    }
    this.journal.finishInflight(id);
    return this.journal.append({
      state: 'done',
      updateId: id,
      update,
      attempts: Number(prior.attempts || 0),
      disposition: 'operator-archived-no-replay',
      archivedFromState: prior.state,
      reason: String(reason || 'operator-confirmed-no-replay').slice(0, 200),
    });
  }

  // 主人编辑了一条还没答出来的私聊（例如被安全模板拦下、正等重试）：原文不再重放，改由编辑后的文字重答
  // 已准备好回复或已有投递编号的条目保持原样，因为回复可能已经发出。
  // 主人编辑一条还没答出来的私聊时，先把原条目的正文换成编辑后的文字、
  // 停在 operator-paused（不会被自动重试抢答旧文字），答成了再销账；答失败就一直留在待处理里，
  // 投递管理命令能用编辑后的文字重试。若先销账再回答，失败时会丢失原条目与新回复。
  adoptOwnerEdit(updateId, editedMessage) {
    const id = Number(updateId);
    const prior = this.journal.getState(id);
    if (!prior || this.journal.isInflight(id) || prior.preparedMessage || prior.deliveryKey
        || !['operator-paused', 'delivery-unknown', 'paused', 'failed'].includes(prior.state)) return null;
    const update = prior.update || this.journal.getOriginal(id);
    if (!update?.message || !editedMessage
        || Number(editedMessage.message_id) !== Number(update.message.message_id)) return null;
    return this.journal.append({
      state: 'operator-paused',
      updateId: id,
      update: { ...update, message: { ...update.message, text: undefined, caption: undefined, caption_entities: undefined, entities: undefined, ...editedMessage } },
      attempts: Number(prior.attempts || 0),
      nextRetryAt: null,
      error: '她编辑了这条消息，按编辑后的文字处理',
      ownerEditedFromState: prior.state,
    });
  }

  supersedeByOwnerEdit(updateId) {
    const id = Number(updateId);
    const prior = this.journal.getState(id);
    if (!prior || this.journal.isInflight(id) || prior.preparedMessage || prior.deliveryKey
        || !['operator-paused', 'delivery-unknown', 'paused', 'failed'].includes(prior.state)) return null;
    const update = prior.update || this.journal.getOriginal(id);
    if (!update) return null;
    return this.journal.append({
      state: 'done',
      updateId: id,
      update,
      attempts: Number(prior.attempts || 0),
      disposition: 'superseded-by-owner-edit',
      archivedFromState: prior.state,
    });
  }

  archiveUnrecoverableOrphan(updateId, reason = 'operator-confirmed-original-unrecoverable') {
    const id = Number(updateId);
    if (!Number.isFinite(id)) throw new Error('orphan archive 缺少合法 updateId');
    const prior = this.journal.getState(id);
    if (!prior || prior.state === 'done') {
      throw new Error(`update ${id} 不是可归档的 orphan`);
    }
    if (prior.update || this.journal.hasOriginal(id)) {
      throw new Error(`update ${id} 仍有原文，不能冒充不可恢复 orphan 归档`);
    }
    this.journal.finishInflight(id);
    return this.journal.append({
      state: 'done',
      updateId: id,
      attempts: Number(prior.attempts || 0),
      disposition: 'unrecoverable-orphan-archived',
      archivedFromState: prior.state,
      reason: String(reason || 'operator-confirmed-original-unrecoverable').slice(0, 200),
    });
  }

  markFailed(updateId, error) {
    const id = Number(updateId);
    this.journal.finishInflight(id);
    const prior = this.journal.getState(id);
    const attempts = Number(prior?.attempts || 0) + 1;
    const deadLetter = attempts >= this.journal.maxAttempts();
    const delayMs = Math.min(this.journal.retryMaxMs(), this.journal.retryBaseMs() * (2 ** Math.min(attempts - 1, 12)));
    return this.journal.append({
      state: deadLetter ? 'dead-letter' : 'failed',
      updateId: id,
      update: prior?.update || this.journal.getOriginal(id),
      attempts,
      nextRetryAt: deadLetter ? null : Date.now() + delayMs,
      failureMetadata: deliveryFailureMetadata(error),
      ...(error?.engineResponseKnown && engineAckRecords(prior, true).length ? { engineAcks: engineAckRecords(prior, true) } : {}),
      ...(!error?.engineResponseKnown && prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
      error: diagnosticError(error),
      ...(prior?.preparedMessage ? { preparedMessage: prior.preparedMessage } : {}),
      ...(prior?.engineRecovery && !error?.engineRecoveryResolved ? { engineRecovery: prior.engineRecovery } : {}),
    });
  }

  markDeliveryUnknown(updateId, error, retryAfterMs = this.journal.retryMaxMs()) {
    const id = Number(updateId);
    this.journal.finishInflight(id);
    const prior = this.journal.getState(id);
    const attempts = Number(prior?.attempts || 0) + 1;
    const deadLetter = attempts >= this.journal.maxAttempts();
    const delayMs = Math.max(30_000, Number(retryAfterMs) || this.journal.retryMaxMs());
    return this.journal.append({
      state: deadLetter ? 'dead-letter' : 'delivery-unknown',
      updateId: id,
      update: prior?.update || this.journal.getOriginal(id),
      attempts,
      nextRetryAt: deadLetter ? null : Date.now() + delayMs,
      failureMetadata: deliveryFailureMetadata(error),
      error: diagnosticError(error),
      deliveryOutcome: 'unknown',
      deliveryKey: error?.deliveryKey == null ? null : String(error.deliveryKey),
      deliveryAttemptNumber: Number.isFinite(Number(error?.deliveryAttemptNumber))
        ? Number(error.deliveryAttemptNumber)
        : null,
      telegramMethod: error?.telegramMethod == null ? null : String(error.telegramMethod),
      ...(prior?.preparedMessage ? { preparedMessage: prior.preparedMessage } : {}),
      ...(prior?.engineRecovery ? { engineRecovery: prior.engineRecovery } : {}),
      ...(prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
    });
  }

  markDeliveryHeld(updateId, error) {
    const id = Number(updateId);
    const prior = this.journal.getState(id);
    const update = prior?.update || this.journal.getOriginal(id);
    const type = update?.message?.chat?.type;
    const privatePublication = type === 'private' && typeof error?.publicationEffectId === 'string'
      && error.publicationEffectId.length > 0;
    if ((!['group', 'supergroup'].includes(type) && !privatePublication)
      || !(error?.deliveryOutcome === 'unknown' || error?.deliveryUnknown)) {
      throw new Error('delivery held requires a group or frozen private publication and unknown delivery');
    }
    if (prior?.state === 'operator-paused' && prior.disposition === 'delivery-unknown-held-no-replay') {
      this.journal.finishInflight(id);
      return prior;
    }
    const state = this.journal.append({
      state: 'operator-paused', updateId: id, update,
      attempts: Number(prior?.attempts || 0), nextRetryAt: null,
      disposition: 'delivery-unknown-held-no-replay', deliveryOutcome: 'unknown',
      failureMetadata: deliveryFailureMetadata(error),
      error: diagnosticError(error),
      deliveryKey: error?.deliveryKey == null ? null : String(error.deliveryKey),
      publicationEffectId: error?.publicationEffectId == null ? null : String(error.publicationEffectId),
      deliveryAttemptNumber: Number.isFinite(Number(error?.deliveryAttemptNumber))
        ? Number(error.deliveryAttemptNumber) : null,
      telegramMethod: error?.telegramMethod == null ? null : String(error.telegramMethod),
      ...(prior?.preparedMessage ? { preparedMessage: prior.preparedMessage } : {}),
      ...(prior?.engineRecovery ? { engineRecovery: prior.engineRecovery } : {}),
      ...(prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
    });
    this.journal.finishInflight(id);
    return state;
  }

  requeueDeadLetter(updateId, reason = 'operator-requeue') {
    return this.requeueTerminal(updateId, ['dead-letter'], reason);
  }

  requeueDone(updateId, reason = 'operator-requeue-done') {
    return this.requeueTerminal(updateId, ['done'], reason);
  }

  requeueOperatorPaused(updateId, reason = 'operator-requeue-paused') {
    return this.requeueTerminal(updateId, ['operator-paused'], reason);
  }

  // failed 正常会自动重试，本不需要人工入口；但断链导致自动通道跳过它时，
  // 没有这个入口就连人工都救不了（只要 updates 索引里还留着原文就能救）。
  requeueFailed(updateId, reason = 'operator-requeue-failed') {
    return this.requeueTerminal(updateId, ['failed'], reason);
  }

  requeueTerminal(updateId, allowedStates, reason) {
    const id = Number(updateId);
    const prior = this.journal.getState(id);
    const update = prior?.update || this.journal.getOriginal(id);
    if (!allowedStates.includes(prior?.state) || !update) {
      throw new Error(`update ${id} 不是可重排的 ${allowedStates.join('/')}`);
    }
    return this.journal.append({
      state: 'received',
      updateId: id,
      update,
      attempts: 0,
      nextRetryAt: Date.now(),
      requeuedFrom: prior.state,
      retryAuthorization: require('node:crypto').randomUUID(),
      reason: String(reason || 'operator-requeue').slice(0, 200),
    });
  }

  markPaused(updateId, error, retryAfterMs = 5 * 60 * 1000) {
    const id = Number(updateId);
    this.journal.finishInflight(id);
    const prior = this.journal.getState(id);
    return this.journal.append({
      state: 'paused',
      updateId: id,
      update: prior?.update || this.journal.getOriginal(id),
      attempts: Number(prior?.attempts || 0),
      nextRetryAt: Date.now() + Math.max(30_000, Number(retryAfterMs) || 0),
      failureMetadata: deliveryFailureMetadata(error),
      ...(error?.engineResponseKnown && engineAckRecords(prior, true).length ? { engineAcks: engineAckRecords(prior, true) } : {}),
      ...(!error?.engineResponseKnown && prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
      error: diagnosticError(error),
      ...(error?.code ? { pauseCode: String(error.code) } : {}),
      ...(prior?.preparedMessage ? { preparedMessage: prior.preparedMessage } : {}),
      ...(error?.code === 'ENGINE_RECOVERY_PENDING' && error.requestId && error.requestContext
        ? { engineRecovery: { requestId: String(error.requestId), context: error.requestContext } }
        : prior?.engineRecovery && !error?.engineRecoveryResolved ? { engineRecovery: prior.engineRecovery } : {}),
    });
  }

  markOperatorPaused(updateId, error) {
    const id = Number(updateId);
    this.journal.finishInflight(id);
    const prior = this.journal.getState(id);
    return this.journal.append({
      state: 'operator-paused',
      updateId: id,
      update: prior?.update || this.journal.getOriginal(id),
      attempts: Number(prior?.attempts || 0),
      nextRetryAt: null,
      failureMetadata: deliveryFailureMetadata(error),
      ...(error?.engineResponseKnown && engineAckRecords(prior, true).length ? { engineAcks: engineAckRecords(prior, true) } : {}),
      ...(!error?.engineResponseKnown && prior?.engineAcks?.length ? { engineAcks: prior.engineAcks } : {}),
      error: diagnosticError(error),
      ...(prior?.preparedMessage ? { preparedMessage: prior.preparedMessage } : {}),
      ...(prior?.engineRecovery ? { engineRecovery: prior.engineRecovery } : {}),
    });
  }
}

module.exports = { InboxTransitions };
