// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hash } = require('node:crypto');
require('../../../../apps/shared/install-agent-deploy-profile.js');
const { createBridgeLocalState } = require('../../../../apps/bridge/bridge-local-state.cjs');
const { InboxPublicationStore } = require('../../../../heartbeat/publication/heartbeat-inbox-publication');
const { HeartbeatBridgeReceipts } = require('../../../../heartbeat/publication/heartbeat-bridge-receipts');
const { nextRecord } = require('../../../../heartbeat/publication/heartbeat-publication-records');
const { normalizeIntent } = require('../../../../heartbeat/publication/heartbeat-publication');
const { makeOrigin } = require('../../../../heartbeat/publication/heartbeat-publication-origin');

function setup(t) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'upgrade-'));
  t.after(() => dir.remove());
  const directory = dir.path;
  const file = path.join(directory, 'telegram-live.jsonl');
  const cursor = path.join(directory, 'offset.txt');
  function start() {
    const state = createBridgeLocalState({ directory, startup: true, config: {},
      TOKEN: 'fixture', PRIVATE_USERS: new Set(['7']), WORKDIR: directory });
    t.after(() => state.releaseSingleInstanceLock());
    state.inbox.compactIfNeeded();
    return state;
  }
  return { file, cursor, start };
}

test('空目录首装从游标零收信，小账重启保留确认且不重复投递', t => {
  const { file, cursor, start } = setup(t);
  const first = start();
  assert.equal(first.initialOffset, 0);
  assert.equal(fs.readFileSync(cursor, 'utf8'), '0');
  assert.equal(first.inbox.pendingCount(), 0);
  const store = new InboxPublicationStore({ inbox: first.inbox, legacyStore: { entries: () => [] } });
  assert.equal(store.lastSeq, 0);
  const receipts = new HeartbeatBridgeReceipts({ store });
  assert.ok(first.inbox.receive({ update_id: 11 }));
  const params = { chat_id: 7, text: '首封' };
  receipts.prepare('effect', 'attempt', ['body'], 'h', 7);
  const part = receipts.tracker('effect', 'attempt', 'body');
  part.ack(part.before('sendMessage', params), { ok: true, result: { message_id: 42, chat: { id: 7 } } });
  first.inbox.markDone(11);
  fs.writeFileSync(cursor, '12');
  first.releaseSingleInstanceLock();
  const second = start();
  assert.equal(second.initialOffset, 12);
  assert.equal(second.inbox.receive({ update_id: 11 }), false);
  const cold = new HeartbeatBridgeReceipts({ store: new InboxPublicationStore({ inbox: second.inbox }) });
  const result = cold.tracker('effect', 'attempt', 'body').before('sendMessage', params);
  assert.equal(result.cached, true);
  assert.equal(result.result.result.message_id, 42);
  assert.equal(fs.readFileSync(file, 'utf8').includes('heartbeat-publication-block'), false);
  assert.equal(fs.existsSync(file + '.compact-floor.json.pending'), false);
});

test('带游标、待处理收件与旧门槛升级，自动迁移并可用随包工具展开最新进度', t => {
  const { file, cursor, start } = setup(t);
  const records = [];
  for (let i = 0; i < 400; i++) {
    records.push(nextRecord(records, 'bridge_publication_deferred', { text: '旧稿'.repeat(180) }, 'id-' + i, i));
  }
  const row = JSON.stringify({ state: 'heartbeat-publication-ready', heartbeatPublications: records });
  const original = row + '\n' + JSON.stringify({ state: 'received', updateId: 7, update: { update_id: 7 } }) + '\n';
  fs.writeFileSync(file, original);
  fs.writeFileSync(cursor, '8');
  const compactedBytes = Buffer.byteLength(original);
  fs.writeFileSync(file + '.compact-floor.json', JSON.stringify({ compactedBytes, floor: compactedBytes * 2 }));
  const state = start();
  assert.equal(state.initialOffset, 8);
  assert.ok(fs.statSync(file).size < compactedBytes / 2);
  assert.deepEqual(state.inbox.heartbeatPublications, records);
  assert.deepEqual(state.inbox.pendingUpdates(), [{ update_id: 7 }]);
  state.inbox.markDone(7);
  assert.ok(state.inbox.receive({ update_id: 8 }));
  state.releaseSingleInstanceLock();
  const old = file + '.v1';
  require('../../../../apps/scripts/cutover/inbox-v1.cjs').convert(file, old);
  assert.equal(fs.readFileSync(old, 'utf8').split('\n')[0], row);
  const { DurableInbox } = require('../../../../apps/bridge/bridge-inbox-composition.cjs');
  for (const filePath of [old, file]) {
    const reopened = new DurableInbox({ filePath });
    assert.ok(reopened.isDone(7));
    assert.deepEqual(reopened.pendingUpdates(), [{ update_id: 8 }]);
    assert.deepEqual(reopened.heartbeatPublications, records);
  }
  assert.equal(fs.readFileSync(cursor, 'utf8'), '8');
});

test('旧来源快照跨缓冲读，压缩不再把全部冻结稿合成一行，重启仍以首份为准', t => {
  const { file, cursor, start } = setup(t);
  const origins = [];
  for (let i = 0; i < 180; i++) {
    const causalIds = [String(i)];
    const turnId = 'foreground:' + hash('sha256', JSON.stringify(causalIds));
    const intent = normalizeIntent({ turnId, source: 'foreground', chatRef: 'owner_dm', current: true,
      text: '跨块换行\n"稿件"'.repeat(150) });
    origins.push(makeOrigin({ turnId, causalIds, currentEffectId: intent.effectId,
      effectIds: [intent.effectId], frozenIntents: [intent] }, i));
  }
  const original = JSON.stringify({ state: 'heartbeat-publication-origin-snapshot', heartbeatPublicationOrigins: origins });
  fs.writeFileSync(file, original + '\n');
  fs.writeFileSync(cursor, '8');
  const read = fs.readSync;
  const lengths = [];
  t.mock.method(fs, 'readSync', (fd, buffer, offset, size, pos) => {
    lengths.push(size);
    return read(fd, buffer, offset, size, pos);
  });
  const first = start();
  assert.ok(Math.max(...lengths) < Buffer.byteLength(original));
  assert.deepEqual([...first.inbox.heartbeatPublicationOrigins.values()], origins);
  first.releaseSingleInstanceLock();
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.ok(lines.every(line => Buffer.byteLength(line) <= 256 * 1024));
  const second = start();
  assert.deepEqual([...second.inbox.heartbeatPublicationOrigins.values()], origins);
  assert.deepEqual(second.inbox.recordHeartbeatPublicationOrigin(origins[0].plan, 999), origins[0]);
  second.releaseSingleInstanceLock();

  // 尾部冲突必须废弃整行，不能把前半行误当成完整的迁移凭据。
  const conflict = makeOrigin(origins[0].plan, 999);
  const corrupt = original.slice(0, -2) + ',' + JSON.stringify(conflict) + ']}';
  fs.writeFileSync(file, corrupt);
  const broken = start();
  assert.equal(broken.inbox.heartbeatPublicationOriginUnavailable, true);
  assert.equal(broken.inbox.heartbeatPublicationOrigins.size, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), corrupt);
});
