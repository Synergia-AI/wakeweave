// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { withDrawingDeadline } = require('./bridge-drawing-registration.cjs');

function createBridgeDrawingDelivery({ drawingPort, reviewWake, tg, isGroupOpen, isDraining,
  sendWithGroupRateLimit, rateLimitedGroups, rateLimitStateDir, callbackTimeoutMs = 15_000, log = console }) {
  async function send(method, payload, bytes, guard) {
    const chatId = String(payload.chat_id);
    async function dispatch() {
      // 等待限速期间群可能关闭或桥可能停机。真正发出前再查一次。
      await guard();
      if (chatId.startsWith('-') && !isGroupOpen(payload.chat_id)) {
        throw Object.assign(new Error('group closed'), { notSent: true });
      }
      if (isDraining()) throw Object.assign(new Error('paused'), { notSent: true });
      const ack = await tg(method, payload, bytes ? { data: bytes, fileName: 'drawing.png' } : null, true);
      return ack.result;
    }
    if (!method.startsWith('send')) return dispatch();
    return sendWithGroupRateLimit(chatId, dispatch, {
      log: log.log, rateLimitedGroupIds: [...rateLimitedGroups],
      ...(rateLimitStateDir ? { stateDir: rateLimitStateDir } : {}),
    });
  }

  // 成功时和原来一样（等画图服务落账、再回按钮）；失败或超时只回主人一句实话，由 poll 推进 offset。
  // 连接中途断开或等不到回话，服务那边可能已经记下了，所以说「结果不明」；连接根本没建立或服务明确报错，才说没处理成。
  async function answerDrawingCallback(query, updateId) {
    let text;
    try {
      // 服务端按按钮原凭据去重，已处理的结果也照原文回给用户。
      text = await withDrawingDeadline(() => drawingPort.handle(query), callbackTimeoutMs);
    } catch (error) {
      const unknown = error?.code === 'DRAWING_RPC_TIMEOUT' || /outcome unknown/.test(String(error?.message || ''));
      log.error(`[drawing] 画图按钮 update=${updateId} ${unknown ? '结果不明' : '这次没处理成'}：${error?.message || error}`);
      text = unknown
        ? '画图服务这次没回话，这一下按钮的结果不明：可能已经生效，也可能没有。请稍后看看再决定要不要再点一次。'
        : '画图服务这次没处理成这一下按钮，请稍后再点一次。';
    }
    void tg('answerCallbackQuery', { callback_query_id: query.id, text: text ?? '无效确认' }).catch(() => {});
  }

  drawingPort?.onResults(async () => {
    await drawingPort.consume({ send });
    void reviewWake?.pump().catch(error => log.error('[drawing-review]', error.message));
  });
  return { answerDrawingCallback };
}
module.exports = { createBridgeDrawingDelivery };
