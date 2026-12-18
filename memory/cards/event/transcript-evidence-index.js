// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { hash, createHash } = require('node:crypto');
const { fileLines } = require('../../../core/durable/file-lines');
const { heartbeatProjection } = require('../../../core/history/round-context-projection');

const anchorBytes = 32 * 1024;
const fingerprintBytes = 512;

function causalKey(record) {
  const ids = Array.isArray(record.causalIds) ? record.causalIds.map(String).filter(Boolean) : [];
  return ids.length ? [...new Set(ids)].sort().join('\u0000') : '';
}

function rawPair(record) {
  return { user: String(record.user || ''), assistant: String(record.assistant || '') };
}

function pairFingerprint({ user, assistant }) {
  return createHash('sha256').update(String(user.length)).update(':').update(user).update(assistant).digest('hex');
}

function bytesAt(fd, offset, size) {
  const bytes = Buffer.allocUnsafe(size);
  let done = 0;
  while (done < size) {
    const read = fs.readSync(fd, bytes, done, size - done, offset + done);
    if (!read) return null;
    done += read;
  }
  return bytes;
}

function prefixFingerprint(fd, offset) {
  const size = Math.min(offset, fingerprintBytes);
  const first = bytesAt(fd, 0, size);
  const last = offset === size ? first : bytesAt(fd, offset - size, size);
  return first && last ? hash('sha256', Buffer.concat([first, last])) : null;
}

// readline 同时认 CR、LF 和 CRLF。末尾没有完整分隔符时仍参与查询，下次从这行重读。
function* transcriptLines(fd, end, start, lineNo, scratch = null) {
  for (const line of fileLines(fd, end, start, scratch)) {
    let pos = 0;
    while (pos < line.raw.length || pos === 0) {
      const cr = line.raw.indexOf(13, pos);
      const length = cr === -1 ? line.raw.length - pos : cr - pos;
      const raw = line.raw.subarray(pos, pos + length);
      const atEnd = cr === -1 || cr === line.raw.length - 1;
      const terminated = !atEnd || line.terminated;
      const offset = line.offset + pos;
      const next = offset + length + (cr === -1 ? 0 : 1) + (atEnd && line.terminated ? 1 : 0);
      yield { raw, offset, next, lineNo: ++lineNo, terminated };
      if (atEnd) break;
      pos = cr + 1;
    }
  }
}

function parseRow(raw) {
  try { return JSON.parse(raw.toString('utf8').trim()); }
  catch (_) { return undefined; /* 坏行跳过，不猜 */ }
}

function recordAt(fd, { offset, size }) {
  const raw = bytesAt(fd, offset, size);
  if (!raw) throw new Error('逐字档在按位置取证期间截短');
  return parseRow(raw);
}

function addPosition(index, key, position) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(position);
}

function indexRow(state, row, record) {
  if (record.type === 'turn') {
    const at = String(record.at || '');
    if (!at) return;
    let block = state.blocks.at(-1);
    if (!block || row.next - block.start > anchorBytes) {
      block = { start: row.offset, lineNo: row.lineNo, end: row.next, min: at, max: at };
      state.blocks.push(block);
    } else {
      block.end = row.next;
      if (at < block.min) block.min = at;
      if (at > block.max) block.max = at;
    }
    return;
  }
  if (record.type !== 'turn_correction' && record.type !== 'turn_rewind') return;
  const key = causalKey(record);
  const position = { offset: row.offset, size: row.raw.length };
  if (key) addPosition(state.byKey, key, position);
  // 带 causalIds 的撤回也可能在当次筛选后找不到该键，届时照旧按原文匹配。
  if (record.type === 'turn_rewind') addPosition(state.rewindsByPair, pairFingerprint(rawPair(record)), position);
}

function updateIndex(fd, stat, previous) {
  const sameFile = previous && stat.dev === previous.dev && stat.ino === previous.ino;
  if (sameFile && stat.size === previous.size
      && stat.mtimeMs === previous.mtimeMs && stat.ctimeMs === previous.ctimeMs) return previous;

  const extendsPrefix = sameFile && stat.size > previous.size
    && previous.signature !== null && prefixFingerprint(fd, previous.offset) === previous.signature;
  const state = extendsPrefix ? previous : {
    blocks: [], byKey: new Map(), rewindsByPair: new Map(), offset: 0, lineNo: 0,
  };
  state.tail = null;
  let end = state.offset;
  const scratch = Buffer.allocUnsafe(64 * 1024);
  for (const row of transcriptLines(fd, stat.size, state.offset, state.lineNo, scratch)) {
    end = row.next;
    const record = parseRow(row.raw);
    // 原扫描在读取 causalIds 时拒绝 JSON null，保留既有异常。
    if (record === null) causalKey(record);
    if (!row.terminated) {
      if (record?.type === 'turn' || record?.type === 'turn_correction' || record?.type === 'turn_rewind') {
        state.tail = { offset: row.offset, size: row.raw.length, lineNo: row.lineNo,
          type: record.type, at: String(record.at || '') };
      }
      continue;
    }
    if (record !== undefined) indexRow(state, row, record);
    state.offset = row.next;
    state.lineNo = row.lineNo;
  }
  if (end !== stat.size) throw new Error('逐字档在索引读取期间截短');
  const signature = prefixFingerprint(fd, state.offset);
  if (signature === null) throw new Error('逐字档在校验前缀期间截短');
  return Object.assign(state, {
    dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, signature,
  });
}

function lookupRows(fd, state, ranges, wanted) {
  const rows = [];
  const revisions = new Set();
  function select(record, offset, lineNo) {
    if (record?.type !== 'turn') return;
    const at = String(record.at || '');
    if (!at || !ranges.some(({ from, to }) => at >= from && at <= to)) return;
    if (wanted && record.chatId != null && !wanted.has(String(record.chatId))) return;

    const key = causalKey(record) || `line:${lineNo}`;
    rows.push({ offset, record, key });
    for (const position of state.byKey.get(key) || []) revisions.add(position);
    if (state.rewindsByPair.size) {
      for (const position of state.rewindsByPair.get(pairFingerprint(rawPair(record))) || []) revisions.add(position);
    }
  }

  for (const block of state.blocks) {
    if (!ranges.some(({ from, to }) => from <= block.max && to >= block.min)) continue;
    for (const row of transcriptLines(fd, block.end, block.start, block.lineNo - 1)) {
      select(parseRow(row.raw), row.offset, row.lineNo);
    }
  }
  const tail = state.tail;
  if (tail?.type === 'turn') {
    if (tail.at && ranges.some(({ from, to }) => tail.at >= from && tail.at <= to)) {
      select(recordAt(fd, tail), tail.offset, tail.lineNo);
    }
  } else if (tail && rows.length) {
    const record = recordAt(fd, tail);
    if (record !== undefined) rows.push({ offset: tail.offset, record });
  }
  for (const position of revisions) {
    const record = recordAt(fd, position);
    if (record !== undefined) rows.push({ offset: position.offset, record });
  }
  return rows.sort((left, right) => left.offset - right.offset);
}

function replay(rows) {
  // 按 transcript 顺序重放「有效轮次」。以前只认 type==='turn'：
  // 被 turn_rewind 撤回（含主人编辑私聊触发的撤回）的话仍会被当成原话通过校验，
  // turn_correction 纠正后的正确回应反而校验失败。现在纠正覆盖回应正文，撤回移出证据。
  const kept = new Map();
  const rawByKey = new Map();
  for (const { record, key: turnKey } of rows) {
    if (record.type === 'turn_correction') {
      const key = causalKey(record);
      const target = key ? kept.get(key) : null;
      if (target && target.initiator !== 'engine') target.assistant = String(record.assistant || '');
      continue;
    }
    if (record.type === 'turn_rewind') {
      const key = causalKey(record);
      if (key && kept.has(key)) { kept.delete(key); rawByKey.delete(key); continue; }
      // 早期重生成轮没有 causalIds：按同一对原文找最近一条保留的轮次撤掉
      const { user, assistant } = rawPair(record);
      const matches = [...rawByKey.entries()].filter(([, raw]) => raw.user === user && raw.assistant === assistant);
      if (matches.length) {
        const [matchKey] = matches[matches.length - 1];
        kept.delete(matchKey);
        rawByKey.delete(matchKey);
      }
      continue;
    }
    const heartbeat = heartbeatProjection(record);
    const raw = rawPair(record);
    rawByKey.set(turnKey, raw);
    kept.set(turnKey, {
      at: String(record.at || ''),
      chatId: record.chatId == null ? null : String(record.chatId),
      senderId: record.senderId == null ? null : String(record.senderId),
      sourceMessageId: record.sourceMessageId == null ? null : String(record.sourceMessageId),
      user: heartbeat ? '' : raw.user,
      assistant: heartbeat ? heartbeat.text : raw.assistant,
      ...(heartbeat ? { initiator: 'engine', runId: heartbeat.runId } : {}),
    });
  }
  return [...kept.values()].sort((left, right) => left.at.localeCompare(right.at));
}

// 每个实例只保留最近使用的文件索引。正文通过同一个 fd 按需读取，索引不落盘。
function createTranscriptEvidenceIndex() {
  let saved = null;
  return {
    read(file, ranges, wanted) {
      const fd = fs.openSync(file, 'r');
      try {
        const stat = fs.fstatSync(fd);
        const state = updateIndex(fd, stat, saved?.file === file ? saved.state : null);
        const turns = replay(lookupRows(fd, state, ranges, wanted));
        saved = { file, state };
        return turns;
      } catch (error) {
        saved = null;
        throw error;
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}

module.exports = { createTranscriptEvidenceIndex };
