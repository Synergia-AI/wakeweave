// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { createSseAccumulator } = require('./sse-accumulator.js');
const { heartbeatReadStop } = require('../../core/turn/heartbeat-usage-context');
const { markProviderFetchOutcome } = require('../../core/turn/heartbeat-usage-context');
const { providerResponseError } = require('./provider-http-diagnostics.js');
const { runMemoryModelIO } = require('../../core/transport/memory-model-stop.js');
const { currentModelOutbound } = require('../../core/transport/model-outbound.js');

const errorBodies = new WeakMap();

function readProviderErrorBody(response) {
  if (!errorBodies.has(response)) {
    errorBodies.set(response, runMemoryModelIO(async () => {
      const { text: raw, checkSseFrames } = await currentModelOutbound().readChatBody(response);
      let data = null;
      let parsed = false;
      try { data = JSON.parse(raw); parsed = true; } catch (_) {}
      return { raw, data, parsed, checkSseFrames };
    }));
  }
  return errorBodies.get(response);
}

function parseSseProviderPayload(raw) {
  const payloads = String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== '[DONE]')
    .map((line) => {
      try { return JSON.parse(line); } catch (_) { return null; }
    })
    .filter(Boolean);
  if (!payloads.length) return null;
  const direct = [...payloads].reverse().find((payload) => (
    payload?.error || payload?.choices?.some((choice) => choice?.message)
  ));
  if (direct) return direct;
  // 原来只拼 delta.content，tool_calls 增量全丢（「我去写日记」被当成最终答复），
  // 没收尾的半截流还被补成 stop。改用流式那条路的同一个累积器；没有 finish_reason 也没有 [DONE] 的按截断交给
  // 既有路径：有正文记 length 走事务内续写，没正文给空回走空回兜底；半截的工具调用参数不完整，不交出去执行。
  const accumulator = createSseAccumulator();
  for (const line of String(raw || '').split(/\r?\n/)) accumulator.feedLine(line);
  const { content, toolCalls, finishReason, usage, sawDone } = accumulator.getResult();
  const model = payloads.reduce((found, payload) => payload?.model || found, null);
  if (!content && !toolCalls && !finishReason) return payloads.at(-1);
  const truncated = !finishReason && !sawDone;
  const message = toolCalls && !truncated ? { content: content || null, tool_calls: toolCalls } : { content };
  return {
    model,
    choices: [{ finish_reason: truncated ? (content ? 'length' : null) : finishReason || 'stop', message }],
    usage: usage || {},
  };
}

async function readProviderJson(response, station) {
  const before = heartbeatReadStop(); if (before) throw before;
  try {
    const data = await runMemoryModelIO(() => readProviderJsonBody(response, station));
    markProviderFetchOutcome(response, { outcome: data?.error ? 'provider_error' : 'body_received', usage: data?.usage, usagePresent: Boolean(data?.usage) });
    const after = heartbeatReadStop(); if (after) throw after;
    return data;
  } catch (error) {
    // fetch resolves at headers; owner cancellation may arrive during text/json.
    throw heartbeatReadStop() || error;
  }
}

function nonJsonError(station, status, contentType, bytes) {
  const error = providerResponseError({ station, status,
    message: `provider 返回非 JSON：status=${status || 'unknown'} content-type=${contentType || 'unknown'} bytes=${bytes}` });
  error.code = 'PROVIDER_NON_JSON_RESPONSE';
  return error;
}

async function readProviderJsonBody(response, station) {
  const status = Number(response?.status || 0);
  const contentType = String(response?.headers?.get?.('content-type') || 'unknown')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (response?.body || typeof response?.text === 'function') {
    const rejected = response.ok === false ? await readProviderErrorBody(response) : null;
    const { text: raw, checkSseFrames } = rejected
      ? { text: rejected.raw, checkSseFrames: rejected.checkSseFrames }
      : await currentModelOutbound().readChatBody(response);
    const normalized = String(raw || '').replace(/^\uFEFF/, '').trim();
    if (normalized) {
      if (rejected?.parsed) return rejected.data;
      if (!rejected || normalized !== raw.replace(/^[\t\n\r ]+|[\t\n\r ]+$/gu, '')) {
        try { return JSON.parse(normalized); } catch (_) {}
      }
      if (/(?:^|\n)[^\S\n]*data:/u.test(normalized)) {
        checkSseFrames();
        const sse = parseSseProviderPayload(normalized);
        if (sse) return sse;
      }
    }
    throw nonJsonError(station, status, contentType, Buffer.byteLength(String(raw || ''), 'utf8'));
  }
  try {
    return await currentModelOutbound().readJson(response);
  } catch (error) {
    if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') throw error;
    throw nonJsonError(station, status, contentType, 'unknown');
  }
}

module.exports = { parseSseProviderPayload, readProviderJson, readProviderErrorBody };
