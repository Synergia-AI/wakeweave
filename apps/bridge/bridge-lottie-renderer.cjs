// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

// Lottie（.tgs）贴纸拼帧的渲染器不随仓库发布：它要 rlottie 之类的本机渲染环境，由部署侧提供。
// 部署侧共享目录（工作区链接或 AGENT_SHARED_ROOT）里装了贴纸内核 telegram-stickers/sticker-preview.cjs，
// 就把它的 renderStickerPreview 适配成媒体层的契约 renderLottieSticker(inputPath, outPath) → { frames }
// （见 channels/telegram/media/sticker-lottie.cjs）。没有共享目录、内核缺失或加载出错都返回 null：
// 不注入，Lottie 贴纸退回第一帧并在附件说明里写明，桥照常启动。

const path = require('node:path');

const KERNEL_PARTS = ['telegram-stickers', 'sticker-preview.cjs'];
// 和视频贴纸拼帧同一个上限；内核从调用时起算（排队也算在内），到点杀掉渲染子进程再抛 code=timeout。
const RENDER_TIMEOUT_MS = 10000;

function lottieRendererFromKernel(kernel, { timeoutMs = RENDER_TIMEOUT_MS } = {}) {
  if (typeof kernel?.renderStickerPreview !== 'function') {
    throw Object.assign(new Error('贴纸内核没有 renderStickerPreview'), { code: 'renderer-missing' });
  }
  return async function renderLottieSticker(inputPath, outPath) {
    const result = await kernel.renderStickerPreview({ inputPath, outPath, kind: 'animated', timeoutMs });
    return { frames: result?.frames };
  };
}

function loadSharedLottieRenderer({ sharedSelection, log = () => {} }) {
  const { root, source } = sharedSelection();
  if (source === 'bundled') {
    log('[sticker] 没有部署侧共享目录，Lottie 贴纸只给第一帧');
    return null;
  }
  const kernelPath = path.join(root, ...KERNEL_PARTS);
  try {
    const renderer = lottieRendererFromKernel(require(kernelPath));
    log(`[sticker] Lottie 贴纸拼帧接上了共享内核（来源 ${source}）`);
    return renderer;
  } catch (error) {
    log(`[sticker] Lottie 拼帧内核没装上，Lottie 贴纸只给第一帧：${diagnosticError(error)}`);
    return null;
  }
}

module.exports = { loadSharedLottieRenderer, lottieRendererFromKernel, RENDER_TIMEOUT_MS };
