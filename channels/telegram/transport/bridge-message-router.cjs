// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { runtimeName, agentCommand } = require('../../../core/contracts/runtime-identity.cjs');
const { redactTelegramId, redactTelegramSender, redactTelegramTitle } = require('../../../core/contracts/telegram-log-redact.cjs');

const { createBotLimitPolicy } = require('../group/group-bot-run-state.cjs');
const { rejectUnauthorizedPrivateMessage, readTelegramMessageEnvelope } = require('./private-message-admission.cjs');
const { downloadQuotedImages } = require('../media/quoted-images.cjs');
const { getTelegramMessageEntities } = require('../media/attachment-message.cjs');

// This router admits Telegram input before media downloads or model work. The
// caller injects command, group, media and conversation owners independently.
function createTelegramRouter({
  commands: { handleBridgeControlCommand, handleDeliveryReviewCommand, handleAdminCommand,
    handleModelCommand, handleBackendCommand, handleThoughtCommand = null, handleAgyModelCommand, handleFlowCommand,
    handleRewindCommand, handleStateCommand, handleSessionCommand, handleGateCommand },
  groups: { readDynamicGroups, allowGroupIngress, rememberGroupPassive, rememberPassiveImages = null, groupWake,
    isHeartbeatOpening, resetHeartbeatBotRun, groupBotRuns, groupFlow, botLimits,
    currentBotLimit = createBotLimitPolicy(groupFlow, botLimits), groupIngressHint, deltaGroupContext, enqueueGroupMessage, advanceGroupContextCursor },
  media: { getTelegramMessageText, hasTelegramImages, hasTelegramFiles, downloadTelegramImages,
    downloadTelegramFiles, buildMessageTextWithAttachments, followUpPiece },
  conversation: { processPrivateMessage, telegramSemanticMessages },
  policy: { care, PRIVATE_USERS, config, ALLOWED_GROUPS, OWNER_WORK_EXCLUDED_GROUPS, isNonConversationalBotMessage },
  telegram: { getIdentity, TOKEN, IMAGE_CACHE_DIR, FILE_CACHE_DIR },
}) {
  // 被挡下（安静模式、bot 叫醒额度满、bot 连发上限）的群消息也可能带图。原来只记文字，图就再也找不回来：
  // 典型场景：一张图发进群时撞上 bot 连发上限，之后用户回复那张图，其他实例都看不见它。
  // 现在把图下载下来放进原物区，下一批开口时还能看见；下载失败只记日志，照旧按文字记前情。
  async function rememberPassive(msg, chatId, senderName, rawText) {
    let note = '';
    if (typeof rememberPassiveImages === 'function' && hasTelegramImages(msg)) {
      try {
        const { images } = await downloadTelegramImages(msg, { token: TOKEN, cacheDir: IMAGE_CACHE_DIR, log: console.log });
        if (images.length) {
          rememberPassiveImages(chatId, {
            messageId: msg.message_id,
            images,
            senderName,
            senderUsername: msg.from?.username || null,
            senderId: msg.from?.id === undefined ? null : String(msg.from.id),
            sentAt: msg.date ? Number(msg.date) * 1000 : Date.now(),
          });
          note = `\n（这条带的图×${images.length} 放进了原物区，msg#${msg.message_id}）`;
        }
      } catch (error) {
        console.log(`[group-carry] 被挡下的图没能放进原物区 msg#${msg.message_id}：${diagnosticError(error)}`);
      }
    }
    rememberGroupPassive(chatId, {
      msgId: msg.message_id,
      ts: msg.date ? new Date(Number(msg.date) * 1000).toISOString() : new Date().toISOString(),
      sender: senderName,
      text: `${String(rawText || '').slice(0, 500)}${note}`,
    });
  }

  async function handle(msg, { updateId = null, deferGroupCompletion = false, replay = false, albumMessages = [], causalIds = null, followUp = false } = {}) {
    const { botId, botUsername } = getIdentity();
    const sourceRawText = getTelegramMessageText(msg);
    const isAddressed = () => groupWake.isAddressed({ text: sourceRawText, entities: getTelegramMessageEntities(msg),
      replyToId: msg.reply_to_message?.from?.id, botId, botUsername });
    const messageHasImages = hasTelegramImages(msg);
    const messageHasFiles = hasTelegramFiles(msg);
    if (!msg || (!sourceRawText && !messageHasImages && !messageHasFiles)) {
      // An old frozen batch cannot safely switch causal primary; preserve it rather than marking its followers done.
      if (followUp && albumMessages.length) {
        const error = new Error('连发批首条无法处理，后续消息未销账，保留原批核对');
        error.manualRetryOnly = true;
        throw error;
      }
      return;
    }
    const { rawText: envelopeText, fromId, chatId, senderIsBot, senderUsername, senderName, isPrivate, isGroup } =
      readTelegramMessageEnvelope(msg, sourceRawText);
    // 连发合并、相册说明会往后接（rawText +=），不能是 const。
    let rawText = envelopeText;
    let groupConfig = null;

    // 用户状态记录只接收该用户的消息和媒体说明。放在提前返回前，避免失去有效证据。
    // 用 sourceRawText，不用拼了引用的 rawText，免得被引用的别人的话算成主人的。
    // 超过 30 分钟的旧消息（重启后重放）不记，免得把早就过去的疼重新推出 30 分钟。
    if (!senderIsBot && care.isOwner(fromId)) {
      try {
        const ageMs = msg.date ? Date.now() - Number(msg.date) * 1000 : 0;
        if (ageMs < 30 * 60000) care.noteOwnerMessage({ text: sourceRawText, member: runtimeName('agentKey') });
      } catch (error) {
        console.log(`[owner-care] 记录用户消息失败（不影响处理）：${diagnosticError(error)}`);
      }
    }

    if (isPrivate) {
      if (rejectUnauthorizedPrivateMessage(msg, PRIVATE_USERS)) return;
      if (await handleBridgeControlCommand(sourceRawText, chatId, fromId, isPrivate, msg)) return;
      if (await handleDeliveryReviewCommand(sourceRawText, chatId, fromId, isPrivate, msg, updateId)) return;
      if (await handleAdminCommand(sourceRawText, chatId, fromId, isPrivate)) return;
      if (await handleModelCommand(sourceRawText, chatId, fromId, isPrivate)) return;
      if (await handleBackendCommand(sourceRawText, chatId, fromId, isPrivate)) return;
      if (handleThoughtCommand && await handleThoughtCommand(sourceRawText, chatId, fromId, isPrivate)) return;
      if (await handleAgyModelCommand(sourceRawText, chatId, fromId, isPrivate)) return;
      if (await handleFlowCommand(sourceRawText, chatId, fromId, isGroup, msg)) return;
      if (await handleRewindCommand(sourceRawText, chatId, fromId, isPrivate, msg)) return;
      if (await handleStateCommand(sourceRawText, chatId, fromId, isPrivate)) return;
      if (await handleSessionCommand(sourceRawText, chatId, fromId, isPrivate)) return;
    } else if (isGroup) {
      // 开门咒语最优先：必须在总闸/白名单检查之前——未授权的群里也要听得见"开门"
      if (!senderIsBot && await handleGateCommand(msg, sourceRawText, chatId, fromId, isGroup)) return;
      if (config.groupsEnabled === false) {
        console.log(`群路由未开启（总闸关闭），忽略 chat=${redactTelegramId(chatId)}`);
        return;
      }
      const dynamicConfig = readDynamicGroups()[chatId];
      if (dynamicConfig?.enabled === false) {
        console.log(`群已由 /${agentCommand('off')} 下线 chat=${redactTelegramId(chatId)}`);
        return;
      }
      groupConfig = ALLOWED_GROUPS.get(chatId);
      if (groupConfig) {
        if (groupConfig.enabled === false) {
          // 动态群授权优先于静态群灰度，以便用户明确开门后能即时进入。
          if (readDynamicGroups()[chatId]) {
            console.log(`群灰度被开门咒语覆盖，放行 chat=${redactTelegramId(chatId)}（${redactTelegramTitle(groupConfig.title || '')}）`);
          } else {
            console.log(`群灰度未开启 chat=${redactTelegramId(chatId)}（${redactTelegramTitle(groupConfig.title || '')}），用户可用 /${agentCommand('on')} 启用本群`);
            return;
          }
        }
      } else {
        // 静态白名单没有 → 查动态白名单（开门咒语授权的群）
        const dynamicConfig = readDynamicGroups()[chatId];
        if (!dynamicConfig) {
          console.log(`挡掉非授权群 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)}`);
          return;
        }
        groupConfig = dynamicConfig;
      }
      if (!senderIsBot && await handleFlowCommand(sourceRawText, chatId, fromId, isGroup, msg)) return;
      if (senderIsBot && isNonConversationalBotMessage(rawText)) {
        console.log(`忽略群内 bridge 状态消息 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)}`);
        return;
      }

      if (!allowGroupIngress(chatId, fromId, senderIsBot)) {
        // 限流忽略的消息仍先记入被动缓冲，供下一次安静模式或全量模式的增量上下文使用。
        rememberGroupPassive(chatId, {
          msgId: msg.message_id,
          ts: msg.date ? new Date(Number(msg.date) * 1000).toISOString() : new Date().toISOString(),
          sender: senderName,
          text: String(rawText || '').slice(0, 500),
        });
        console.log(`群发送者速率超限，忽略 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)} bot=${senderIsBot}`);
        return;
      }

      // 安静模式只按定向唤醒规则回应，包括用户本人发的消息。
      // 回复角色是隐式点名。提及仍可唤醒。
      if (readDynamicGroups()[chatId]?.quietMode
          // 正文唤醒词与群唤醒共用 group-wake.js，避免两套名字表发生漂移。
          && !isAddressed()) {
        await rememberPassive(msg, chatId, senderName, rawText);
        // 真人活动必须先清零纯机器人唤醒次数，避免未点名的消息在安静模式被拦后，先前耗尽的额度一直无法恢复。该真人消息仍按原条件决定是否回应。
        if (!senderIsBot && groupWake.enabled(chatId)) groupWake.reset(chatId);
        console.log(`安静模式忽略消息 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)}`);
        return;
      }

      if (isHeartbeatOpening(msg)) {
        resetHeartbeatBotRun(chatId, msg.message_id);
      } else if (groupWake.enabled(chatId)) {
        // 节拍器在纯机器人批开始处理时计一次，真人发言时清零。额度用完后只保留前情，点名也不会绕过额度。
        if (!senderIsBot) {
          groupWake.reset(chatId);
        } else {
          const { limit, source } = currentBotLimit(chatId, groupConfig);
          if (!groupWake.canWake(chatId, limit)) {
            await rememberPassive(msg, chatId, senderName, rawText);
            console.log(`[group-wake] bot 叫醒次数已满，只记前情 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)} used=${groupWake.used(chatId)} limit=${limit} source=${source}`);
            return;
          }
        }
      } else if (senderIsBot) {
        // 如需调节机器人唤醒频率，通过节拍器配置，不依赖只会留日志的点名例外。
        const nextRun = (groupBotRuns.get(chatId) || 0) + 1;
        groupBotRuns.set(chatId, nextRun);
        // 续场命令暂时提高共享额度，让机器人群聊可延续而无需用户插话。各桥使用同一份配置。
        // 防刷屏表优先于群配置，读取失败沿用群配置。零表示不限。
        const { limit: runLimit, source } = currentBotLimit(chatId, groupConfig);
        if (nextRun > runLimit) {
          // 连发上限忽略的 bot 消息同样先记进被动缓冲（同下方限流分支——
          // 被忽略 ≠ 没发生过，下一批前情增量带上）
          await rememberPassive(msg, chatId, senderName, rawText);
          console.log(`暂停连续 bot 对话 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)} count=${nextRun} limit=${runLimit} source=${source}`);
          return;
        }
      } else {
        groupBotRuns.set(chatId, 0);
      }
    } else {
      return;
    }

    const context = {
      isGroup,
      chatId,
      senderId: fromId,
      updateId,
      ...(Array.isArray(causalIds) ? { causalIds } : {}),
      // Rewind：只在私聊场景挂 message_id——群聊走批处理，一个
      // sourceMessageId 对不上一批消息，rewind 本来也只支持私聊
      sourceMessageId: isPrivate ? msg.message_id : null,
      chatTitle: (msg.chat && msg.chat.title) || (groupConfig && groupConfig.title) || '',
      senderIsBot,
      senderUsername,
      senderName,
    };
    if (!isGroup || replay) return prepareAndQueue();
    // Only after auth/quiet/flow policy admitted this update; before downloading any media.
    groupIngressHint.start(updateId);
    try {
      const result = await prepareAndQueue();
      if (result?.groupCompletion) return { ...result, groupCompletion: result.groupCompletion.finally(() => groupIngressHint.finish(updateId)) };
      groupIngressHint.finish(updateId);
      return result;
    } catch (error) { groupIngressHint.finish(updateId); throw error; }
    async function prepareAndQueue() {
      const { images, notes: imageNotes } = await downloadTelegramImages(msg, {
        token: TOKEN,
        cacheDir: IMAGE_CACHE_DIR,
        log: console.log,
      });
      const { files, notes: fileNotes } = await downloadTelegramFiles(msg, {
        token: TOKEN,
        cacheDir: FILE_CACHE_DIR,
        log: console.log,
      });
      const semanticMessages = telegramSemanticMessages(msg, sourceRawText, [...images, ...files], updateId);
      // Every album member keeps its text and source id in this same persona turn.
      for (const extra of albumMessages) {
        const extraText = getTelegramMessageText(extra);
        // 连发合并：用户接着发来的每一条照原样跟在后面，带上它自己的引用；用户处于不适状态时的记录也每条都记。
        if (followUp) {
        rawText += followUpPiece(extra, false, extraText);
          if (!senderIsBot && care.isOwner(String(extra.from?.id)) && extraText) {
            try {
              const ageMs = extra.date ? Date.now() - Number(extra.date) * 1000 : 0;
              if (ageMs < 30 * 60000) care.noteOwnerMessage({ text: extraText, member: runtimeName('agentKey') });
            } catch (error) {
              console.log(`[owner-care] 记录用户续发消息失败（不影响处理）：${diagnosticError(error)}`);
            }
          }
        } else if (extraText) rawText += `\n[相册消息 ${extra.message_id}] ${extraText}`;
        try {
          const more = await downloadTelegramImages(extra, {
            token: TOKEN,
            cacheDir: IMAGE_CACHE_DIR,
            log: console.log,
          });
          images.push(...more.images);
          if (Array.isArray(more.notes) && Array.isArray(imageNotes)) imageNotes.push(...more.notes);
          // 相册里第 2 个起的视频/文档/音频以前只走图片下载，
          // 被静默丢掉后整组又被标成 done。主条之外的非图片成员也要下载并留 note。
          const moreFiles = await downloadTelegramFiles(extra, {
            token: TOKEN,
            cacheDir: FILE_CACHE_DIR,
            log: console.log,
          });
          files.push(...moreFiles.files);
          if (Array.isArray(moreFiles.notes) && Array.isArray(fileNotes)) fileNotes.push(...moreFiles.notes);
          semanticMessages.push(...telegramSemanticMessages(extra, extraText, [...more.images, ...moreFiles.files], null));
        } catch (error) {
          console.log(`相册附件下载失败 message=${extra?.message_id}：${diagnosticError(error)}`);
          imageNotes.push(`相册消息 ${extra?.message_id ?? '未知'} 的附件处理失败，未能完整读取。`);
        }
      }
      // 被引用消息里的照片和图片文件，排在这条自己的图前面，带 quoted 标记（quoted-images.cjs）。
      const quoted = await downloadQuotedImages(msg, downloadTelegramImages, { token: TOKEN, cacheDir: IMAGE_CACHE_DIR, log: console.log });
      images.unshift(...quoted.images);
      if (Array.isArray(imageNotes)) imageNotes.push(...quoted.notes);
      const text = buildMessageTextWithAttachments(rawText, images, files, [...imageNotes, ...fileNotes], {
        includeLocalPaths: isPrivate || (!OWNER_WORK_EXCLUDED_GROUPS.has(String(chatId)) && PRIVATE_USERS.has(fromId) && !senderIsBot),
      });
      if (!text && !images.length) return;
      context.semanticMessages = semanticMessages;

      if (isPrivate) {
        await processPrivateMessage(msg, context, text, images);
        return;
      }

      console.log(`接收授权群消息 chat=${redactTelegramId(chatId)} from=${redactTelegramId(fromId)} sender=${redactTelegramSender(senderUsername || senderName)} bot=${senderIsBot}`);
      // 堵黑洞 + 按游标发增量：这条消息触发了响应（点名/回复/all模式）。先取游标
      // 之后的增量（不含本条），再把本条也记进缓冲、推进游标——下次同一个群再被点名，
      // 只会看到这次之后新发生的，不会把这批话再倒一遍。
      const passiveContext = deltaGroupContext(chatId);
      rememberGroupPassive(chatId, {
        msgId: msg.message_id,
        ts: msg.date ? new Date(Number(msg.date) * 1000).toISOString() : new Date().toISOString(),
        sender: senderName,
        text: String(rawText || '').slice(0, 500),
      });
      const queued = await enqueueGroupMessage({
        chatId,
        chatTitle: context.chatTitle,
        messageId: msg.message_id,
        text: passiveContext ? `${passiveContext}${text}` : text,
        stopInstructionText: rawText,
        images,
        senderId: fromId,
        senderIsBot,
        senderUsername,
        senderName,
        sentAt: Number(msg.date || 0) * 1000 || Date.now(),
        receivedAt: Date.now(),
        updateId,
        ...(msg.media_group_id ? { mediaGroupId: String(msg.media_group_id) } : {}),
        semanticMessages: context.semanticMessages,
        // 群叫醒法：人说话、回复他、叫到他 → 不进 5 秒攒批。标记随消息落盘，重放照认。
        ...(groupWake.enabled(chatId) ? { wakeNow: !senderIsBot || isAddressed() } : {}),
      }, { deferCompletion: deferGroupCompletion, replay });
      // shown 只能在 prepared message 已 durable 落盘后推进。若进程恰好死在两者之间，
      // 最坏是重启后多带一次前情，不会把尚未落盘的消息从语境里永久跨过去。
      advanceGroupContextCursor(chatId, msg.message_id);
      return deferGroupCompletion ? { groupCompletion: queued.completion } : undefined;
    }
  }
  return handle;
}
module.exports = { createTelegramRouter };
