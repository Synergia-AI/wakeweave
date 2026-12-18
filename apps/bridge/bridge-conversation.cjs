// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
const fs = require('node:fs');
const { resolveDurableImages } = require('../../core/durable/durable-image-paths.js');
const { DM_NATURAL_TEXT_V1 } = require('../../core/turn/response-contracts.js');

function createBridgeConversation({ engine, inbox, updateStorage, buildEngineRequestContext, BACKEND_MODE, IMAGE_CACHE_DIR }) {
  function imagesToAcpParts(images = []) {
    return resolveDurableImages(images, { cacheDir: IMAGE_CACHE_DIR }).map((image) => ({
      type: 'image',
      data: fs.readFileSync(image.path).toString('base64'),
      mimeType: image.mimeType || 'application/octet-stream',
    }));
  }

  // agy 路线的图片输入：print 模式没有附件参数，但 Gemini 多模态 +
  // agy 自带文件读取工具——图片已由 downloadTelegramImages 落在本地缓存，把路径写进 prompt
  // 让角色自己去看。实测他能一字不差读出图中颜色/图形/文字。
  function imagesToPathPrompt(images = []) {
    if (!images.length) return [];
    const resolvedImages = resolveDurableImages(images, { cacheDir: IMAGE_CACHE_DIR });
    return [
      `这条消息附带 ${resolvedImages.length} 张图片，已保存到本地。请用你的文件读取工具查看后再回应：`,
      ...resolvedImages.map((image, i) => `图${i + 1}：${image.path}`),
    ];
  }

  async function askEngineOrRecover(parts, priority, onChunk, requestContext, onResultMeta, updateIds) {
    const ids = (updateIds || []).map(Number);
    const states = ids.map(id => inbox.getStateHeader ? inbox.getStateHeader(id) : inbox.getState(id));
    const recoveries = states.map(state => state?.engineRecovery).filter(Boolean);
    if (!recoveries.length) {
      const durableIds = ids.filter((id, i) => Number.isFinite(id) && states[i] && !inbox.isDone(id));
      const recordRequest = durableIds.length ? (requestId, context) => {
        for (const id of durableIds) inbox.markEngineRecovery(id, requestId, context);
      } : null;
      try {
        return await engine.ask(parts, priority, onChunk, requestContext, onResultMeta, recordRequest);
      } catch (error) {
        if (error?.engineResponseKnown && !error?.manualRetryOnly && !error?.toolSideEffects) error.engineRecoveryResolved = true;
        throw error;
      }
    }
    const recovery = recoveries[0];
    if (recoveries.some(item => item.requestId !== recovery.requestId)) {
      const error = new Error('同批原请求编号不一致，保留待核对');
      error.manualRetryOnly = true; error.toolSideEffects = true; throw error;
    }
    let result;
    try {
      result = await engine.recoverAsk(recovery.requestId, recovery.context, { deferAck: true });
    } catch (error) {
      // A known ordinary failure may follow the existing retry policy; an unknown
      // outcome or tool-side-effect failure retains the original recovery fence.
      if (error?.engineResponseKnown && !error?.manualRetryOnly && !error?.toolSideEffects) {
        error.engineRecoveryResolved = true;
      } else if (!error?.engineResponseKnown && !error?.manualRetryOnly) {
        error.code = 'ENGINE_RECOVERY_PENDING'; error.pauseRetry = true;
        error.requestId = recovery.requestId; error.requestContext = recovery.context;
        error.toolSideEffects = true;
      }
      throw error;
    }
    if (onChunk && Array.isArray(result.chunks)) for (const chunk of result.chunks) onChunk(chunk);
    onResultMeta?.(result.resultMeta);
    return result.assistant;
  }

  async function askAgent(text, context = { isGroup: false }, images = [], priority = 10, onChunk, onResultMeta = null) {
    const sender = context.senderName || context.senderUsername || '未知发送者';
    const useAgyImages = BACKEND_MODE === 'agy';
    const imageLines = useAgyImages
      ? imagesToPathPrompt(images)
      : (images.length ? [`这条消息附带 ${images.length} 张图片，图片已经作为视觉输入提供（图只在收到它的这一轮看得见；之后的轮次里图已经不在了，有人再问图里的字或细节，要直说看不到、请对方重发或回复那张图，不许凭印象补）。`] : []);
    const prompt = context.isGroup
      ? [
          `这是 ${sender}${context.senderUsername ? ` (@${context.senderUsername})` : ''} 从 Telegram 群“${context.chatTitle || runtimeName('familyDisplay')}”里发给 ${runtimeName('agentDisplay')} 的消息。`,
          context.senderIsBot
            ? requirePersonaSection('group').legacyBotResponse(requirePersonaSection('names'))
            : requirePersonaSection('group').legacyOwnerResponse(requirePersonaSection('names')),
          context.groupOwnerToolRequest
            ? `本轮由 ${runtimeName('ownerDisplay')} 本人触发，可使用实际开放的文件、程序和联网工具；日记与 记忆服务工具仍以运行时工具清单为准。`
            : '本请求没有本地文件、程序或联网工具。不要声称自己读取、写入或执行了本机内容。',
          ...imageLines,
          '',
          `${sender}：${text}`,
        ].join('\n')
      : [text, ...imageLines].filter(Boolean).join('\n\n');
    const parts = [{ type: 'text', text: prompt }];
    if (!useAgyImages) parts.push(...imagesToAcpParts(images));
    return askEngineOrRecover(parts, priority, onChunk, buildEngineRequestContext(context), onResultMeta,
      updateStorage.getStore()?.relatedUpdateIds || [context.updateId]);
  }
  return { askAgent, askEngineOrRecover, imagesToAcpParts, imagesToPathPrompt };
}
module.exports = { createBridgeConversation };
