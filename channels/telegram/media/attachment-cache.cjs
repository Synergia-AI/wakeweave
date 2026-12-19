// SPDX-License-Identifier: AGPL-3.0-only AND MIT
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

// Portions derived from Codex-tg-Bridge/src/telegram-image-utils.mjs (MIT).
// Copyright (c) 2026 Codex-tg-Bridge contributors. See THIRD_PARTY_NOTICES.md.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const TEXT_MIME_RE = /^text\/|^(?:application\/(?:json|xml|javascript|x-javascript|typescript|x-ndjson)|image\/svg\+xml)$/i;
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.sh',
  '.zsh',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.log',
  '.svg',
]);
const TEXTUTIL_EXTENSIONS = new Set(['.doc', '.docx', '.rtf', '.odt']);

const { extensionForMime } = require('./attachment-mime.cjs');


function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {}
}

function extensionFor(filePath, mimeType) {
  const fromPath = path.extname(filePath || '').toLowerCase();
  if (fromPath) return fromPath;
  return extensionForMime(String(mimeType || '').toLowerCase()) || '.img';
}

// 缓存文件名前面还要拼「时间戳-chat-message-hash-」约 45 字节，
// 长中文名（3 字节/字）很容易超过 Linux 单个文件名 255 字节，ENAMETOOLONG 后附件被跳过。
// 原始文件名照旧记在 originalFileName 里，这里只截短落盘用的名字，保留扩展名。
const MAX_SAFE_NAME_BYTES = 150;
function sanitizeFileName(fileName, fallback = 'telegram-file') {
  const baseName = path.basename(String(fileName || fallback));
  const cleaned = baseName
    .replace(/[^\p{L}\p{N}._ -]+/gu, '_')
    .replace(/\s+/g, ' ')
    .trim() || fallback;
  if (Buffer.byteLength(cleaned, 'utf8') <= MAX_SAFE_NAME_BYTES) return cleaned;
  let ext = path.extname(cleaned);
  if (Buffer.byteLength(ext, 'utf8') > 16) ext = '';
  let stem = cleaned.slice(0, cleaned.length - ext.length);
  while (stem && Buffer.byteLength(stem, 'utf8') + Buffer.byteLength(ext, 'utf8') + 1 > MAX_SAFE_NAME_BYTES) {
    stem = Array.from(stem).slice(0, -1).join('');
  }
  return `${stem}…${ext}`;
}

// durable 重放时同一条消息的附件以前每次都重新 getFile + 下载，
// 再以新的时间戳前缀另存一份（最大 20MB）。「chat-message-hash」这段对同一附件是确定的，
// 先在缓存目录里找已经落盘的那份，找到就直接复用。只复用，不删除任何已有文件。
function findCachedAttachment(cacheDir, chatId, messageId, hash) {
  const infix = `-${chatId}-${messageId}-${hash}`;
  try {
    const name = fs.readdirSync(cacheDir).find((entry) => entry.includes(infix) && !entry.endsWith('.part'));
    if (!name) return null;
    const filePath = path.join(cacheDir, name);
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0 ? { path: filePath, size: stat.size } : null;
  } catch (_) {
    return null;
  }
}



// 原来用 spawnSync，ffmpeg 跑多久整个桥（poll、发送、心跳、typing）就停多久，最长 10 秒。
// 换成异步子进程，参数、10 秒超时（到点 SIGTERM）、输出上限和 spawnSync 的 timeout/maxBuffer 一样，返回同样形状的 { error, status, stdout }。
function runFfmpegFrame(input, options) {
  return runMediaTool('ffmpeg', [
    '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
  ], input, options);
}

// 视频贴纸拼成 4×4 的 PNG，透明底铺白。按时长等分会漏掉结尾动作，
// 因此先数总帧数 N，按帧号取 round(i×(N−1)/15)，保证
// 第一帧和最后一帧一定在里面；不到 16 帧的每帧都放。数不出帧数时退回按时长取（量不出时长按贴纸上限 3 秒算）。
const STICKER_FRAMES = 16;
const STICKER_TILE = 160;

function stickerFrameIndices(total, wanted = STICKER_FRAMES) {
  if (!Number.isSafeInteger(total) || total <= 0) return [];
  if (total <= wanted) return Array.from({ length: total }, (_, i) => i);
  return Array.from({ length: wanted }, (_, i) => Math.round((i * (total - 1)) / (wanted - 1)));
}

async function countVideoFrames(input, timeout) {
  const probe = await runMediaTool('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', '-i', 'pipe:0'], input, { timeout, maxBuffer: 4096 });
  const total = Number(String(probe.stdout || '').trim().split(/[\s,]/)[0]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

async function runFfmpegTile(input, { timeout, maxBuffer }) {
  const cell = STICKER_TILE;
  const total = await countVideoFrames(input, timeout);
  const indices = stickerFrameIndices(total);
  let pick;
  if (indices.length) {
    pick = `select='${indices.map((n) => `eq(n\\,${n})`).join('+')}'`;
  } else {
    const probe = await runMediaTool('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', '-i', 'pipe:0'],
      input, { timeout, maxBuffer: 4096 });
    const measured = Number(String(probe.stdout || '').trim());
    const duration = Number.isFinite(measured) && measured > 0 ? Math.min(measured, 10) : 3;
    pick = `fps=${(STICKER_FRAMES / duration).toFixed(4)}`;
  }
  // 选出来的帧时间戳是散的，白底却按每秒 25 帧自己往前走；不把选中的帧重排成同一节奏，叠加时白底每一帧
  // 配的都是「到这一刻为止最新的那帧」，拼图收进去的就只是动画开头那一小段。重排后一帧白底配一帧画面。
  const graph = `[0:v]${pick},setpts=N/25/TB,scale=${cell}:${cell}:force_original_aspect_ratio=decrease,`
    + `pad=${cell}:${cell}:-1:-1:color=0x00000000,format=rgba[f];color=c=white:s=${cell}x${cell}:r=25,format=rgba[bg];`
    + `[bg][f]overlay=shortest=1,tile=4x4:padding=4:color=white`;
  const result = await runMediaTool('ffmpeg', ['-v', 'error', '-c:v', 'libvpx-vp9', '-i', 'pipe:0', '-filter_complex', graph,
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], input, { timeout, maxBuffer });
  return { ...result, frameCount: indices.length || STICKER_FRAMES };
}

const SAFE_MEDIA_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'TZ',
  'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'FONTCONFIG_FILE', 'FONTCONFIG_PATH',
]);
const MAX_CONCURRENT_MEDIA_TOOLS = 2;
const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
let activeMediaTools = 0;
const mediaToolWaiters = [];

function sanitizedMediaEnv(baseEnv = process.env) {
  const clean = {};
  for (const key of SAFE_MEDIA_ENV_KEYS) {
    if (typeof baseEnv?.[key] === 'string' && baseEnv[key]) clean[key] = baseEnv[key];
  }
  return clean;
}

function acquireMediaSlot() {
  if (activeMediaTools < MAX_CONCURRENT_MEDIA_TOOLS) {
    activeMediaTools += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => mediaToolWaiters.push(resolve));
}

function releaseMediaSlot() {
  const next = mediaToolWaiters.shift();
  if (next) next();
  else activeMediaTools = Math.max(0, activeMediaTools - 1);
}

function readBoundedPrefix(filePath, maxBytes = MAX_TEXT_PREVIEW_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, Math.max(1, maxBytes));
    const buf = Buffer.alloc(len);
    const read = len > 0 ? fs.readSync(fd, buf, 0, len, 0) : 0;
    return { buffer: buf.subarray(0, read), truncated: size > read };
  } finally {
    fs.closeSync(fd);
  }
}

async function runMediaTool(command, args, input, { timeout, maxBuffer }) {
  await acquireMediaSlot();
  let slotReleased = false;
  const releaseOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseMediaSlot();
  };
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: sanitizedMediaEnv() });
    } catch (error) {
      releaseOnce();
      resolve({ error });
      return;
    }
    const stdout = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let killTimer = null;
    const finish = (result, releaseNow = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (releaseNow) {
        if (killTimer) clearTimeout(killTimer);
        releaseOnce();
      }
      resolve(result);
    };
    const stop = (error) => {
      try { child.kill('SIGTERM'); } catch (_) {}
      // 等子进程真正退出或 2 秒后升级 SIGKILL 再释放并发槽，避免僵尸子进程叠加吃内存。
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch (_) {}
          releaseOnce();
        }, 2000);
        killTimer.unref?.();
      }
      finish({ error }, false);
    };
    const timer = setTimeout(() => stop(Object.assign(new Error(`${command} timed out`), { code: 'ETIMEDOUT' })), timeout);
    child.on('error', (error) => finish({ error }, true));
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) { stop(new Error(`${command} stdout maxBuffer exceeded`)); return; }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) stop(new Error(`${command} stderr maxBuffer exceeded`));
    });
    // ffmpeg 提前退出时写 stdin 会 EPIPE；成败只看退出码和输出，这里不能让它变成未捕获异常。
    child.stdin.on('error', () => {});
    child.on('close', (status) => {
      if (killTimer) clearTimeout(killTimer);
      releaseOnce();
      finish({ status, stdout: Buffer.concat(stdout) }, true);
    });
    child.stdin.end(input);
  });
}

// 先保存 Telegram 提供的真实静帧，再尝试整段拼图。送入视觉的始终只有一张。
async function loadWithStickerPreview(ref, load, log) {
  if (!ref.preview) return load(ref);
  let preview;
  try { preview = await load(ref.preview); }
  catch (error) { log('视频贴纸缩略图不可用：' + diagnosticError(error)); }
  try { return await load(ref) || preview; }
  catch (error) {
    if (!preview) throw error;
    log('视频贴纸拼帧不可用，使用缩略图：' + diagnosticError(error));
    return preview;
  }
}

async function stickerImagePayload(ref, downloaded, maxBytes) {
  if (!ref.kind.startsWith('sticker')) return downloaded;
  let { buffer } = downloaded;
  if (buffer.length > maxBytes) throw new Error('贴纸超过既有图片字节上限，没有送入视觉输入。');
  let frameCount = null;
  if (ref.videoFrames) {
    // 整段 WEBM 拼多帧；很快就失败的（缺 libvpx、拼图滤镜不认）退回取一帧。
    // 已经卡满 10 秒的不再试第二次，坏视频不能长时间卡住收信。
    const undecodable = '动态贴纸预览帧无法解码；原贴纸附件仍保留，不当作已经看见。';
    const tile = await runFfmpegTile(buffer, { timeout: 10000, maxBuffer: maxBytes });
    if (!tile.error && tile.status === 0 && tile.stdout?.length) {
      buffer = tile.stdout;
      frameCount = tile.frameCount;
    } else {
      if (tile.error?.code === 'ETIMEDOUT') throw new Error(undecodable);
      const single = await runFfmpegFrame(buffer, { timeout: 10000, maxBuffer: maxBytes });
      if (single.error || single.status !== 0 || !single.stdout?.length) throw new Error(undecodable);
      buffer = single.stdout;
      frameCount = 1;
    }
  } else if (ref.videoFrame) {
    // 少数 WEBM 没有缩略图，使用机器现有 ffmpeg 取一帧；坏视频不能长时间卡住收信。
    const result = await runFfmpegFrame(buffer, { timeout: 10000, maxBuffer: maxBytes });
    if (result.error || result.status !== 0 || !result.stdout?.length) {
      throw new Error('动态贴纸预览帧无法解码；原贴纸附件仍保留，不当作已经看见。');
    }
    buffer = result.stdout;
  }
  const mimeType = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
    : buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 ? 'image/jpeg'
      : buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp'
        : null;
  if (!mimeType || buffer.length > maxBytes) throw new Error('贴纸没有可用的图片预览；不把原始动画冒充图片输入。');
  return frameCount ? { buffer, mimeType, frameCount } : { buffer, mimeType };
}

function truncatePreview(text, maxChars) {
  const normalized = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+/g, ' ')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 20)).trimEnd()}\n\n[预览已截断]`;
}

function looksLikeText(buffer) {
  if (!buffer.length) return true;
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 7 || (byte > 14 && byte < 32)) suspicious += 1;
  }
  return suspicious / sample.length < 0.02;
}

function extractTextPreview(filePath, {
  mimeType = '',
  fileName = '',
  maxPreviewChars = 12000,
  log = () => {},
} = {}) {
  const extension = path.extname(fileName || filePath).toLowerCase();

  try {
    if (TEXT_MIME_RE.test(String(mimeType || '')) || TEXT_EXTENSIONS.has(extension)) {
      const { buffer, truncated } = readBoundedPrefix(filePath, MAX_TEXT_PREVIEW_BYTES);
      if (!looksLikeText(buffer)) {
        return { text: '', status: 'binary' };
      }
      const raw = buffer.toString('utf8');
      const preview = truncatePreview(raw, maxPreviewChars);
      return {
        text: truncated && !preview.endsWith('[预览已截断]') ? `${preview}\n\n[预览已截断]` : preview,
        status: 'ok',
      };
    }

    if (TEXTUTIL_EXTENSIONS.has(extension) && fs.existsSync('/usr/bin/textutil')) {
      const result = spawnSync(
        '/usr/bin/textutil',
        ['-convert', 'txt', '-stdout', filePath],
        {
          encoding: 'utf8',
          env: sanitizedMediaEnv(),
          timeout: 10000,
          maxBuffer: Math.max(1024 * 1024, maxPreviewChars * 8),
        },
      );
      if (result.status === 0 && String(result.stdout || '').trim()) {
        return {
          text: truncatePreview(result.stdout, maxPreviewChars),
          status: 'ok',
        };
      }
      return { text: '', status: 'unreadable' };
    }
  } catch (error) {
    log(`文件文本预览失败 path=${filePath}: ${diagnosticError(error)}`);
    return { text: '', status: 'error' };
  }

  return { text: '', status: 'unsupported' };
}

function deterministicAttachmentPath(cacheDir, message, ref, index, suffix = '') {
  const chatId = String(message?.chat?.id || 'chat').replace(/[^-0-9A-Za-z_]/g, '_');
  const messageId = String(message?.message_id || 'message').replace(/[^0-9A-Za-z_]/g, '_');
  const identity = crypto
    .createHash('sha256')
    .update(`${chatId}:${messageId}:${ref.fileUniqueId}:${index}`, 'utf8')
    .digest('hex')
    .slice(0, 20);
  return path.join(cacheDir, `${chatId}-${messageId}-${identity}${suffix}`);
}

module.exports = { ensurePrivateDir, extensionFor, sanitizeFileName, findCachedAttachment, stickerImagePayload, loadWithStickerPreview, extractTextPreview, deterministicAttachmentPath, sanitizedMediaEnv, runMediaTool };
