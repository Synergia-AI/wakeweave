// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 24 MiB base64、最多 11 个 part、最多 100 条语义消息及 JSON 转义。
const MAX_ENGINE_REQUEST_BYTES = 48 * 1024 ** 2;

function encodeFrame(frame) {
  return JSON.stringify(frame) + '\n';
}

function decodeFrame(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// 每条短连接持有一个读帧器。上限按 LF 前的字节计，超限后跳到下一帧。
function createBoundedFrameReader(maxBytes, onFrame, onOversize = () => false) {
  let partial = null;
  let size = 0;
  let skipping = false;
  return function readChunk(chunk) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const piece = chunk.subarray(start, end);
      const length = size + piece.length;
      if (!skipping && length > maxBytes) {
        partial = null;
        size = 0;
        skipping = true;
        if (onOversize()) return;
      }
      if (!skipping) {
        let bytes = piece;
        if (size || newline === -1) {
          if (!partial || partial.length < length) {
            const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(length, (partial?.length || 256) * 2)));
            if (size) partial.copy(grown, 0, 0, size);
            partial = grown;
          }
          piece.copy(partial, size);
          size = length;
          bytes = partial.subarray(0, size);
        }
        if (newline === -1) return;
        const frame = decodeFrame(bytes.toString('utf8'));
        partial = null;
        size = 0;
        if (frame !== null && onFrame(frame)) return;
      }
      if (newline === -1) return;
      skipping = false;
      start = end + 1;
    }
  };
}

module.exports = { encodeFrame, decodeFrame, createBoundedFrameReader, MAX_ENGINE_REQUEST_BYTES };
