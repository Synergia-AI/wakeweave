// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// Chunks may reuse the reader's buffer. Own only the unfinished fragments;
// concatenate once when a long line completes, never once per chunk.
function createJsonlLines(consume) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // 常见跨块行装得进一个读块。复用这一块，避免扫描整份逐字档时反复分配行缓冲。
  // 更长的行继续保留独立片段，行尾只拼一次。
  const scratch = Buffer.allocUnsafe(64 * 1024);
  let fragments = [], bytes = 0;
  return {
    push(chunk) {
      let start = 0;
      for (let newline; (newline = chunk.indexOf(10, start)) >= 0;) {
        const tail = chunk.subarray(start, newline);
        let line = tail;
        if (bytes && !fragments.length && bytes + tail.length <= scratch.length) {
          scratch.set(tail, bytes);
          line = scratch.subarray(0, bytes + tail.length);
        } else if (bytes) {
          if (!fragments.length) fragments.push(scratch.subarray(0, bytes));
          line = Buffer.concat([...fragments, tail], bytes + tail.length);
        }
        fragments = []; bytes = 0;
        const text = decoder.decode(line).trim();
        if (text) consume(JSON.parse(text));
        start = newline + 1;
      }
      if (start < chunk.length) {
        const tail = chunk.subarray(start);
        if (!fragments.length && bytes + tail.length <= scratch.length) scratch.set(tail, bytes);
        else {
          if (!fragments.length && bytes) fragments.push(scratch.subarray(0, bytes));
          fragments.push(Buffer.from(tail));
        }
        bytes += tail.length;
      }
    },
    finish() {
      if (bytes) throw new Error('jsonl_source_incomplete');
    },
  };
}
module.exports = { createJsonlLines };
