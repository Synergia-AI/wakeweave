// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-turn-images.js —— 带图的轮：引擎图块 → ACP 图块，以及「这一轮有没有图以外的附件」（从 agy-main-executor.js 拆出，行为不变）
 *
 * 输入：这一轮的 parts、semanticMessages、上限（maxImageBytes / maxImagesPerTurn）。输出：ACP 图块或走 API 的原因。
 * 纯函数，没有状态。
 *
 * 原 agy-main-executor.js 文件头里补丁的说明（第一条，原样搬过来）：
 * 两处补丁：
 *   带图的轮（私聊、群聊）走 CLI：引擎的图块 {type:'image',data,mimeType} 原样当 ACP 图块，跟在「本轮」那条文字后面送；
 *     转不了、太大、太多、带图以外的附件 → 这一轮走 API（engineImagesToAcp / hasNonImageAttachment）。
 */

// 送前估算「会不会贴近压缩线」时每张图按这么多 token 算（真机一张图约让窗涨 1.4 千 token，往大里取）
const IMAGE_TOKEN_ESTIMATE = 2000;
// 引擎里的图块只有一种形状：{ type:'image', data:<base64>, mimeType }（bridge.js imagesToAcpParts 读本地缓存转出来，
// 引擎入口 request-parts-contract.js validateParts 只放 jpeg/png/webp/gif）。ACP 的图块正好同形，原样搬过去。
const ACP_IMAGE_MIME_RE = /^image\/(?:jpeg|png|webp|gif)$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
// semanticMessages[].attachmentRefs 是本机缓存路径（bridge.js telegramSemanticMessages：图和文件都在里面）。
// 图的缓存名是 <时间>-<chat>-<msg>-<16 位散列><图片扩展名>，文件的缓存名是 <时间>-<chat>-<msg>-<16 位散列>-<文件名>
// （lib/telegram/image-utils.cjs downloadTelegramImages / downloadTelegramFiles）。贴纸会同时下成一张预览图和一份原件，
// 原件没有文件名，叫 sticker-<file_unique_id>：它和预览图是同一张贴纸，算「这张图本身的引用」。
const IMAGE_REF_RE = /-[0-9a-f]{16}\.(?:jpe?g|png|webp|gif)$/i;
const STICKER_ORIGINAL_REF_RE = /-[0-9a-f]{16}-sticker-[^/\\]*$/;
// 文本文件（.md、.txt、代码……）桥已经把正文展开进消息（文本预览），本机路径也给了，agy 接得住，
// 不因为它整轮改走 API。扩展名照 image-utils.cjs 的 TEXT_EXTENSIONS；语音、视频、pdf 等照旧走 API。
const TEXT_FILE_REF_RE = /\.(?:txt|md|markdown|json|jsonl|csv|tsv|xml|html?|css|m?js|cjs|tsx?|jsx|py|rb|go|rs|java|c|cpp|h|hpp|sh|zsh|ya?ml|toml|ini|log)$/i;

/**
 * 这一轮的图（parts 里非文字的块）→ ACP 图块。返回 { ok, blocks, reason }：
 * 形状不认识（不是 {type:'image'}、不是内联 base64、空数据、不是那四种 MIME）→ attachment-unsupported；
 * 张数超 maxImagesPerTurn → attachment-too-many；单张解码后超 maxImageBytes → attachment-too-large。
 */
function engineImagesToAcp(parts, { maxImageBytes, maxImagesPerTurn }) {
  const images = (Array.isArray(parts) ? parts : []).filter((part) => part && part.type !== 'text');
  if (!images.length) return { ok: true, blocks: [], reason: null };
  const blocks = [];
  for (const part of images) {
    const mimeType = String(part.mimeType || '').toLowerCase();
    const data = typeof part.data === 'string' ? part.data : '';
    if (part.type !== 'image' || !ACP_IMAGE_MIME_RE.test(mimeType) || !data || !BASE64_RE.test(data)) {
      return { ok: false, blocks: [], reason: 'attachment-unsupported' };
    }
    const bytes = Buffer.byteLength(data, 'base64');
    if (!bytes) return { ok: false, blocks: [], reason: 'attachment-unsupported' };
    blocks.push({ block: { type: 'image', data, mimeType }, bytes });
  }
  if (blocks.length > maxImagesPerTurn) return { ok: false, blocks: [], reason: 'attachment-too-many' };
  if (blocks.some((b) => b.bytes > maxImageBytes)) return { ok: false, blocks: [], reason: 'attachment-too-large' };
  return { ok: true, blocks: blocks.map((b) => b.block), reason: null };
}

/**
 * 这一轮有没有「不是这些图本身」的附件引用（文件、语音、视频、动图……，这一类照旧走 API）。
 * 图本身的引用：缓存名是图的那种；同一条消息里有预览图的贴纸原件。图的引用比 parts 里的图还多（图没随这一轮送来）也算有附件。
 */
function hasNonImageAttachment(semanticMessages, imageCount) {
  let imageRefs = 0;
  for (const message of Array.isArray(semanticMessages) ? semanticMessages : []) {
    const refs = Array.isArray(message?.attachmentRefs) ? message.attachmentRefs.map((ref) => String(ref || '')).filter(Boolean) : [];
    if (!refs.length) continue;
    const base = (ref) => ref.split(/[\\/]/).pop();
    const images = refs.filter((ref) => IMAGE_REF_RE.test(base(ref)));
    for (const ref of refs) {
      if (IMAGE_REF_RE.test(base(ref))) continue;
      if (images.length && STICKER_ORIGINAL_REF_RE.test(base(ref))) continue;
      if (TEXT_FILE_REF_RE.test(base(ref))) continue;
      return true;
    }
    imageRefs += images.length;
  }
  return imageRefs > imageCount;
}

const countImageParts = (parts) => (Array.isArray(parts) ? parts : []).filter((part) => part && part.type !== 'text').length;

module.exports = {
  engineImagesToAcp,
  hasNonImageAttachment,
  countImageParts,
  IMAGE_TOKEN_ESTIMATE,
};
