// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramTransport } = require('../../../../channels/telegram/transport/bridge-telegram-transport.cjs');

const upload = { data: Buffer.from('fixture bytes'), fileName: 'draft.png' };
const params = { chat_id: 7, caption: 'synthetic', reply_parameters: { message_id: 3 } };

test('legacy registration guard can reject an upload before the wire', async () => {
  const calls = [];
  const tg = createTelegramTransport({
    api: 'offline:',
    checkLegacyUpload: async data => { calls.push(data); throw Error('already registered'); },
    request: async () => assert.fail('no network after registration refusal'),
  });
  await assert.rejects(tg('sendDocument', params, upload), /already registered/);
  assert.deepEqual(calls, [upload.data]);
});

test('managed drawing uses multipart photo, an explicit Telegram refusal has no remote effect', async () => {
  const tg = createTelegramTransport({
    api: 'offline:',
    checkLegacyUpload: async () => assert.fail('managed drawing may bypass the legacy gate'),
    request: async (url, { headers, body }) => {
      assert.equal(url, 'offline:/sendPhoto');
      assert.deepEqual(headers, {});
      assert.equal(body.get('reply_parameters'), JSON.stringify(params.reply_parameters));
      assert.equal(body.get('photo').type, 'image/png');
      assert.equal(body.get('photo').name, upload.fileName);
      assert.deepEqual(Buffer.from(await body.get('photo').arrayBuffer()), upload.data);
      return { status: 429, ok: false, json: async () => ({ ok: false, error_code: 429, parameters: { retry_after: 4 } }) };
    },
  });
  await assert.rejects(tg('sendPhoto', params, upload, true), error =>
    error.status === 429 && error.notSent === true && error.retryAfter === 4);
});

test('an upload can only use document or a managed photo', async () => {
  const tg = createTelegramTransport({ api: 'offline:', checkLegacyUpload: async () => {},
    request: async () => assert.fail('unsupported method must not reach wire') });
  await assert.rejects(tg('sendPhoto', params, upload), /publication_upload_method_invalid/);
  await assert.rejects(tg('sendMessage', params, upload, true), /publication_upload_method_invalid/);
});

test('明确拒绝失效引用时仍可去掉引用，网关失败和异常正文都不能触发再发', async () => {
  const { sendWithMissingReplyFallback } = require('../../../../channels/telegram/transport/telegram-reply-fallback.js');
  for (const status of [400, 502]) {
    const calls = [];
    const tg = createTelegramTransport({ api: 'offline:', request: async (_, { body }) => {
      calls.push(JSON.parse(body));
      if (calls.length === 2) return Response.json({ ok: true, result: { message_id: 9 } });
      return Response.json({ ok: false, error_code: status,
        description: '样本文本 message to be replied not found 合成凭据' }, { status });
    } });
    const send = sendWithMissingReplyFallback(tg, 'sendMessage', { chat_id: 7, reply_parameters: { message_id: 8 } });
    if (status === 400) {
      assert.equal((await send).result.message_id, 9);
      assert.equal(calls[1].reply_parameters, undefined);
    } else {
      await assert.rejects(send, error => {
        assert.doesNotMatch(error.message, /样本文本|合成凭据/);
        assert.equal(error.deliveryOutcome, 'unknown');
        return true;
      });
      assert.equal(calls.length, 1);
    }
  }
});
