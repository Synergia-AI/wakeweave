// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const C = require('../core/heartbeat-core');
const impulseModule = require('./heartbeat-impulse');

function createDeliveryFeedback({ publication, store, controller, impulseTable, clock, log, redactSensitiveText }) {
  return (effectId, attemptId, outcome) => {
    const result = publication.finishDelivery(effectId, attemptId, outcome);
    const effect = publication.state(s => s.effects.get(effectId)); // 只取这一条
    const savedAck = () => store.entries({ types: ['publication_result', 'publication_reconcile'] }).findLast(record => ['publication_result', 'publication_reconcile'].includes(record.type)
      && record.payload.effectId === effectId && record.payload.status === 'acked');
    if (result.status === 'acked' && effect.source === 'heartbeat' && effect.drive) {
      const saved = savedAck();
      const action = { effectId, drive: effect.drive, receipt: result.receipt };
      controller.updateMind(`${effectId}:delivery-feedback`, mind => C.satisfyDrive(mind, action, clock()),
        { kind: 'satisfaction', action, at: saved.at, order: saved.seq });
    }
    // 释放要求角色在获准聊天中发出的消息已确认送达，且正文明确完成释放。单有沟通尝试不计入，确认后进入不应期。
    if (result.status === 'acked') {
      let release = null, settles = [], table = null, selfHits = [];
      try {
        table = impulseTable();
        release = impulseModule.matchRelease(table, { chatRef: effect.chatRef, text: effect.text });
        if (effect.chatRef) selfHits = impulseModule.matchImpulse(table, { text: effect.text, isSelf: true,
          isGroup: effect.chatRef !== 'owner_dm' });
        if (effect.source === 'foreground') settles = impulseModule.matchSettles(table, { chatRef: effect.chatRef });
      } catch (_) { log('[heartbeat] 冲击表读取失败，本条回执不结算九维'); }
      // 角色已送达的回复按命中词推动自身驱动。按聊天、发送主体和维度单独冷却，以免占用他人的冷却窗。回放按 id 先结算冲击，再处理释放。
      if (selfHits.length) {
        const saved = savedAck(), text = String(effect.text || '');
        const term = selfHits[0].rule.slice(3), at = Math.max(0, text.indexOf(term) - 12);
        const impulse = { sourceId: `${effectId}:impulse-self`, chatKey: `${effect.chatRef}:self`,
          cooldownMs: effect.chatRef === 'owner_dm' ? table.cooldownMs.dm : table.cooldownMs.group,
          hourlyCap: table.hourlyCap, hits: selfHits, speaker: runtimeName('agentDisplay'),
          excerpt: redactSensitiveText(text.slice(at, at + 40).replace(/\s+/g, ' ').trim()).slice(0, 40) };
        if (C.impulseWouldApply(controller.state(state => state.mind), impulse, saved.at)) {
          controller.updateMind(impulse.sourceId, mind => C.applyImpulse(mind, impulse, clock()),
            { kind: 'impulse', impulse, at: saved.at, order: saved.seq });
        }
      }
      if (release) {
        const saved = savedAck();
        const action = { effectId: `${effectId}:release`, drive: release.drive,
          receipt: { ...result.receipt, effectId: `${effectId}:release` },
          release: { factor: release.factor, refractoryMs: release.refractoryMs } };
        controller.updateMind(`${effectId}:release`, mind => C.satisfyDrive(mind, action, clock()),
          { kind: 'satisfaction', action, at: saved.at, order: saved.seq });
      }
      // An ordinary reply in that chat settles the drive a little, at most once
      // per the same chat cooldown, without growing habit.
      // 三笔记账 at、order 相同，回放按 id 排（impulse-self < release < settle:…）。
      // settle 原来写在最前，实际写入顺序和回放顺序对不上，前缀复用每次失效，私聊一送达引擎就从头整段重放
      // （19–58 秒）。挪到最后写，写入顺序就是回放顺序；回放本来就这么算，脑子里的数不变。
      for (const settle of settles) {
        const cooldownKey = `settle\u0000${effect.chatRef}\u0000${settle.drive}`;
        const cooldownMs = effect.chatRef === 'owner_dm' ? table.cooldownMs.dm : table.cooldownMs.group;
        const last = controller.state(state => state.mind.impulse?.cooldowns?.[cooldownKey]);
        if (last !== undefined && clock() - last < cooldownMs) continue; // nothing to write
        const saved = savedAck(), id = `${effectId}:settle:${settle.drive}`;
        const action = { effectId: id, drive: settle.drive, receipt: { ...result.receipt, effectId: id },
          release: { factor: settle.factor, refractoryMs: 0, habit: false, cooldownKey, cooldownMs } };
        controller.updateMind(id, mind => C.satisfyDrive(mind, action, clock()),
          { kind: 'satisfaction', action, at: saved.at, order: saved.seq });
      }
    }
    return result;
  };
}

module.exports = { createDeliveryFeedback };
