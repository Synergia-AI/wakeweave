// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
const { summarizeAllowlist } = require('../../../core/contracts/telegram-log-redact.cjs');
const { setImmediate: yieldToIO } = require('node:timers/promises');

const { createPollWatchdog } = require('./poll-watchdog.js');
const { deployPath } = require('../../../core/config/deploy-root.js');
const { ensureAgentCommandMenu } = require('./telegram-command-contract.js');
const { telegramErrorDiagnostics } = require('../../../core/durable/telegram-error-diagnostics.js');
const { getTelegramMessageText, hasTelegramImages, hasTelegramFiles } = require('../media/image-utils.cjs');
const { rejectUnauthorizedPrivateMessage, readTelegramMessageEnvelope } = require('./private-message-admission.cjs');

function rejectBeforeInbox(update, privateUsers) {
  const msg = update.message;
  // 只提前判定信封明确的普通私聊。其他入口以及形状无法确定的更新走原路径。
  return msg?.chat?.type === 'private' && Number.isSafeInteger(msg.from?.id) && msg.from.id > 0
    && Number.isSafeInteger(update.update_id) && update.update_id >= 0
    && Object.keys(update).every(key => key === 'update_id' || key === 'message')
    && msg.migrate_to_chat_id == null && msg.migrate_from_chat_id == null
    && rejectUnauthorizedPrivateMessage(msg, privateUsers, messageHasRoutableContent);
}

function messageHasRoutableContent(msg) {
  try {
    const text = getTelegramMessageText(msg);
    const images = hasTelegramImages(msg);
    const files = hasTelegramFiles(msg);
    if (!text && !images && !files) return false;
    readTelegramMessageEnvelope(msg, text);
    return true;
  } catch (_) { return false; } // 解析不确定时保留原收件及重试行为。
}

function logAcceptedMessage(message) {
  if (!Number.isSafeInteger(message?.date) || message.date <= 0) return;
  const at = Date.now();
  console.log(`[telegram-intake] atMs=${at} delayMs=${at - message.date * 1000}`);
}

function createTelegramPoller({
  host: { acquireSingleInstanceLock, capLogFile, maintenanceTimer, bridgeWork, isDraining, sleep, firstEngineReady },
  position: { initialOffset, writeState, OFFSET_FILE, onReceiving, publishIdentity },
  telegram: { tg, TELEGRAM_API_BASE, config, WORKDIR, PRIVATE_USERS, ALLOWED_GROUPS },
  intake: { inbox, ownerEditIntake, updateStorage, replayPendingUpdates, durableDispatcher, isGroupChatUpdate,
    applyInflightBackpressure, ingestGroupUpdate, isDeliveryRecoveryUpdate, processDurableUpdate },
  callbacks: { handleReaction, drawingPort, answerDrawingCallback, handleDeliveryReviewCallback, handleAgyModelCallback, handleModelCallback },
  room: { coordWiring, groupFlow, observeGroupMigration, retryMigrationNotifications, retryFlowAcknowledgements },
  heartbeat: { startHeartbeatOutboxPeek, heartbeatOutbox, heartbeatOwnerDrain, heartbeatBridgeJournal, observeHeartbeatMessage },
}) {
  let offset = initialOffset;
  let receiving = false;
  function setReceiving(value) {
    if (receiving === value) return;
    receiving = value;
    console.log(value ? '[telegram] 已开始收信' : '[telegram] 收信中断，等待重试');
    onReceiving?.(value);
  }

  async function poll() {
    acquireSingleInstanceLock();
    capLogFile(deployPath('bridge.log'));
    capLogFile(deployPath('bridge.err.log'));
    // 启动裁一次不够：进程一跑数周，10MB 上限期间根本不会再被检查。低频巡检即可。
    const logCapTimer = maintenanceTimer(() => {
      capLogFile(deployPath('bridge.log'));
      capLogFile(deployPath('bridge.err.log'));
    }, 6 * 60 * 60 * 1000, true);
    logCapTimer.unref();
    inbox.compactIfNeeded();
    // 启动首个请求也可能遇到连接重置。先在进程内重试，避免立即退出等待服务管理器拉起。
    // 现在进程内隔 2 秒重试，最多 5 次；每次失败把底层错误码记下来。
    let me = null;
    for (let attempt = 1; ; attempt++) {
      try {
        me = await tg('getMe', {});
        break;
      } catch (error) {
        console.error(`[startup] getMe 第 ${attempt} 次失败：${diagnosticError(error)}${require('./telegram-dispatcher').transportCause(error)}`);
        if (attempt >= 5) throw error;
        await sleep(2000);
      }
    }
    if (!me.ok) throw new Error('getMe 失败，请核对连接与授权');
    const botId = String(me.result.id);
    const botUsername = String(me.result.username || '');
    publishIdentity(botId, botUsername);
    console.log(`${runtimeName('agentDisplay')} Telegram 桥已启动｜等待轮询确认｜@${botUsername} (${botId})｜模型 ${config.model || '默认'}｜目录 ${WORKDIR}｜私聊白名单 ${summarizeAllowlist(PRIVATE_USERS)}｜群白名单 ${config.groupsEnabled === false ? '（关闭）' : summarizeAllowlist(ALLOWED_GROUPS.keys())}｜offset ${offset}｜接口 ${TELEGRAM_API_BASE}`);
    await ensureAgentCommandMenu(tg).catch((error) => {
      console.error(`[commands] Telegram 命令菜单检查或修复失败，文字命令路由仍继续可用：${diagnosticError(error)}`);
    });
    if (coordWiring.mode === 'local') {
      console.log(`[coord] 未配置跨机协调服务，已启用单机本地群流、限速与迁群模式 host=${coordWiring.client.host}`);
    } else {
      try {
        const health = await coordWiring.client.health();
        await groupFlow.refresh();
        console.log(`跨机协调就绪 schema=${health.schema} host=${coordWiring.client.host} flowRevision=${health.flowRevision}`);
      } catch (error) {
        console.error(`跨机协调启动检查失败：${error.code || error.name}；/flow 写入、回执与受限群发送保持 fail-closed，/flow 读用最后已知缓存`);
      }
    }
    if (isDraining()) return;
    groupFlow.start();
    // 已挂起的群批重放不能阻塞接收新消息。重放转到后台，同一聊天仍交给有序重试，重试和重放都按聊天单飞。
    ownerEditIntake.resume();
    replayPendingUpdates()
      .catch((error) => console.error(`[spool] 启动重放出错（没收尾的仍在收件档，retry loop 会接着处理）：${diagnosticError(error)}`));
    durableDispatcher.start();
    if (isDraining()) return;
    void retryMigrationNotifications();
    void retryFlowAcknowledgements();
    const commandMenuTimer = maintenanceTimer(() => {
      return ensureAgentCommandMenu(tg).catch((error) => {
        console.error(`[commands] 定时检查失败：${diagnosticError(error)}`);
      });
    }, 15 * 60 * 1000, true);
    commandMenuTimer.unref();
    if (config.heartbeatEnabled === true) startHeartbeatOutboxPeek();
    const watchdog = createPollWatchdog();
    let sliceStart;
    while (!isDraining()) {
      // Include lazy journal/outbox construction in the isolated promise boundary.
      if (config.heartbeatEnabled === true) {
        void bridgeWork.track(Promise.resolve().then(() => heartbeatOutbox().pump()))
          .catch(error => console.error(`[heartbeat-outbox] ${error.code || error.name}`));
        void heartbeatOwnerDrain.pump();
      }
      void retryMigrationNotifications();
      void retryFlowAcknowledgements();
      let pollPhase = 'getUpdates';
      const pollStartedAt = performance.now();
      try {
        const data = await tg('getUpdates', {
          offset,
          timeout: 30,
          // message_reaction 必须显式列出，Telegram 默认不投递它。
          // 用户点表情即可触发放行，无需发一条消息打断聊天。
          allowed_updates: ['message', 'edited_message', 'callback_query', 'message_reaction'],
        });
        if (!Array.isArray(data?.result)) throw new Error('getUpdates 未返回更新列表');
        // 首次握手要异步读写多份检查点文件，慢盘逐条让出仍可能耗尽期限。
        // 只等启动时的就绪信号，后续重连仍按原流程收件。
        if (firstEngineReady && data.result.length && !isDraining()) {
          await firstEngineReady;
          firstEngineReady = null;
        }
        if (!isDraining()) setReceiving(true);
        pollPhase = 'intake';
        let spoolFailed = false;
        if (data.result) {
          for (const upd of data.result) {
            // 连续同步写盘时，已兑现的 Promise 不会让握手读到状态帧。
            // 只在两条更新之间让出事件循环，跨页计时，醒来后重新检查排空。
            sliceStart ??= performance.now();
            if (performance.now() - sliceStart >= 32) {
              await yieldToIO();
              sliceStart = performance.now();
            }
            if (isDraining()) break;
            let heartbeatIngress = null;
            if (config.heartbeatEnabled === true) {
              // Original input and first observation share the existing inbox commit.
              // A broken heartbeat-only projection cannot stop ordinary intake.
              heartbeatIngress = require('../../../heartbeat/policy/heartbeat-ingress').acceptHeartbeatOwnerUpdate({ update: upd,
                ownerIds: [...PRIVATE_USERS], inbox, store: heartbeatBridgeJournal, botId, botUsername,
                onError: code => console.error(`[heartbeat-ingress] ${code}`) });
              if (heartbeatIngress.accepted) logAcceptedMessage(upd.message);
              void heartbeatOwnerDrain.pump();
              try { observeHeartbeatMessage(upd); }
              catch (error) { console.error(`[heartbeat-impulse] ${diagnosticError(error)}`); }
            }
            // 群升级检测：普通群升 supergroup 时 chat.id 会变，旧 ID 从此收不到
            // 消息、而白名单还是旧的 —— 表现就是"它突然不理我了"。只记账并通知，
            // **不自动改配置**：白名单是安全边界，得由主人确认后跑迁移脚本。
            // 未取得本地登记凭据或远端确认，异常必须中止本批，不能越过该游标。
            await observeGroupMigration(upd);
            // The intent append is synchronous; model/rewind/TG waits never hold up poll.
            if (upd.edited_message) {
              const m = upd.edited_message;
              if (m.chat?.type === 'private' && PRIVATE_USERS.has(String(m.from?.id)) && (getTelegramMessageText(m) || hasTelegramImages(m) || hasTelegramFiles(m))) {
                const batch = inbox.followUpBatchForMessage(m.chat.id, m.message_id) || inbox.mediaAlbumForMessage(m.chat.id, m.message_id);
                const parent = inbox.pendingMessage(m.chat.id, m.message_id, { includeInflight: true, headerOnly: true });
                ownerEditIntake.accept(upd, `${m.chat.id}:${batch?.primaryUpdateId ?? 'msg-' + m.message_id}`, parent?.updateId ?? null);
              }
              const nextEditOffset = upd.update_id + 1;
              writeState(OFFSET_FILE, nextEditOffset);
              offset = nextEditOffset;
              continue;
            }
            // callback_query 与消息编辑走同一轻量路径：
            // owner-only、低频、纯操作面板，不进 durable inbox——重放一次点击没有
            // 意义（状态已经变了），而且 Telegram 的 callback 本身有 ~15 分钟时效。
            // 表情：owner 点一下就把连发计数清零（见 handleReaction）。同样走轻量
            // 路径，不进 durable inbox —— 重放一个旧表情没有意义。
            if (upd.message_reaction) {
              try { handleReaction(upd); } catch (error) {
                console.error(`处理表情失败 update=${upd.update_id}: ${diagnosticError(error)}`);
              }
              const nextRxOffset = upd.update_id + 1;
              writeState(OFFSET_FILE, nextRxOffset);
              offset = nextRxOffset;
              continue;
            }
            if (upd.callback_query) {
              if (drawingPort && String(upd.callback_query.data || '').startsWith('pic:')) {
                // The decision is durable before advancing Telegram's offset.
                // 画图服务出错或不回话时，这一下按钮如实回主人、照样推进 offset，不再卡住后面所有收件。
                await answerDrawingCallback(upd.callback_query, upd.update_id);
                const next=upd.update_id+1; writeState(OFFSET_FILE,next); offset=next; continue;
              }
              updateStorage.run({}, () => handleDeliveryReviewCallback(upd.callback_query, upd.update_id))
                .then((handled) => (handled ? true : handleAgyModelCallback(upd.callback_query)))
                .then((handled) => (handled ? true : handleModelCallback(upd.callback_query))).catch((error) => {
                console.error(`处理按钮回调失败 update=${upd.update_id}: ${diagnosticError(error)}`);
              });
              const nextCbOffset = upd.update_id + 1;
              writeState(OFFSET_FILE, nextCbOffset);
              offset = nextCbOffset;
              continue;
            }
            if (!heartbeatIngress?.recorded && rejectBeforeInbox(upd, PRIVATE_USERS)) {
              const next = upd.update_id + 1;
              writeState(OFFSET_FILE, next);
              offset = next;
              continue;
            }
            // 完整 update 先进入 durable inbox；只有落盘成功后才推进 Telegram offset。
            // 进程若在业务处理期间崩溃，下一次启动会从 inbox 重放，不依赖 Telegram 再投递。
            let accepted;
            try { accepted = heartbeatIngress?.recorded ? heartbeatIngress.accepted : inbox.receive(upd); } catch (error) {
              setReceiving(false);
              spoolFailed = true;
              console.error(`[spool] update ${upd.update_id} 落盘失败，不推进 offset，本批中断：${diagnosticError(error)}`);
              watchdog.recordFailure();
              if (!isDraining() && watchdog.shouldGiveUp()) {
                console.error('[watchdog] 收件账连续/持续写入失败达到阈值，主动退出交给服务管理器重启');
                process.exit(1);
              }
              await sleep(2000);
              break;
            }
            if (accepted && !heartbeatIngress?.recorded) logAcceptedMessage(upd.message);
            const nextOffset = upd.update_id + 1;
            writeState(OFFSET_FILE, nextOffset);
            offset = nextOffset;
            if (!accepted) continue;
            // 群消息走快路径：不受同群前序 update 阻塞，直接进 batcher 的 pending 攒批。
            // 生成的单飞由 batcher 的 state.processing 保证（见 ingestGroupUpdate 注释）。
            if (isGroupChatUpdate(upd)) {
              await applyInflightBackpressure();
              ingestGroupUpdate(upd);
              continue;
            }
            // 私聊维持原有严格串行：一问一答，前一轮没答完不开下一轮。
            if (!isDeliveryRecoveryUpdate(upd) && inbox.hasEarlierBlockedEntry(upd)) {
              console.log(`[spool] update ${upd.update_id} 前方同 chat 有未终结 update，留给有序 retry loop`);
              continue;
            }
            await applyInflightBackpressure();
            processDurableUpdate(upd);
          }
        }
        if (!spoolFailed) watchdog.recordSuccess();
      } catch (e) {
        setReceiving(false);
        console.error('poll 出错，2 秒后重试：', `${diagnosticError(e)}${require('./telegram-dispatcher').transportCause(e)}`);
        console.error('[telegram-transport]', JSON.stringify(telegramErrorDiagnostics(e, pollPhase === 'getUpdates' ? 'getUpdates' : 'unknown', { phase: pollPhase, elapsedMs: performance.now() - pollStartedAt })));
        if (pollPhase === 'getUpdates' && e?.telegramErrorCode === 409) {
          console.error('[telegram-conflict] 另一 poller 正持有同一 bot token（getUpdates 409），等待让位且不计入 watchdog 退出');
          await sleep(2000);
          continue;
        }
        watchdog.recordFailure();
        if (!isDraining() && watchdog.shouldGiveUp()) {
          console.error('[watchdog] getUpdates 连续/持续失败达到阈值，桥已退出，请检查连接。手动运行时需重启桥，托管运行时请检查重启策略');
          process.exit(1);
        }
        await sleep(2000);
      }
    }
  }
  return poll;
}
module.exports = { createTelegramPoller };
