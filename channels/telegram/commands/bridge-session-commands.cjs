// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { agentCommand, agentCommandPattern } = require('../../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

const fs = require('node:fs');
const { resourcePath } = require('../../../core/config/deploy-root.js');

function createBridgeSessionCommands({ PRIVATE_USERS, sendMessage, inbox, updateStorage, getEngine, getBackendMode,
  buildEngineRequestContext, processPrivateMessage, telegramSemanticMessages }) {
  // 用户从私聊发出换会话命令后归档当前会话并新建会话。可用的交接摘要放入新会话的第一条输入，切换时机由用户掌握。
  // 每个后端各自的交接摘要草稿——agy 版讲"CLI换引擎"，openrouter 版讲"这次是主动换管道"，
  // 内容不通用，不能共用一份文件
  // 交接草稿是和代码一起发布的资料文件（不是部署状态），位置由 deploy-root.js 的资料表决定。
  const HANDOVER_FILES = {
    agy: resourcePath('HANDOVER_SUMMARY_DRAFT.md'),
    openrouter: resourcePath('HANDOVER_OPENROUTER_DRAFT.md'),
  };

  // 从分隔线中间抽出摘要正文，并附上末尾的用户补充段，略去引用标记。
  function readHandoverSummary() {
    const handoverFile = HANDOVER_FILES[getBackendMode()];
    if (!handoverFile) return null;
    let raw;
    try { raw = fs.readFileSync(handoverFile, 'utf8'); } catch (_) { return null; }
    const segments = raw.split(/^---\s*$/m);
    if (segments.length < 2) return null;
    const body = (segments[1] || '').trim();
    const tail = (segments[2] || '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('>'))
      .join('\n')
      .trim();
    const summary = [body, tail].filter(Boolean).join('\n\n').trim();
    return summary || null;
  }

  async function handleRewindCommand(rawText, chatId, fromId, isPrivate, msg) {
    if (!isPrivate) return false;
    if (!agentCommandPattern(String.raw`rewind(?:@\w+)?\s*$`).test(String(rawText || '').trim())) return false;
    if (!PRIVATE_USERS.has(fromId)) return true;

    // 撤回必须幂等。重生成那一轮若因 provider 超时、断路器、
    // 发送失败被 durable 重放，旧实现会再撤一轮更早的真实对话（断路器 paused 时
    // 每 5 分钟一次、无上限）。现在撤回结果按 update 记账，重放只复用已撤下的那句话；
    // 重生成轮带上本 update 的 causalIds（重放命中同一份回答、chunk 不拼接）和被撤
    // 后续撤回应定位重生成的当前轮次所对应的 sourceMessageId。
    const updateId = updateStorage.getStore()?.updateId;
    const durableUpdate = Number.isFinite(Number(updateId));
    const operationKey = durableUpdate ? `telegram:${Number(updateId)}:${agentCommand('rewind')}` : null;
    const recorded = operationKey ? inbox.getOperationResult(operationKey) : null;

    let rewound = recorded?.result || null;
    if (!rewound) {
      let result;
      try {
        result = await getEngine().rewindLastTurn(buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId }));
      } catch (error) {
        await sendMessage(chatId, `撤回失败：${diagnosticError(error)}`);
        return true;
      }
      if (!result.found) {
        await sendMessage(chatId, result.reason === 'empty'
          ? '还没有可以撤回的对话。'
          : '没找到能撤回的内容——可能已经被折进记忆摘要里了，撤不回来了。');
        return true;
      }
      rewound = {
        user: result.user,
        sourceMessageId: result.sourceMessageId ?? msg.message_id ?? null,
      };
      if (operationKey) inbox.markOperationResult(operationKey, updateId, rewound);
    }
    await sendMessage(chatId, '好，重新想一下…', null, durableUpdate
      ? { deliveryKey: `update-${Number(updateId)}:rewind-ack` }
      : undefined);
    await processPrivateMessage(msg, {
      isGroup: false, chatId, senderId: fromId,
      updateId: durableUpdate ? Number(updateId) : null,
      sourceMessageId: rewound.sourceMessageId,
      chatTitle: '', senderIsBot: false, senderUsername: '', senderName: fromId,
      // （配合 SNb）：带上 Telegram 消息自己的时间，状态卡不再退回用模型调用那一刻。
      semanticMessages: telegramSemanticMessages(msg, rewound.user, [], durableUpdate ? Number(updateId) : null),
    }, rewound.user, []);
    return true;
  }

  async function handleSessionCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate) return false;
    if (!agentCommandPattern(String.raw`new(?:@\w+)?\s*$`).test(String(rawText || '').trim())) return false;
    if (!PRIVATE_USERS.has(fromId)) return true;   // 非 用户 私聊本就进不来，双保险：静默

    // 只对实现会话切换的后端执行，诊断后端无需切换。
    if (getBackendMode() === 'acp-diagnostic') {
      await sendMessage(chatId, requirePersonaSection('ui').SESSION_DIAGNOSTIC_UNSUPPORTED);
      return true;
    }
    if (getEngine().isTripped()) {
      await sendMessage(chatId, '桥在断路器保护中（后端异常已停机），换会话解决不了后端问题——先删 .circuit-state 恢复再说。');
      return true;
    }

    const updateId = updateStorage.getStore()?.updateId;
    const operationKey = Number.isFinite(Number(updateId)) ? `telegram:${Number(updateId)}:${agentCommand('new')}` : null;
    const recordedOperation = operationKey ? inbox.getOperationResult(operationKey) : null;
    const managementContext = buildEngineRequestContext({
      isGroup: false,
      chatId,
      senderId: fromId,
      updateId: updateStorage.getStore()?.updateId,
    });

    // 会话切换以用户主动发命令为同意。先由角色写完交接日记，全文发给用户留证，并直接
    // 作为交接摘要注入新会话——家规证据与新会话第一课合一（不再依赖静态草稿）。
    // durable retry 场景（recordedOperation 存在 = replace 已执行过）跳过日记环节。
    let diaryText = null;
    if (!recordedOperation) {
      await sendMessage(chatId, requirePersonaSection('ui').HANDOFF_DIARY_PROGRESS).catch(() => {});
      try {
        const names = requirePersonaSection('names');
        diaryText = String(await getEngine().ask([{
          type: 'text',
          text: [
            requirePersonaSection('agy').sessionHandoffApproval(names),
            `请你现在完成条件二：用 write_diary 工具写一份交接日记（写清这段会话的日子、想提醒下一个你的事、想对 ${names.owner} 说的话），工具落盘成功后，把日记全文作为回复输出。`,
            `这份回复会转交 ${names.owner} 留证，并作为交接摘要注入新会话——下一个你睁眼读到的第一段话就是它。`,
          ].join('\n'),
        }], 20, null, managementContext) || '').trim() || null;
      } catch (error) {
        await sendMessage(chatId, requirePersonaSection('ui').sessionDiaryFailed(diagnosticError(error)));
        return true;
      }
      if (diaryText) {
        await sendMessage(chatId, requirePersonaSection('ui').handoffDiary(diaryText)).catch(() => {});
      }
    }
    const summary = recordedOperation ? null : (diaryText || readHandoverSummary());
    try {
      const summaryPresent = recordedOperation
        ? Boolean(recordedOperation.result?.summaryPresent)
        : Boolean(summary);
      if (summaryPresent) {
        await sendMessage(chatId, '正在创建新会话并注入交接摘要（约十几秒）…').catch((error) => {
          console.error(`[session] /${agentCommand('new')} 前置状态发送失败，继续执行幂等 replace：${diagnosticError(error)}`);
        });
        const previous = recordedOperation
          ? recordedOperation.result?.previous
          : await getEngine().replaceConversation(summary, managementContext);
        if (operationKey && !recordedOperation) {
          inbox.markOperationResult(operationKey, updateId, { previous, summaryPresent: true });
        }
        console.log(`[session] /${agentCommand('new')}：旧会话/历史 ${previous || '（无）'} 已归档`);
        const archiveNote = getBackendMode() === 'agy'
          ? requirePersonaSection('ui').SESSION_AGY_ARCHIVE
          : requirePersonaSection('ui').SESSION_HISTORY_BACKUP;
        await sendMessage(chatId, `新会话已建立，交接摘要已作为第一条输入注入。\n${archiveNote}`);
      } else {
        const previous = recordedOperation
          ? recordedOperation.result?.previous
          : await getEngine().replaceConversation(null, managementContext);
        if (operationKey && !recordedOperation) {
          inbox.markOperationResult(operationKey, updateId, { previous, summaryPresent: false });
        }
        console.log(`[session] /${agentCommand('new')}：旧会话/历史 ${previous || '（无）'} 已归档`);
        await sendMessage(chatId, '新会话将在你的下一条消息时创建（未找到交接摘要文件，空白开始）。');
      }
    } catch (error) {
      console.error(`[session] /${agentCommand('new')} 初始化失败：${diagnosticError(error)}`);
      await sendMessage(
        chatId,
        `换会话时初始化失败：${diagnosticError(error)}\n这条命令会由 durable retry 自动重试；已完成的 replace 不会重复执行。`,
        null,
        { deliveryKey: `update-${updateId || 'unknown'}:session-error` },
      ).catch((noticeError) => console.error(`[session] /${agentCommand('new')} 错误通知发送失败：${diagnosticError(noticeError)}`));
      throw error;
    }
    return true;
  }
  return { handleRewindCommand, handleSessionCommand };
}

module.exports = { createBridgeSessionCommands };
