// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------- 校验 ----------

// 只看产物自身：文本 hash、来源键唯一、集合 hash、计数、码点/字节数
export function verifyDigest({ text, items, manifest }) {
  const problems = [];
  if (typeof text !== 'string') problems.push('text 不是字符串');
  else {
    if (sha256(text) !== manifest.digestSha256) problems.push('digestSha256 与正文不匹配');
    const codePoints = [...text].length;
    if (codePoints !== manifest.codePoints) problems.push(`codePoints 不匹配：文件 ${codePoints} / manifest ${manifest.codePoints}`);
    if (Buffer.byteLength(text, 'utf8') !== manifest.bytes) problems.push('bytes 不匹配');
  }
  if (!Array.isArray(items)) problems.push('items 不是数组');
  else {
    const keys = items.map(i => i.sourceKey);
    if (new Set(keys).size !== keys.length) problems.push('items 含重复 sourceKey');
    const msgKeys = items.map(i => `${i.chatId}:${i.messageId}`);
    if (new Set(msgKeys).size !== msgKeys.length) problems.push('items 含重复 chat_id:message_id');
    if (sha256([...keys].sort().join('\n')) !== manifest.sourceIdsSha256) problems.push('sourceIdsSha256 与 items 不匹配');
    if (items.length !== manifest.eligibleSourceCount) problems.push(`items ${items.length} 条 ≠ eligibleSourceCount ${manifest.eligibleSourceCount}`);
    if (items.length !== manifest.digestItemCount) problems.push(`items ${items.length} 条 ≠ digestItemCount ${manifest.digestItemCount}`);
    if (manifest.eligibleSourceCount !== manifest.digestItemCount) problems.push('eligibleSourceCount ≠ digestItemCount');
  }
  return { ok: problems.length === 0, problems };
}

// 与另一次独立重建互校：来源集合与正文都必须逐字节一致
export function crossCheck(stored, rebuilt) {
  const problems = [];
  if (stored.manifest.sourceIdsSha256 !== rebuilt.manifest.sourceIdsSha256) {
    const a = new Set(stored.items.map(i => i.sourceKey));
    const b = new Set(rebuilt.items.map(i => i.sourceKey));
    const missing = [...b].filter(k => !a.has(k));
    const extra = [...a].filter(k => !b.has(k));
    problems.push(`来源集合不一致：重建多出 ${missing.length} 条、既有多出 ${extra.length} 条`
      + (missing.length ? `；重建多出示例 ${missing.slice(0, 3).join(', ')}` : '')
      + (extra.length ? `；既有多出示例 ${extra.slice(0, 3).join(', ')}` : ''));
  }
  if (stored.manifest.digestSha256 !== rebuilt.manifest.digestSha256) problems.push('正文 digestSha256 不一致');
  if (stored.manifest.eligibleSourceCount !== rebuilt.manifest.eligibleSourceCount) problems.push('eligibleSourceCount 不一致');
  return { ok: problems.length === 0, problems };
}
