// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { readRange } = require('../../core/durable/file-range');

// 打开时的一行可以远大于读缓冲。保留跨块记录，只有单条记录真的更长才扩大窗口。
class PublicationByteWindow {
  constructor(file, offset, length, fd, raw) {
    this.file = file;
    this.offset = offset;
    this.fd = fd;
    this.remaining = length;
    this.buffer = raw ?? Buffer.allocUnsafe(Math.min(64 * 1024, length));
    this.start = 0;
    this.end = raw?.length ?? 0;
  }
  peek(needed = 1) {
    if (this.end - this.start < needed && this.end - this.start < this.remaining) {
      const size = Math.min(this.remaining, Math.max(this.buffer.length, needed));
      const buffer = size > this.buffer.length ? Buffer.allocUnsafe(size) : this.buffer;
      const kept = this.buffer.copy(buffer, 0, this.start, this.end);
      readRange(this.fd, this.offset + kept, buffer.subarray(kept, size));
      this.buffer = buffer;
      this.start = 0;
      this.end = size;
    }
    return this.buffer.subarray(this.start, this.end);
  }
  skip(bytes) {
    this.start += bytes;
    this.offset += bytes;
    this.remaining -= bytes;
  }
}
module.exports = { PublicationByteWindow };
