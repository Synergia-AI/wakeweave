// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
// The Telegram cursor acknowledges receipt, not the result of an edit. Use the existing fsynced operation
// journal for the gap between those two events. Only queued (never started) intents can be resumed.
function createOwnerEditIntake({inbox, run, track = x => x, log = console.warn}) {
  const prefix = 'owner-edit:', op = (id, phase) => prefix + id + ':' + phase;
  const lanes = new Map(), held = new Set();
  function hold(id, lane) {
    held.add(lane);
    const state = inbox.getStateHeader(id);
    if (state && !['operator-paused','dead-letter','delivery-held','done'].includes(state.state))
      inbox.markOperatorPaused(id, new Error('编辑结果未知；保留原件，不自动重做'));
    log('编辑结果待核对 update=' + id + '；未自动重做');
  }
  function enqueue(record) {
    const {update, lane} = record.result, id = update.update_id;
    const serial = String(update.edited_message.chat.id);
    const previous = lanes.get(serial) || Promise.resolve();
    const task = previous.then(async () => {
      if (held.has(lane) || inbox.getOperationResult(op(id,'done'))) return;
      if (inbox.getOperationResult(op(id,'started'))) { hold(id,lane); return; }
      await run(update, () => { inbox.markOperationResult(op(id,'started'), id, {lane}); });
      inbox.markOperationResult(op(id,'done'), id, {});
    }).catch(error => { hold(id,lane); log('编辑处理异常 update='+ id + ': '+ diagnosticError(error)); });
    lanes.set(serial, task);
    track(task);
    void task.then(()=>{if(lanes.get(serial) === task) lanes.delete(serial)});
    return task;
  }
  function accept(update, lane, parentId = null) {
    const id = update.update_id;
    if (inbox.getOperationResult(op(id,'done'))) return;
    // This call must finish synchronously before writeState(OFFSET_FILE, ...).
    const record = inbox.markOperationResult(op(id,'intent'),id,{update,lane,parentId});
    return enqueue(record);
  }
  function resume() {
    const records = [...inbox.operationResults.values()].filter(r => r.operationKey.startsWith(prefix)
      && r.operationKey.endsWith(':intent') && !inbox.getOperationResult(op(r.updateId,'done')))
      .sort((a,b) => a.updateId-b.updateId);
    // Fence all uncertain edits before ordinary inbox replay can pick up a re-answer.
    for (const r of records) if (inbox.getOperationResult(op(r.updateId,'started'))) {
      if (inbox.isDone(r.updateId)) inbox.markOperationResult(op(r.updateId,'done'),r.updateId,{});
      else hold(r.updateId,r.result.lane);
    }
    for (const r of records) if (!held.has(r.result.lane)) enqueue(r);
  }
  return {accept,resume};
}
module.exports = {createOwnerEditIntake};
