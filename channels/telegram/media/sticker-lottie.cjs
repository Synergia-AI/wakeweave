// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 所有贴纸都由桥自动扒成图，动态贴纸从头到尾按时间均匀取 16 帧拼成一张。
// 视频贴纸已经整段拼帧（attachment-cache 的 stickerImagePayload）；Lottie（.tgs）贴纸原来只送缩略图（第一帧）。
// 媒体层只依赖桥装配时注入的契约：
//   renderLottieSticker(inputPath, outPath) → Promise<{ frames }>
//   读 inputPath 的 .tgs，在 outPath 写一张 PNG：按时间均匀取帧，从左到右、从上到下是先后顺序；frames 是实际放进去的帧数。
// 没注入、出错、超时都抛给下载层，由它退回缩略图并在附件说明里写明（lottieFallbackNote）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// 渲染器自己有上限（共享内核 10 秒到点杀子进程）；这里再兜一层，换了实现也卡不住收信。
const LOTTIE_GUARD_MS = 15000;

function lottieFallbackNote(hasPreview) {
  return hasPreview
    ? 'Lottie 贴纸没能拼帧，只给了第一帧。'
    : 'Lottie 贴纸没能拼帧，也没有可用的预览帧；原贴纸附件仍保留，不当作已经看见。';
}

function withGuard(work, ms) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`Lottie 渲染 ${ms}ms 没交图`), { code: 'timeout' })), ms);
    timer.unref?.();
  });
  return Promise.race([work, guard]).finally(() => clearTimeout(timer));
}

// .tgs 原件 → 拼好的 PNG。输入输出都放在用完即删的私有临时目录里，缓存目录只收最终那张图。
async function lottieStickerPayload(buffer, { render, maxBytes, timeoutMs = LOTTIE_GUARD_MS, tmpRoot = os.tmpdir() }) {
  if (typeof render !== 'function') throw new Error('没有注入 Lottie 渲染器');
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'lottie-sticker-'));
  try {
    const inputPath = path.join(dir, 'sticker.tgs');
    const outPath = path.join(dir, 'frames.png');
    fs.writeFileSync(inputPath, buffer, { mode: 0o600 });
    const result = await withGuard(Promise.resolve().then(() => render(inputPath, outPath)), timeoutMs);
    const frames = Number(result?.frames);
    if (!Number.isSafeInteger(frames) || frames < 1) throw new Error('Lottie 渲染器没报实际帧数');
    const png = fs.readFileSync(outPath);
    if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Lottie 渲染结果不是 PNG');
    if (png.length > maxBytes) throw new Error('Lottie 拼图超过图片字节上限');
    return { buffer: png, mimeType: 'image/png', frameCount: frames };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { lottieStickerPayload, lottieFallbackNote, LOTTIE_GUARD_MS };
