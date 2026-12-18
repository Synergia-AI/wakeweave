// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const cancelled = Symbol('发出前取消');
const { telegramRequestTimeoutMs } = require('./telegram-request-policy.js');
const { isConnectionDrop } = require('./dm-transport-retry.js');
const { telegramErrorDiagnostics } = require('../../../core/durable/telegram-error-diagnostics.js');

// The caller owns drawing registration and the current DM roster; HTTP encoding,
// response classification and the private one-retry policy stay at this boundary.
function createTelegramTransport({
  api,
  request = (...args) => fetch(...args),
  isPrivateChat = () => false,
  checkLegacyUpload,
  log = (...args) => console.log(...args),
}) {
  return async function tg(method, params, upload = null, drawing = false, {
    retryTransport = true, requireMessageReceipt = false, shouldSend,
  } = {}) {
    let body = JSON.stringify(params), headers = { 'Content-Type': 'application/json' };
    if (upload) {
      // 收件时没登记成的下载，先补登记，denyLegacy 才认得出托管画。
      if (!drawing) await checkLegacyUpload(upload.data);
      const isPhoto = drawing && method === 'sendPhoto';
      const field = isPhoto ? 'photo' : 'document';
      if (!isPhoto && method !== 'sendDocument') throw new Error('publication_upload_method_invalid');
      body = new FormData();
      for (const [key, value] of Object.entries(params)) if (key !== field) {
        body.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
      const type = isPhoto ? 'image/png' : 'application/octet-stream';
      body.append(field, new Blob([upload.data], { type }), upload.fileName);
      headers = {};
    }
    // 新建连接也可能出现 ECONNRESET，不能归因于旧连接复用。避免为每条请求无谓重建连接。
    const send = async () => {
      // 补登记、限速与建连退避都可能跨过群停止，最后一次核对紧挨实际请求。
      if (shouldSend && !shouldSend()) return cancelled;
      try {
        return await request(`${api}/${method}`, {
          method: 'POST',
          headers, body,
          signal: AbortSignal.timeout(telegramRequestTimeoutMs(method, params)),
        });
      } catch (error) {
        // 先按原异常判定是否可能已送达。向外仅传递分类，不能让 URL 或响应正文进入 cause。
        const { name, status, transportCodes } = telegramErrorDiagnostics(error);
        const failure = new Error('fetch failed');
        failure.name = name;
        if (status) failure.status = status;
        if (transportCodes.length) failure.code = transportCodes[0];
        if (transportCodes.length > 1) failure.errors = transportCodes.slice(1).map(code => ({ code }));
        if (!isConnectionDrop(error) && (method.startsWith('send') || error?.deliveryOutcome === 'unknown')) {
          failure.deliveryOutcome = 'unknown';
        }
        throw failure;
      }
    };
    let res, retried = false;
    try {
      res = await send();
    } catch (error) {
      // 私聊只对明确建连失败等待 1.5 秒再发一次，群聊不重试。
      if (!retryTransport || drawing || !isPrivateChat(String(params?.chat_id))
          || !['sendMessage', 'sendDice', 'sendSticker', 'sendDocument'].includes(method)
          || !isConnectionDrop(error)) throw error;
      const codes = telegramErrorDiagnostics(error).transportCodes.join(',');
      log(`[dm-retry] ${method} 私聊建连失败 [${codes}]，1.5 秒后再发一次`);
      await new Promise(resolve => setTimeout(resolve, 1500));
      res = await send();
      retried = true;
    }
    if (res === cancelled) return { skipped: true };
    if (method === 'getMe' && [401, 404].includes(res.status)) {
      const baseHint = res.status === 404 ? '请同时核对 Bot API 基址 TELEGRAM_API_BASE。' : '';
      log(`Telegram getMe ${res.status}，请核对部署根 .env（Docker 卷内 /data 目录下的 .env）的 BOT_TOKEN。`
        + '从 BotFather 复制完整令牌，包括冒号和两侧内容。' + baseHint + '保存后重启桥。');
    }
    let data;
    try {
      data = await res.json();
    } catch {
      const error = new Error(`Telegram ${method} 响应无法解析`);
      error.status = res?.status;
      // 网关响应无法证明上游没有执行请求。
      error.deliveryOutcome = 'unknown';
      throw error;
    }
    if (!res.ok || data?.ok !== true) {
      const description = typeof data?.description === 'string' ? data.description : '';
      const detail = /\bmessage to be replied not found\b/i.test(description) ? 'message to be replied not found'
        : /chat not found/i.test(description) ? 'chat not found' : 'HTTP ' + res.status;
      const error = new Error(`Telegram ${method} 失败：${detail}`);
      error.status = res.status;
      error.telegramErrorCode = Number.isInteger(data?.error_code) ? data.error_code : undefined;
      const rejected = data?.ok === false && data.result == null && Number.isInteger(data.error_code)
        && data.error_code >= 400 && data.error_code < 600 && (res.ok || res.status === data.error_code)
        && (description.trim()
          || (data.error_code === 429 && Number.isSafeInteger(data.parameters?.retry_after)
            && data.parameters.retry_after > 0));
      // 上游已接收后网关仍可能返回格式完整的 5xx，不能据此重发变更请求。
      if (!rejected || (method.startsWith('send') && data.error_code >= 500)) error.deliveryOutcome = 'unknown';
      else error.notSent = true;
      const seconds = data?.parameters?.retry_after;
      error.retryAfter = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      throw error;
    }
    // 服务端不能用本地的取消字段覆盖一次可能成功的变更。
    if (method.startsWith('send') && (data.error_code != null || Object.hasOwn(data, 'skipped'))) {
      throw Object.assign(new Error(`Telegram ${method} 回执字段冲突`), {
        status: res.status, deliveryOutcome: 'unknown',
      });
    }
    if (requireMessageReceipt) {
      const messageId = data.result?.message_id;
      const chatId = data.result?.chat?.id;
      if (!Number.isSafeInteger(messageId) || messageId <= 0
          || (data.result?.chat != null && ((!Number.isSafeInteger(chatId) && typeof chatId !== 'string')
            || String(chatId) !== String(params.chat_id)))) {
        throw Object.assign(new Error(`Telegram ${method} 缺少有效消息回执`), {
          status: res.status, deliveryOutcome: 'unknown',
        });
      }
    }
    if (retried) log(`[dm-retry] ${method} 再发成功（HTTP ${res.status}，回执检查通过）`);
    return data;
  };
}

module.exports = { createTelegramTransport };
