// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// CLI 会把消息正文里任何一处前面是空白、单独成词的 `/goal` 当成它自己的斜杠命令：把 `/goal` 追加到整条消息末尾，
// 塞进一段「长程目标、做完才许停、写 <!-- GOAL_COMPLETE -->」的指令，再挂一个 Stop 钩子逼模型继续。
// 正文里的 `/goal` 都是聊天、记忆或待办里提到它（不是谁在给 CLI 下命令），所以发出去之前把斜杠换成全角，
// 读起来意思不变、CLI 不再认；回复里漏出来的完成/取消记号在交回调用方之前删掉。
// 实测（147 个会话、2533 条用户消息）：前面是行首或空白的 `/goal` 一律触发，反引号、顿号、汉字紧贴的都不触发；
// 后面接连字符（`/goal-pause`）不触发。这里比实测略宽：后面接标点也换掉。

const GOAL_COMMAND = /(^|\s)\/goal(?![\w-])/g;
const MARKER = String.raw`<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->`;
const MARKER_LINE = new RegExp(String.raw`\n?[ \t]*${MARKER}[ \t]*(?=\n|$)`, 'g');
const MARKER_INLINE = new RegExp(String.raw`[ \t]*${MARKER}`, 'g');

function defuseGoalText(text) {
  if (typeof text !== 'string' || !text.includes('/goal')) return { text, count: 0 };
  let count = 0;
  const out = text.replace(GOAL_COMMAND, (_, lead) => { count += 1; return `${lead}／goal`; });
  return { text: out, count };
}

// 只改 text 块，其它块（图片等）原样；没有改动时返回原数组。
function defuseGoalBlocks(blocks) {
  let count = 0;
  const out = blocks.map((block) => {
    if (!block || block.type !== 'text') return block;
    const r = defuseGoalText(block.text);
    if (!r.count) return block;
    count += r.count;
    return { ...block, text: r.text };
  });
  return { blocks: count ? out : blocks, count };
}

function stripGoalMarkers(text) {
  if (typeof text !== 'string' || !text.includes('GOAL_')) return { text, count: 0 };
  let count = 0;
  const bump = () => { count += 1; return ''; };
  const out = text.replace(MARKER_LINE, bump).replace(MARKER_INLINE, bump);
  return { text: out, count };
}

module.exports = { defuseGoalText, defuseGoalBlocks, stripGoalMarkers };
