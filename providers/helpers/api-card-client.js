// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

// 直连写卡客户端：写手走一家 OpenAI 兼容站，不经 Sol/Opus 的取件目录。
// 用户：角色日卡备用写手接 miyaip 的 gpt-5.6-sol，排在 Opus 后面、家中成员订阅的 Sol 前面。
// 大卡可能要写超过五分钟。非流式等待响应头会撞到五分钟上限，因此使用流式。
// 这里用 http(s).request 而不是 fetch，免得再被 undici 的默认超时掐断。
// 不带破甲提示词。写不成一律抛错，由上层写手链选择下一个可用实现。

const { dayWriterChain } = require('../../core/contracts/card-writer.js');
const http = require('node:http');
const https = require('node:https');
const { setTimeout: delay } = require('node:timers/promises');
const { runMemoryModelIO } = require('../../core/transport/memory-model-stop.js');
const { runCardWriter } = require('../../core/transport/card-writer-resume.js');
const { providerResponseError } = require('../openai-compatible/provider-http-diagnostics.js');

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// 明显不是一张卡（拒绝语、错误提示）。简要版最短也要 600 字，修订稿不会比原稿短一成。
const MIN_CARD_CHARS = 200;

function cardError(message, code, status = null) {
  const error = new Error(message);
  error.code = code;
  if (status != null) error.status = status;
  return error;
}

function streamOnce({ url, key, payload, timeoutMs, idleMs, station, signal, beforeSend }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = JSON.stringify(payload);
    const transport = target.protocol === 'http:' ? http : https;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      fn(value);
    };
    const req = transport.request(target, {
      method: 'POST',
      ...(signal ? { signal } : {}),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Accept: 'text/event-stream',
        Authorization: `Bearer ${key}`,
      },
    }, (res) => {
      const status = res.statusCode;
      const isStream = /event-stream/i.test(String(res.headers['content-type'] || ''));
      let raw = '';
      let buffer = '';
      let text = '';
      let finishReason = null;
      let usage = null;
      let model = null;
      let streamError = null;
      const applyChunk = (chunk) => {
        if (chunk.error) streamError = chunk.error;
        if (chunk.model) model = chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) return;
        if (choice.delta?.content) text += choice.delta.content;
        if (choice.message?.content) text += choice.message.content;
        if (choice.finish_reason) finishReason = choice.finish_reason;
      };
      res.setEncoding('utf8');
      res.on('data', (part) => {
        if (status < 200 || status >= 300 || !isStream) {
          if (raw.length < 1_000_000) raw += part;
          return;
        }
        buffer += part;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try { applyChunk(JSON.parse(data)); } catch (_) {
            finish(reject, cardError('流内数据帧损坏，不能确认正文完整', 'API_CARD_BAD_RESPONSE'));
            res.destroy(); return;
          }
        }
      });
      res.on('end', () => {
        if (status < 200 || status >= 300) {
          // 上游错误正文可能回显材料，只留状态码和错误类型。
          let type = '';
          try { const parsed = JSON.parse(raw); type = String(parsed?.error?.code || parsed?.error?.type || ''); } catch (_) {}
          const error = providerResponseError({ station, status, message: `HTTP ${status}${type ? ` ${type.slice(0, 60)}` : ''}` });
          error.code = 'API_CARD_HTTP';
          finish(reject, error);
          return;
        }
        if (!isStream) {
          try { applyChunk(JSON.parse(raw)); } catch (_) {
            finish(reject, cardError('响应不是流也不是 JSON', 'API_CARD_BAD_RESPONSE'));
            return;
          }
        }
        if (isStream && buffer.trim().startsWith('data:') && buffer.trim() !== 'data: [DONE]') {
          finish(reject, cardError('流尾数据帧未结束，不能确认正文完整', 'API_CARD_TRUNCATED')); return;
        }
        if (streamError) {
          const type = String(streamError.code || streamError.type || '未知').slice(0, 60);
          const error = providerResponseError({ station, status, message: `流内错误 ${type}`, attachStatus: false });
          error.code = 'API_CARD_STREAM_ERROR';
          finish(reject, error);
          return;
        }
        finish(resolve, { text, finishReason, usage, model });
      });
      res.on('error', (error) => finish(reject, error));
      res.on('aborted', () => finish(reject, cardError('响应中途断开', 'API_CARD_ABORTED')));
    });
    const totalTimer = setTimeout(() => {
      req.destroy(cardError(`超过 ${Math.round(timeoutMs / 60000)} 分钟没写完`, 'API_CARD_TIMEOUT'));
    }, timeoutMs);
    req.setTimeout(idleMs, () => {
      req.destroy(cardError(`${Math.round(idleMs / 1000)} 秒没有新内容`, 'API_CARD_IDLE'));
    });
    req.on('error', (error) => finish(reject, error));
    req.once('socket', socket => {
      const send = () => {
        if (settled || req.destroyed || signal?.aborted) return;
        try {
          beforeSend();
          req.end(body);
        } catch (error) {
          req.destroy();
          finish(reject, error);
        }
      };
      // Node 可以在 DNS、TCP 或 TLS 尚未完成时交出 socket。连接就绪前不把正文排入 ClientRequest。
      const readyEvent = socket.secureConnecting ? 'secureConnect' : socket.connecting ? 'connect' : null;
      if (!readyEvent) { send(); return; }
      socket.once(readyEvent, send);
      req.once('close', () => socket.removeListener(readyEvent, send));
    });
  });
}

function createApiCardCall({
  url,
  key,
  model = 'gpt-5.6-sol',
  station = 'api-card-writer',
  writerName = 'API',
  timeoutMs = 40 * 60 * 1000,
  idleMs = 5 * 60 * 1000,
  retryDelayMs = 30_000,
  maxAttempts = 2,
  log = console.log,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
} = {}) {
  if (!url || !key) throw new Error('createApiCardCall 缺少 url 或 key');
  const endpoint = `${String(url).replace(/\/$/, '')}/chat/completions`;
  return async function apiCardCall(messages, meta = {}, { effort = 'high' } = {}) {
    return runCardWriter([station, endpoint, model, meta, effort, messages], ticket =>
      generate(messages, meta, effort, ticket));
  };

  async function generate(messages, meta, effort, ticket) {
    const resumed = ticket?.state;
    // 兼容端点没有回执查询。一旦开始发送，断开本地连接后无法确认对方是否生成过。
    if (resumed?.phase === 'sent') {
      throw cardError(`${writerName} 写卡失败：停机前的 HTTP 请求无法续接`, 'API_CARD_RESUME_UNAVAILABLE');
    }
    const started = Date.now();
    log(`[${station}] 投递 kind=${meta.cardType || meta.repair || 'card'} effort=${effort}`);
    if (resumed?.phase === 'retry' && resumed.retryAt > Date.now()) {
      await runMemoryModelIO(signal => sleep(Math.max(0, resumed.retryAt - Date.now()), signal));
    }
    let result;
    for (let attempt = resumed?.attempt ?? 1; ; attempt += 1) {
      try {
        result = await runMemoryModelIO(signal => {
          ticket?.save({ phase: 'prepared', attempt }, true);
          return streamOnce({
            url: endpoint,
            station,
            key,
            timeoutMs,
            idleMs,
            signal,
            beforeSend: () => ticket?.save({ phase: 'sent', attempt }, true),
            payload: { model, messages, reasoning_effort: effort, stream: true, stream_options: { include_usage: true } },
          });
        });
        break;
      } catch (error) {
        const retryable = error.code === 'API_CARD_HTTP' ? RETRYABLE_STATUS.has(error.status) : ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(error.code);
        if (!retryable || attempt >= maxAttempts) {
          const wrapped = cardError(`${writerName} 写卡失败：${diagnosticError(error)}`, error.code || 'API_CARD_FAILED', error.status ?? null);
          throw wrapped;
        }
        log(`[${station}] 第 ${attempt} 次没成（${diagnosticError(error)}），${Math.round(retryDelayMs / 1000)} 秒后再试一次`);
        ticket?.save({ phase: 'retry', attempt: attempt + 1, retryAt: Date.now() + retryDelayMs }, true);
        await runMemoryModelIO(signal => sleep(retryDelayMs, signal));
      }
    }
    const { text, finishReason, usage, model: actualModel } = result;
    if (finishReason === 'content_filter') {
      throw cardError(`${writerName} 写卡失败：content_filter`, 'API_CARD_FILTERED');
    }
    // 流结束却没有 finish_reason＝半路断了，半张卡不能当成写完。
    if (!finishReason) {
      throw cardError(`${writerName} 写卡失败：流结束但没有 finish_reason（${text.length} 字）`, 'API_CARD_TRUNCATED');
    }
    // length 交给 _completeGeneratedCard 的续写；其余情况太短就不是卡。
    if (finishReason !== 'length' && text.trim().length < MIN_CARD_CHARS) {
      throw cardError(`${writerName} 写卡失败：只回了 ${text.trim().length} 字`, 'API_CARD_TOO_SHORT');
    }
    log(`[${station}] 完成 effort=${effort} ${Math.round((Date.now() - started) / 1000)}s tokens=${usage?.total_tokens ?? '?'} chars=${text.length}`);
    return {
      choices: [{ finish_reason: finishReason, message: { content: text } }],
      _providerMeta: { purpose: 'card', provider: station, station, model: actualModel || model, effort },
    };
  }
}

module.exports = { createApiCardCall, dayWriterChain };
