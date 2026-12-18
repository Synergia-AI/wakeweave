// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBridgeDrawingDelivery } = require('../../../../tools/drawing/bridge-drawing-delivery.cjs');

test('画图限速队列在发送前复查群开关和暂停，原样交回回执，消费完成后唤醒', async () => {
  const trace = [], receipts = [];
  const bytes = Buffer.from('合成图片');
  const ack = { message_id: 11 };
  let notify, open = true, paused = false, onLimit = () => {};
  let method = 'sendPhoto', chat = -1, guardError = false;
  const drawingPort = {
    onResults(fn) { notify = fn; },
    async consume({ send }) {
      const result = await send(method, { chat_id: chat }, method === 'sendPhoto' ? bytes : null, async () => {
        trace.push('检查');
        if (guardError) throw Error('已撤销');
      });
      receipts.push(result);
    },
  };
  createBridgeDrawingDelivery({
    drawingPort, reviewWake: { async pump() { trace.push('唤醒'); } },
    async tg(name, payload, file, drawing) {
      assert.equal(name, method);
      assert.equal(payload.chat_id, chat);
      assert.deepEqual(file, method === 'sendPhoto' ? { data: bytes, fileName: 'drawing.png' } : null);
      assert.equal(drawing, true);
      trace.push('发送');
      return { result: ack };
    },
    isDraining: () => paused, isGroupOpen: id => { assert.equal(id, chat); return open; },
    rateLimitedGroups: new Set(['-1']), rateLimitStateDir: 'fixture',
    async sendWithGroupRateLimit(id, dispatch, options) {
      assert.equal(id, String(chat));
      assert.deepEqual(options.rateLimitedGroupIds, ['-1']);
      assert.equal(options.stateDir, 'fixture');
      trace.push('排队');
      onLimit();
      return dispatch();
    },
  });
  await notify();
  onLimit = () => { open = false; };
  await assert.rejects(notify(), { message: 'group closed', notSent: true });
  onLimit = () => { open = true; paused = true; };
  await assert.rejects(notify(), { message: 'paused', notSent: true });
  guardError = true;
  await assert.rejects(notify(), { message: '已撤销' });
  method = 'editMessageText'; chat = 1; paused = false; open = false; guardError = false;
  await notify();
  assert.deepEqual(receipts, [ack, ack]);
  assert.deepEqual(trace, ['排队', '检查', '发送', '唤醒', '排队', '检查', '排队', '检查', '排队', '检查', '检查', '发送', '唤醒']);
});

test('画图按钮依次应答确认、重复、无效、结果不明与明确失败', async () => {
  const replies = [], logs = [], query = { id: 'button' };
  const answers = ['收到确认，等待发送', '已处理：approved', null, Error('outcome unknown'), Error('断开')];
  const drawingPort = { onResults() {}, async handle(input) {
    assert.equal(input, query);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  } };
  const { answerDrawingCallback } = createBridgeDrawingDelivery({ drawingPort,
    log: { error: text => logs.push(text) },
    tg: async (method, payload) => {
      assert.equal(method, 'answerCallbackQuery');
      assert.equal(payload.callback_query_id, query.id);
      replies.push(payload.text);
    },
  });
  for (let id = 1; id <= 5; id++) await answerDrawingCallback(query, id);
  assert.deepEqual(replies, ['收到确认，等待发送', '已处理：approved', '无效确认',
    '画图服务这次没回话，这一下按钮的结果不明：可能已经生效，也可能没有。请稍后看看再决定要不要再点一次。',
    '画图服务这次没处理成这一下按钮，请稍后再点一次。']);
  assert.deepEqual(logs, ['[drawing] 画图按钮 update=4 结果不明：outcome unknown', '[drawing] 画图按钮 update=5 这次没处理成：断开']);
});
