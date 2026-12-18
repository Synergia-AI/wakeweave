// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { Duplex } = require('node:stream');
const { createBoundedFrameReader } = require('../../../../core/contracts/engine-jsonl.cjs');

function memorySocket(writableHighWaterMark = 16 * 1024) {
  const writes = [];
  const read = createBoundedFrameReader(16 * 1024, frame => { writes.push(frame); });
  let held = false;
  let resumeWrite;
  const socket = new Duplex({
    read() {},
    writableHighWaterMark,
    write(chunk, _encoding, done) {
      const complete = () => { read(chunk); done(); };
      if (held) resumeWrite = complete;
      else complete();
    },
  });
  return { socket, writes, hold() { held = true; }, unhold() { held = false; resumeWrite?.(); resumeWrite = null; } };
}

module.exports = { memorySocket };
