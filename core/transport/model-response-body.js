// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function checkBytes(bytes, limit, kind) {
  if (bytes <= limit) return;
  throw Object.assign(new Error(`上游响应解码后的${kind}超过 ${limit} 字节`), { code: 'MODEL_RESPONSE_TOO_LARGE' });
}

async function* limitedChunks(body, limit) {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    checkBytes(bytes, limit, '正文');
    yield chunk;
  }
}

async function readModelText(response, limit, observe) {
  if (!response.body) {
    const text = await response.text();
    checkBytes(Buffer.byteLength(text), limit, '正文');
    if (observe) observe(Buffer.from(text));
    return text;
  }
  const decoder = new TextDecoder();
  const parts = [];
  for await (const chunk of limitedChunks(response.body, limit)) {
    observe?.(chunk);
    parts.push(decoder.decode(chunk, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

async function readModelJson(response, limit) {
  if (response.body || typeof response.text === 'function') return JSON.parse(await readModelText(response, limit));
  const value = await response.json();
  checkBytes(Buffer.byteLength(JSON.stringify(value) ?? ''), limit, '正文');
  return value;
}

function createSseLineMeter(frameLimit, feedLine) {
  const decoder = feedLine && new TextDecoder();
  let line = '';
  let frameBytes = 0;
  let lineBytes = 0;
  let lineStart;
  function push(chunk) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let offset = 0; offset < bytes.length;) {
      const newline = bytes.indexOf(10, offset);
      const end = newline === -1 ? bytes.length : newline;
      if (lineBytes === 0 && end > offset) lineStart = bytes[offset];
      lineBytes += end - offset;
      if (newline === -1) {
        if (lineBytes !== 1 || lineStart !== 13) checkBytes(frameBytes + lineBytes, frameLimit, '单帧');
        if (feedLine) line += decoder.decode(bytes.subarray(offset, end), { stream: true });
        break;
      }
      if (lineBytes === 0 || (lineBytes === 1 && lineStart === 13)) frameBytes = 0;
      else {
        frameBytes += lineBytes + 1;
        checkBytes(frameBytes, frameLimit, '单帧');
      }
      if (feedLine) {
        line += decoder.decode(bytes.subarray(offset, end + 1), { stream: true });
        feedLine(line.slice(0, -1));
        line = '';
      }
      lineBytes = 0;
      offset = end + 1;
    }
  }
  return { push, finish() {
    if (!feedLine) return;
    line += decoder.decode();
    if (line) feedLine(line);
  } };
}

async function readModelTextWithSseMeter(response, totalLimit, frameLimit) {
  const meter = createSseLineMeter(frameLimit);
  let frameError;
  const text = await readModelText(response, totalLimit, chunk => {
    if (frameError) return;
    try { meter.push(chunk); } catch (error) { frameError = error; }
  });
  // 先按原规则试 JSON。只有回落到 SSE 时，单帧错误才属于本次响应。
  return { text, checkSseFrames() { if (frameError) throw frameError; } };
}

async function readModelEventStream(response, totalLimit, frameLimit, feedLine) {
  const meter = createSseLineMeter(frameLimit, feedLine);
  let bytes = 0;
  for await (const chunk of response.body) {
    const remaining = totalLimit - bytes;
    meter.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining));
    bytes += chunk.byteLength;
    checkBytes(bytes, totalLimit, '正文');
  }
  meter.finish();
}

module.exports = { readModelText, readModelJson, readModelEventStream, readModelTextWithSseMeter };
