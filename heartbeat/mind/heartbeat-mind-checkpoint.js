// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 检查点保存某一拍的完整状态，作为历史还原的已知起点。
// 只是派生缓存。每份绑着账本原件里那一拍的 seq 和 hash，用之前还要核整份脑子的哈希等于那一拍记录的
// afterHash（heartbeat-mind-delta.js 里核），对不上就当没有；文件名和里面绑的那一拍也必须是同一拍。
// 整个目录删掉也只是退回从头套，不丢任何东西；账本原件一个字不动。存档脚本只认 events.*.jsonl，不会把这里收进周存档。
// 检查点只核对该拍状态与该拍的 afterHash 一致。之前的差量链需另行核验。
//   <账本目录>/mind-checkpoints/000028200.json.gz   每 200 拍一份（按脑子类记录的序号，位置固定）
//   <账本目录>/mind-checkpoints/tail.json.gz        引擎正常停的时候存的最新一拍
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), zlib = require('node:zlib');

const CHECKPOINT_DIR = 'mind-checkpoints';
const CHECKPOINT_EVERY = 200;
const TAIL_NAME = 'tail.json.gz';
const KIND = 'heartbeat_mind_checkpoint';
const SPARSE = /^(\d{9})\.json\.gz$/;
const sparseName = seq => `${String(seq).padStart(9, '0')}.json.gz`;

function listCheckpoints(directory) {
  try {
    return fs.readdirSync(directory).map(name => SPARSE.exec(name)).filter(Boolean)
      .map(match => Number(match[1])).filter(seq => Number.isSafeInteger(seq) && seq > 0).sort((a, b) => a - b);
  } catch (_) { return []; }
}
// 只认结构，不认内容：内容由调用方拿原件核。读不到、解不开、结构不对一律当没有。
function readCheckpoint(directory, name) {
  let fd;
  try {
    fd = fs.openSync(path.join(directory, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    const body = JSON.parse(zlib.gunzipSync(fs.readFileSync(fd)).toString('utf8'));
    if (!body || typeof body !== 'object' || body.schemaVersion !== 1 || body.kind !== KIND || !body.boundary
        || !Number.isSafeInteger(body.boundary.seq) || body.boundary.seq < 1
        || typeof body.boundary.hash !== 'string' || !/^[a-f0-9]{64}$/.test(body.boundary.hash)
        || typeof body.mindHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.mindHash)
        || !body.mind || typeof body.mind !== 'object' || Array.isArray(body.mind)) return null;
    return body;
  } catch (_) { return null; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} } }
}
// 照 heartbeat-snapshot.js：独占临时文件、写满、fsync、改名、再 fsync 目录。写失败只是没缓存，不影响原件。
function writeCheckpoint(directory, name, { seq, hash, mindHash, mind }) {
  let fd, temporary;
  try {
    if (!Number.isSafeInteger(seq) || seq < 1 || typeof hash !== 'string' || typeof mindHash !== 'string' || !mind) return false;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const bytes = zlib.gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, kind: KIND, boundary: { seq, hash }, mindHash, mind }) + '\n'));
    temporary = path.join(directory, '.checkpoint-' + crypto.randomUUID() + '.tmp');
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (n <= 0) throw new Error('checkpoint short write');
      offset += n;
    }
    fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, path.join(directory, name)); temporary = undefined;
    fd = fs.openSync(directory, 'r'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    return true;
  } catch (_) { return false; }
  finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    // 只清这一次自己建的、还没改名的临时文件。
    if (temporary) { try { fs.unlinkSync(temporary); } catch (_) {} }
  }
}

module.exports = { CHECKPOINT_DIR, CHECKPOINT_EVERY, TAIL_NAME, sparseName, listCheckpoints, readCheckpoint, writeCheckpoint };
