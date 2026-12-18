// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { sha256, shortHash } = require('./agy-handoff-rounds.js');

// ── 记忆卡快照的块 ─────────────────────────────────────────────────────────

const SNAPSHOT_HEADER_KEY = '__header__';

/**
 * 从快照里取出可比对的块。快照 blocks 有两种形状（见 openrouter-client.js:2615 写快照处）：
 *   - cards/full 模式走 semantic-memory-manager.js:1676 的 manifest.blocks：{blockId, title, text, ...}
 *   - 卡片编译器 manifest 形状（memory-context-compiler.js:355）：{id, label, ...}，没有 text
 * 任一块没有 text 就判 hasText:false，diff 退回整份比对。
 */
function snapshotBlocks(memorySnapshot) {
  const text = typeof memorySnapshot?.text === 'string' ? memorySnapshot.text : '';
  const rawBlocks = Array.isArray(memorySnapshot?.blocks) ? memorySnapshot.blocks : [];
  const blocks = [];
  let hasText = rawBlocks.length > 0;
  const seen = new Map();
  rawBlocks.forEach((block, index) => {
    if (!block || typeof block !== 'object') { hasText = false; return; }
    const title = String(block.title || block.label || '').trim();
    const baseKey = String(
      block.blockId || block.id
        || (block.periodKey || title ? `${block.kind || 'block'}:${block.periodKey || ''}:${title}` : `index:${index}`),
    );
    const count = (seen.get(baseKey) || 0) + 1;
    seen.set(baseKey, count);
    const key = count > 1 ? `${baseKey}#${count}` : baseKey;
    if (typeof block.text !== 'string' || !block.text.trim()) hasText = false;
    const blockText = typeof block.text === 'string' ? block.text.trim() : '';
    blocks.push({ key, title, text: blockText, hash: blockText ? shortHash(`${title}\n${blockText}`) : null });
  });
  // 卡片编译器在正文最前面写「这份记忆编于……」一段（memory-context-compiler.js:317），不属于任何块。
  if (text.startsWith('【这份记忆编于')) {
    const end = text.indexOf('\n\n');
    const header = (end >= 0 ? text.slice(0, end) : text).trim();
    if (header) blocks.unshift({ key: SNAPSHOT_HEADER_KEY, title: '', text: header, hash: shortHash(header) });
  }
  return { text, blocks, hasText, contentSha256: text ? sha256(text) : null };
}

function snapshotHashMap(parsed) {
  const map = {};
  for (const block of parsed.blocks) if (block.hash) map[block.key] = block.hash;
  return map;
}

function renderSnapshotBlock(block) {
  if (block.key === SNAPSHOT_HEADER_KEY || !block.title) return block.text;
  return `【${block.title}】\n${block.text}`;
}

// ── 卡片块和动态块的增量 ─────────────────────────────────────────────────

/**
 * 只给出记忆卡快照里变了或新增的块。
 * 返回 { text, hashes, contentSha256, changed, removed, mode, unavailable }：
 *   mode = 'blocks'（逐块比）| 'whole'（块没有正文，整份变了就整份给）| 'unchanged'
 * hashes / contentSha256 是送完之后应写回游标的值。
 */
function diffSnapshotBlocks(memorySnapshot, cursor) {
  const previous = cursor && typeof cursor.snapshotBlockHashes === 'object' && cursor.snapshotBlockHashes
    ? cursor.snapshotBlockHashes
    : {};
  const previousContent = cursor?.snapshotContentSha256 || null;
  try {
    if (!memorySnapshot || typeof memorySnapshot.text !== 'string' || !memorySnapshot.text.trim()) {
      // 快照读不到：什么都不送，也不改游标里记着的值。
      return { text: '', hashes: { ...previous }, contentSha256: previousContent, changed: [], removed: [], mode: 'unchanged', unavailable: true };
    }
    const parsed = snapshotBlocks(memorySnapshot);
    if (parsed.contentSha256 === previousContent) {
      return { text: '', hashes: snapshotHashMap(parsed), contentSha256: parsed.contentSha256, changed: [], removed: [], mode: 'unchanged', unavailable: false };
    }
    if (!parsed.hasText) {
      return {
        text: '〔记忆卡更新：这份快照不分块，整份重给一遍；以这份为准，之前给过的卡作废〕\n' + parsed.text,
        hashes: snapshotHashMap(parsed),
        contentSha256: parsed.contentSha256,
        changed: ['*'],
        removed: [],
        mode: 'whole',
        unavailable: false,
      };
    }
    const hashes = snapshotHashMap(parsed);
    const changed = parsed.blocks.filter((block) => block.hash && previous[block.key] !== block.hash);
    const removed = Object.keys(previous).filter((key) => !(key in hashes));
    const parts = [];
    if (changed.length) parts.push(...changed.map(renderSnapshotBlock));
    let text = '';
    if (parts.length || removed.length) {
      text = '〔记忆卡更新：下面是变了或新增的卡，同名的以这里为准，旧的作废〕\n' + parts.join('\n\n');
      if (removed.length) {
        text += `${parts.length ? '\n\n' : ''}〔另有 ${removed.length} 张卡已从当前记忆里移出（被更新的周卡、月卡取代或过了窗口），不用再以它们为准〕`;
      }
    }
    return {
      text,
      hashes,
      contentSha256: parsed.contentSha256,
      changed: changed.map((block) => block.key),
      removed,
      mode: text ? 'blocks' : 'unchanged',
      unavailable: false,
    };
  } catch (error) {
    return { text: '', hashes: { ...previous }, contentSha256: previousContent, changed: [], removed: [], mode: 'unchanged', unavailable: true, error: String(error?.message || error) };
  }
}

/**
 * 动态块（状态卡、手表、关怀块、可用通信、日期锚、Hub 召回……）只送和上次不同的。
 * alwaysSend 里的名字只要非空就每轮送（Hub 召回吃本轮文本，内容相同也要送）。
 * 上次有、这次空了的块，补一句「已过时」，免得 agy 还拿着旧的。
 * 返回 { text, hashes, sent, cleared }。
 */
function diffDynamicBlocks({ blocks = {}, lastHashes = {}, alwaysSend = [] } = {}) {
  const previous = lastHashes && typeof lastHashes === 'object' ? lastHashes : {};
  const always = new Set(Array.isArray(alwaysSend) ? alwaysSend.map(String) : []);
  const hashes = {};
  const parts = [];
  const sent = [];
  const cleared = [];
  const entries = blocks && typeof blocks === 'object' ? Object.entries(blocks) : [];
  for (const [name, value] of entries) {
    const text = value == null ? '' : String(value).trim();
    if (!text) {
      if (previous[name] && previous[name] !== 'empty') {
        parts.push(`〔${name}〕\n（这一块现在是空的；之前给过的那份已过时，不再作数）`);
        cleared.push(name);
      }
      hashes[name] = 'empty';
      continue;
    }
    const hash = shortHash(text);
    hashes[name] = hash;
    if (always.has(name) || previous[name] !== hash) {
      parts.push(`〔${name}〕\n${text}`);
      sent.push(name);
    }
  }
  return { text: parts.join('\n\n'), hashes, sent, cleared };
}

module.exports = { snapshotBlocks, snapshotHashMap, diffSnapshotBlocks, diffDynamicBlocks };
