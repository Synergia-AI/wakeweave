// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { redactSensitiveText } = require('../../../safety/safety.cjs');

function createFlowCommands({ groupFlow, PRIVATE_USERS, sendMessage, groupFlowAck, lastFlowMessageIds, groupBotRuns, config,
  readDynamicGroups, ALLOWED_GROUPS, sendWithGroupRateLimit, tg, RATE_LIMITED_GROUPS, RATE_LIMIT_STATE_DIR, getBotId, clock = Date.now,
  isDraining = () => false, track = task => task }) {
  // /flow keeps one shared setting and a frozen, durable acknowledgement plan.
  // New-protocol consumers share its receipt; legacy /tmp markers are not receipts.
  function renderFlowAcknowledgementResult(result) {
        if (result.action === 'set') {
          const until = new Date(result.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
          const note = result.clamped ? `（你写的是 ${result.asked}，上限 ${result.maxLimit}，按 ${result.limit} 生效）` : '';
          return `续场模式：连发上限临时抬到 ${result.limit}${note}（${until} 自动恢复，或 /flow off 手动关）。${runtimeName('allMembersLabel')}都收到了。`;
        }
        if (result.action === 'clear') return result.had ? '续场模式已关，连发上限回到默认。' : '本来就没开着。';
        return result.limit ? `续场模式开着，上限 ${result.limit}。` : '续场模式没开，走默认上限。';
  }
  async function handleFlowCommand(rawText, chatId, fromId, isGroup, msg) {
    const command = groupFlow.parseFlowCommand(rawText);
    if (!command) return false;
    if (!PRIVATE_USERS.has(String(fromId))) return true;
    if (!isGroup) {
      await sendMessage(chatId, '请在需要续场的目标群里发送 /flow；私聊不会修改任何群的设置。');
      return true;
    }
    const prepared = await groupFlowAck.prepareFlowAcknowledgement({
      sourceChatId: chatId, sourceMessageId: msg.message_id, sourceDate: msg.date, sourceUserId: fromId,
      destinationChatId: chatId, command,
      renderResult: renderFlowAcknowledgementResult,
    });
    const result = prepared.result;
    if (prepared.status === 'stale' || result.reason === 'stale') return true;
    const sequence = Number(msg.message_id);
    // Shared duplicate still renews our counter once; replay/status/clear do not.
    if (command.action === 'set' && result.action === 'set'
        && Number.isSafeInteger(sequence) && sequence > (lastFlowMessageIds.get(String(chatId)) || 0)) {
      groupBotRuns.set(String(chatId), 0);
      lastFlowMessageIds.set(String(chatId), sequence);
    }
    // The durable update may complete now: the independent ACK recovery owns this
    // frozen plan, including a failed send or a known receipt awaiting disk repair.
    void track(groupFlowAck.deliverFlowAcknowledgement(prepared.key, flowAcknowledgementOptions()))
      .catch((error) => console.error(`[flow-ack] 回执仍待恢复：${error.code || error.name}`));
    return true;
  }
  function mayDeliverFlowAcknowledgement(job) {
    const chatId = String(job.destinationChatId);
    if (chatId !== String(job.sourceChatId) || config.groupsEnabled === false) return false;
    const dynamic = readDynamicGroups()[chatId];
    if (dynamic?.enabled === false) return false;
    const configured = ALLOWED_GROUPS.get(chatId);
    return configured ? (configured.enabled !== false || Boolean(dynamic)) : Boolean(dynamic);
  }
  async function sendFlowAcknowledgementOnce(job) {
    // Single HTTP attempt; shared ACK helper owns network retry and real receipt.
    // Preserve group throttling and redaction without this bridge's update-key ACK.
    const params = { chat_id: job.destinationChatId, text: redactSensitiveText(job.text) };
    if (job.destinationThreadId != null) params.message_thread_id = job.destinationThreadId;
    const result = await sendWithGroupRateLimit(job.destinationChatId, () => tg('sendMessage', params, null, false, { retryTransport: false, requireMessageReceipt: true }), {
      log: console.log,
      shouldSend: () => !isDraining() && mayDeliverFlowAcknowledgement(job),
      rateLimitedGroupIds: [...RATE_LIMITED_GROUPS],
      ...(RATE_LIMIT_STATE_DIR ? { stateDir: RATE_LIMIT_STATE_DIR } : {}),
    });
    return result?.skipped ? { skipped: true } : result?.result;
  }
  function flowAcknowledgementOptions() {
    return { isDraining, actorId: String(getBotId()), sendOnce: sendFlowAcknowledgementOnce,
      mayDeliver: mayDeliverFlowAcknowledgement, renderResult: renderFlowAcknowledgementResult, log: console.log };
  }


  const FLOW_ACK_RECOVERY_INTERVAL_MS = 60000;
  let flowAckRecoveryTask = null;
  let nextFlowAckRecoveryAt = 0;
  function retryFlowAcknowledgements() {
    if (flowAckRecoveryTask) return flowAckRecoveryTask;
    if (clock() < nextFlowAckRecoveryAt) return Promise.resolve();
    const task = Promise.resolve().then(() =>
      groupFlowAck.recoverPendingFlowAcknowledgements(flowAcknowledgementOptions()))
      .catch((error) => console.error(`[flow-ack] 恢复失败：${error.code || error.name}`))
      .finally(() => {
        nextFlowAckRecoveryAt = clock() + FLOW_ACK_RECOVERY_INTERVAL_MS;
        if (flowAckRecoveryTask === task) flowAckRecoveryTask = null;
      });
    flowAckRecoveryTask = task;
    return track(task);
  }

  // Pending migration notices are durable before poll advances the offset. Their
  // network delivery runs separately so a failed owner DM cannot stall intake.
  return { handleFlowCommand, retryFlowAcknowledgements };
}
module.exports = { createFlowCommands };
