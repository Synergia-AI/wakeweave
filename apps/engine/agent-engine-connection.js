// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { createBoundedFrameReader, MAX_ENGINE_REQUEST_BYTES } = require('../../core/contracts/engine-jsonl.cjs');

const MiB = 1024 ** 2;
const ENGINE_RPC_LIMITS = Object.freeze({ maxRequestBytes: MAX_ENGINE_REQUEST_BYTES, maxPendingBytes: 32 * MiB, maxClients: 16 });

function createEngineConnection(socket, { maxRequestBytes, maxPendingBytes, writeStallMs = 30_000, onFrame, onClose, log }) {
  let replay = null;
  let deferredHead = null;
  let deferredTail = null;
  let deferredBytes = 0;
  let segmentedWrite = null;
  let largeResponseQueued = false;
  let closed = false;
  let finish = null;
  let writeBarrier = false;
  let stallTimer;

  function closeReplay(lines) {
    try { lines?.return?.(); }
    catch (error) { log(`[engine-rpc] 关闭事件重放失败：${diagnosticError(error)}`); }
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    clearTimeout(stallTimer);
    closeReplay(replay);
    replay = null;
    segmentedWrite = null;
    deferredHead = deferredTail = null;
    onClose();
    if (finish) finish();
  }

  function disconnect(reason) {
    if (closed) return;
    if (reason) log(`[engine-rpc] 客户端已断开：${reason}`);
    socket.destroy();
    cleanup();
  }

  function fits(bytes) {
    if (closed || socket.destroyed || !socket.writable) return false;
    const ordinarySocketBytes = segmentedWrite === 'replay' ? 0 : socket.writableLength;
    if (ordinarySocketBytes + deferredBytes + bytes <= maxPendingBytes) return true;
    disconnect(`待写超过 ${maxPendingBytes} 字节；可重连后请求重放`);
    return false;
  }

  function writeLine(line, bytes = Buffer.byteLength(line)) {
    if (!fits(bytes)) return false;
    return writeSocket(line);
  }

  function writeSocket(line) {
    try { return socket.write(line); }
    catch (_) { /* synchronous write failure stays observational */
      disconnect('写入失败');
      return false;
    }
  }

  function watchWriteProgress() {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => disconnect('待写长时间未推进；可重连后请求重放'), writeStallMs);
    stallTimer.unref();
  }

  function socketWritePending() {
    if (!socket.writableLength) return false;
    if (writeBarrier) return true;
    writeBarrier = true;
    watchWriteProgress();
    // 低于高水位也可能写不完。用回调等待归还 socket 额度，此时不提前取下一帧。
    try {
      socket.write('', error => {
        writeBarrier = false;
        clearTimeout(stallTimer);
        if (error) disconnect('写入失败');
        else flushReplay();
      });
    } catch (_) { disconnect('写入失败'); }
    return true;
  }

  function publishLine(line, bytes) {
    if (!replay && !deferredHead && !segmentedWrite) return writeLine(line, bytes);
    if (!fits(bytes)) return false;
    enqueue({ line, bytes, next: null });
    return true;
  }

  function enqueue(entry) {
    if (deferredTail) deferredTail.next = entry;
    else deferredHead = entry;
    deferredTail = entry;
    deferredBytes += entry.bytes;
  }

  function writeResponse(line) {
    const bytes = Buffer.byteLength(line);
    if (bytes <= maxPendingBytes) return publishLine(line, bytes);
    if (closed || socket.destroyed || !socket.writable) return false;
    if (largeResponseQueued) {
      disconnect(`待写超过 ${maxPendingBytes} 字节；可重连后请求重放`);
      return false;
    }
    largeResponseQueued = true;
    enqueue({ line, bytes: 0, large: true, next: null });
    if (!replay && !segmentedWrite) flushReplay();
    return true;
  }

  // 一个响应仍是原来的 JSONL 帧。逐段推进同一帧，socket 待写不会因单条大回执超限。
  function startSegmentedWrite(line, kind) {
    const buffer = Buffer.from(line);
    segmentedWrite = kind;
    let offset = 0;
    function nextPart(error) {
      if (closed) return;
      clearTimeout(stallTimer);
      if (error) { disconnect('写入失败'); return; }
      if (offset === buffer.length) {
        segmentedWrite = null;
        if (kind === 'response') largeResponseQueued = false;
        flushReplay();
        return;
      }
      const partLimit = Math.max(1, Math.min(64 * 1024, Math.floor(maxPendingBytes / 2)));
      const bytes = Math.max(0, Math.min(partLimit, maxPendingBytes - socket.writableLength));
      const part = buffer.subarray(offset, offset + bytes);
      offset += part.length;
      // 剩余额度为零时，零字节写回调等待先前的写入回收额度。
      watchWriteProgress();
      try { socket.write(part, nextPart); }
      catch (_) { disconnect('写入失败'); }
    }
    nextPart();
  }

  function flushReplay() {
    if (closed || segmentedWrite || writeBarrier) return;
    try {
      if (replay) {
        if (socketWritePending()) return;
        const next = replay.next();
        if (!next.done) {
          // 补发从账上按需取出。已经接纳的普通待写占自己的队列额度。
          startSegmentedWrite(next.value, 'replay');
          return;
        }
        replay = null;
      }
    } catch (error) {
      disconnect(`无法读出事件重放：${error.code || error.name}`);
      return;
    }
    while (deferredHead) {
      if (socketWritePending()) return;
      const { line, bytes, large, next } = deferredHead;
      deferredHead = next;
      if (!deferredHead) deferredTail = null;
      deferredBytes -= bytes;
      if (large) { startSegmentedWrite(line, 'response'); return; }
      writeSocket(line);
      if (closed) return;
    }
    if (socketWritePending()) return;
    if (finish && !socket.writableEnded) socket.end(finish);
  }

  function replayFrom(lines) {
    if (closed || replay || (deferredHead && !segmentedWrite)) {
      closeReplay(lines);
      disconnect('上次事件重放仍在进行；可重连后请求重放');
      return;
    }
    replay = lines;
    flushReplay();
  }

  function end() {
    if (closed || socket.destroyed) return Promise.resolve();
    return new Promise(resolve => {
      finish = resolve;
      if (!replay && !deferredHead && !segmentedWrite) socket.end(resolve);
    });
  }

  const read = createBoundedFrameReader(maxRequestBytes, frame => {
    onFrame(frame);
    return closed;
  }, () => {
    disconnect(`请求帧超过 ${maxRequestBytes} 字节`);
    return true;
  });
  socket.on('data', chunk => { if (!closed) read(chunk); });
  socket.on('close', cleanup);
  socket.on('error', () => disconnect());

  return { writeLine, writeResponse, publishLine, replayFrom, disconnect, end };
}

module.exports = { ENGINE_RPC_LIMITS, createEngineConnection };
