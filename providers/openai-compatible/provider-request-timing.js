// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 流式响应必须用「空闲超时」而不是总时长超时：AbortSignal.timeout 从 fetch 发起
// 那一刻开始倒计时，并且在 body 读取阶段继续走。于是一条生成总时长超过 timeoutMs
// 的长私聊会在读到一半时被掐断，重试同样撞上限，长回复系统性无法交付（角色是
// reasoning-mandatory 模型 + max_tokens 8000，顶到两分钟以上很常见）。
// 只在解析到有效 SSE data 时重置：注释/空白保活不代表生成进度；
// 正文、思考、工具及收尾仍可续时，写得久不算超时。
// abort reason 的 message 带 timeout 字样，以便 isRetryableProviderError 照常识别。
function createIdleTimeout(ms) {
  const controller = new AbortController();
  let timer = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const reason = new Error(`connection idle timeout：${ms}ms 内没有收到新数据`);
      reason.name = 'TimeoutError';
      controller.abort(reason);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  };
  arm();
  return {
    signal: controller.signal,
    touch: arm,
    clear() { if (timer) clearTimeout(timer); timer = null; },
  };
}

function hedgeAbortedError(reason = '另一节已经先回了') {
  const error = new Error(`私聊并行请求被掐掉：${reason}`);
  error.name = 'AbortError';
  error.code = 'HEDGE_ABORTED';
  return error;
}

function heartbeatAbort(routing) {
  if (!routing.heartbeatReadSignal?.aborted) return;
  const reason = routing.heartbeatReadSignal.reason?.stopReason || 'owner_returned';
  const error = new Error(`heartbeat stopped: ${reason}`);
  error.code = 'HEARTBEAT_YIELD'; error.stopReason = reason;
  throw error;
}
function providerSignal(timeoutSignal, routing) {
  const signals = [timeoutSignal, routing.heartbeatReadSignal, routing.abortSignal].filter(Boolean);
  return signals.length > 1 ? AbortSignal.any(signals) : timeoutSignal;
}
async function providerRetrySleep(ms, routing) {
  if (!routing.heartbeatReadSignal) return sleep(ms);
  heartbeatAbort(routing);
  const signal = routing.heartbeatReadSignal;
  await new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
  heartbeatAbort(routing);
}

module.exports = { createIdleTimeout, hedgeAbortedError, heartbeatAbort, providerSignal, providerRetrySleep, sleep };
