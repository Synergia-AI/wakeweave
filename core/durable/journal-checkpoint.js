// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 只追加账本的派生检查点：记住「读到哪个换行边界、那时得出的状态」，重开只补尾段。
// 原账永远是准的。检查点缺失、残缺、版本不同，或和原账对不上，一律当没有，由调用方从头重读。
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { readRange } = require('./file-range.js');
const { readDerived, writeDerived } = require('./derived-file.js');

// 整段前缀逐块算摘要，不解析。抽样会漏掉「中间改过、后来又变长」的账，那会悄悄沿用旧状态。
function digestPrefix(fd, end) {
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(end, 1024 ** 2));
  for (let offset = 0; offset < end; offset += buffer.length) {
    digest.update(readRange(fd, offset, buffer.subarray(0, Math.min(buffer.length, end - offset))));
  }
  return digest.digest('hex');
}

/** 打开的账此刻的代际。状态读自哪一代，存检查点时要原样交回来。 */
function journalGeneration(fd) {
  const stat = fs.fstatSync(fd, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino), size: Number(stat.size),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}
const sameGeneration = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);

function samePrefix(fd, saved) {
  const now = journalGeneration(fd);
  if (saved.dev !== now.dev || saved.ino !== now.ino || now.size < saved.end) return false;
  // 长度没变、时间变了，多半是原地改写过，不用算摘要就能拒绝。
  if (now.size === saved.size && !sameGeneration(now, saved)) return false;
  return digestPrefix(fd, saved.end) === saved.digest;
}

/** 读出仍和原账吻合的状态，返回 { end, state }；对不上返回 null。 */
function readCheckpoint(file, version, fd) {
  const saved = readDerived(file);
  try {
    return saved?.version === version && samePrefix(fd, saved.prefix) ? { end: saved.prefix.end, state: saved.state } : null;
  } catch (_) { return null; }
}

/**
 * 状态必须正好由 generation 这一代的 [0, end) 得出，end 落在换行之后。
 * 读完以后账又动过就不存，免得旧状态配上新字节的摘要。没存成只是下次多读一段。
 */
function writeCheckpoint(file, version, fd, { end, generation }, state) {
  let digest;
  try {
    if (!sameGeneration(journalGeneration(fd), generation)) return false;
    digest = digestPrefix(fd, end);
    if (!sameGeneration(journalGeneration(fd), generation)) return false;
  } catch (_) { return false; }
  const { dev, ino, size, mtimeNs, ctimeNs } = generation;
  return writeDerived(file, { version, prefix: { dev, ino, size, mtimeNs, ctimeNs, end, digest }, state });
}

module.exports = { journalGeneration, readCheckpoint, writeCheckpoint };
