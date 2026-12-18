// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { normalizeRequestContext } = require('../../core/turn/request-context.js');
const { validateParts } = require('../../core/contracts/request-parts-contract.js');
const { serializeEngineError } = require('../../core/contracts/engine-error-contract.js');

// 窗口每轮的「换站经过」：尝试和决定原样带上，被拦下的模板原文不进事件流
// （原文在引擎那份 0600 的 .provider-timeline.jsonl 里，Safety 重抽那格去那里读）。
function providerTimelineForEvent(timeline) {
  if (!timeline || typeof timeline !== 'object' || !Array.isArray(timeline.attempts)) return {};
  return {
    providerTimeline: {
      totalElapsedMs: timeline.totalElapsedMs ?? null,
      attemptCount: timeline.attemptCount ?? timeline.attempts.length,
      droppedAttemptCount: timeline.droppedAttemptCount || 0,
      attempts: timeline.attempts,
      notes: Array.isArray(timeline.notes)
        ? timeline.notes.map(({ text, ...rest }) => rest)
        : [],
    },
  };
}

function normalizeOutputRoutes(value) {
  if (!Array.isArray(value)) return [];
  const field = (raw, maxLength) => raw
    ? String(raw).replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, maxLength) || null
    : null;
  return value.slice(0, 12).map((route) => ({
    station: field(route?.station, 160),
    stationLabel: field(route?.stationLabel, 160),
    model: field(route?.model, 240),
  })).filter((route) => route.station || route.stationLabel || route.model);
}

function formatLegacyRouteEvent(routes) {
  if (!routes.length) return '本轮输出路由：站点未记录｜模型未记录';
  const path = routes.map((route) => (
    `${route.stationLabel || route.station || '站点未记录'}｜${route.model || '模型未记录'}`
  )).join(' → ');
  return `本轮输出路由：${path}`;
}

function validateRequestParts(value) {
  return validateParts(value, 'payload.parts');
}

function createAskHandler({ getEngine, respond, publish }) {
  let nextTurnId = 1;

  function handleAsk(socket, msg) {
    const { requestId, source, payload = {} } = msg;
    const priority = Number.isFinite(msg.priority) ? msg.priority : 10;
    const turnId = nextTurnId++;
    // stream 由发起方显式声明要不要流式（群聊批量回复不想要，私聊/终端想要）——
    // daemon 看不出同一个 source:'telegram' 请求背后到底是私聊还是群聊，这个决定
    // 权必须留给发起请求的那一方，不能自己瞎猜
    const wantsStream = Boolean(msg.stream);

    let parts;
    let requestContext;
    try {
      parts = validateRequestParts(payload.parts || (payload.text === undefined ? null : [{ type: 'text', text: payload.text }]));
      requestContext = normalizeRequestContext(
        msg.context || { source, trustZone: source === 'terminal' ? 'terminal' : '' },
        { allowLegacy: source !== 'telegram' },
      );
    } catch (error) {
      respond(socket, requestId, false, { ...serializeEngineError(error), error: `请求校验失败：${diagnosticError(error)}` });
      return;
    }
    const eventText = parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    const imageCount = parts.filter((part) => part.type === 'image').length;
    // received 事件带上来源身份（群 id/群名/发送者），窗口页和终端才分得清
    // "这是谁在哪说的"；此前只有 trustZone，私聊与群都只能靠正文猜
    publish({
      turnId, requestId, phase: 'received', source, text: eventText, imageCount,
      trustZone: requestContext.trustZone,
      chatId: requestContext.chatId, senderId: requestContext.senderId,
      chatTitle: requestContext.chatTitle || '', senderName: requestContext.senderName || '',
      isGroup: requestContext.isGroup,
      // 工具账本按 causalIds 记，窗口页凭它把这一轮的工具调用对上号。
      causalIds: requestContext.causalIds || [],
    });

    if (getEngine().isTripped()) {
      const errorText = '断路器已跳闸，暂不回应';
      publish({ turnId, requestId, phase: 'error', source, error: errorText });
      respond(socket, requestId, false, { error: errorText, circuitOpen: true });
      return;
    }

    publish({ turnId, requestId, phase: 'started', source });
    // 终端要显示这一轮花了多长时间——只在事件层计时，
    // 不进 history / 折叠。
    const askStartedAt = Date.now();
    const capturedChunks = [];
    const onChunk = wantsStream
      ? (chunk) => {
        capturedChunks.push({ kind: chunk.kind, text: chunk.text });
        publish({ turnId, requestId, phase: 'chunk', source, kind: chunk.kind, text: chunk.text });
      }
      : undefined;
    let resultMeta = null;
    const onResultMeta = (meta) => { resultMeta = meta; };
    return getEngine().ask(parts, priority, onChunk, requestContext, onResultMeta).then((assistant) => {
      const outputRoutes = normalizeOutputRoutes(resultMeta?.outputRoutes);
      // 兼容已经打开、尚未重载脚本的旧终端：旧版不认识 final.outputRoutes，
      // 但会显示 exec。新版终端会抑制这条兼容事件，只在 final 里显示一次。
      publish({
        turnId, requestId, phase: 'exec', source,
        kind: 'output-route', text: formatLegacyRouteEvent(outputRoutes),
      });
      publish({
        turnId, requestId, phase: 'final', source, assistant,
        elapsedMs: Date.now() - askStartedAt,
        outputRoutes,
        routeReplayed: Boolean(resultMeta?.replayed),
        // Hub 召回痕迹编号与放进上下文的 refs；窗口页点开「带进了几条记忆」时凭它去 Hub 取。
        recall: resultMeta?.recall && Number.isInteger(resultMeta.recall.traceId)
          ? { traceId: resultMeta.recall.traceId, refs: Array.isArray(resultMeta.recall.refs) ? resultMeta.recall.refs : [] }
          : null,
        ...providerTimelineForEvent(resultMeta?.providerTimeline),
      });
      respond(socket, requestId, true, { assistant, resultMeta, chunks: capturedChunks });
    }).catch((error) => {
      publish({ turnId, requestId, phase: 'error', source, error: diagnosticError(error), elapsedMs: Date.now() - askStartedAt,
        ...providerTimelineForEvent(error?.providerTimeline) });
      // error.circuitOpen 由 engine-core.js 底层的断路器抛出（跟上面的预检查是两道独立防线：
      // 预检查省一次排队/调用，这里兜底预检查之后状态才变化的情况），原样透传，不能丢
      respond(socket, requestId, false, serializeEngineError(error));
    });
  }

  return handleAsk;
}

module.exports = { createAskHandler };
