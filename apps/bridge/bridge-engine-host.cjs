// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
const path = require('node:path');
const { deployPath } = require('../../core/config/deploy-root.js');

function createBridgeEngine({ config, env, WORKDIR, readState, SESSION_FILE, writeState, PRIVATE_USERS, sendMessage,
  onThoughtDelivery = () => {}, reconcileSettledEngineAcks, isDraining, checkpointWriter = false }) {
  const ENGINE_MODE = config.engineMode || 'inprocess';
  let engine;
  switch (ENGINE_MODE) {
    case 'inprocess': {
      const { createEngineCore } = require('../engine/engine-core.js');
      engine = createEngineCore({
        config,
        env,
        workdir: WORKDIR,
        acpSessionId: readState(SESSION_FILE) || null,
        onAcpReady: (sessionId) => {
          writeState(SESSION_FILE, sessionId);
          console.log(`[acp] ready｜session ${sessionId}`);
        },
        onAcpFatal: (reason) => {
          console.error(`[acp] 进入致命状态，停止自动重连`);
          const targetUserId = [...PRIVATE_USERS][0];
          sendMessage(
            targetUserId,
            requirePersonaSection('ui').acpBackendFatal(requirePersonaSection('names'), '后端不可用'),
          ).catch((error) => console.error('发送致命状态通知失败:', diagnosticError(error)));
        },
        notify: (text) => sendMessage([...PRIVATE_USERS][0], text, null, { retryTransport: false }),
        onThoughtDelivery,
        log: console.log,
      });
      break;
    }
    case 'daemon': {
      // 懒加载：仅在 daemon 模式加载引擎客户端。
      const { createAgentEngineClient } = require('../../core/session/agent-engine-client.js');
      const { createDeliveryCheckpoint } = require('../../core/session/agent-delivery-checkpoint.cjs');
      const { CHECKPOINT_FILE } = require('../../core/session/agent-delivery-checkpoint-file.cjs');
      let reconcileQueued = false;
      engine = createAgentEngineClient({
        socketPath: deployPath(runtimeName('engineSocketFile')),
        source: 'telegram',
        // 20s 而不是默认 5s：daemon 和 bridge 可能被同一批 launchd RunAtLoad 同时
        // 拉起，daemon 加载人格文件/断路器状态需要一点时间，不能让 bridge 这边等
        // 太急就永久放弃首次连接，启动顺序不固定
        connectTimeoutMs: 20000,
        // daemon 自己没有 Telegram token 发不了消息，断路器跳闸这类通知会从这里
        // 转发过来，由 bridge（真正握着 token 的一方）自己 sendMessage——跟
        // inprocess 分支下面那句 notify 做的是同一件事，只是路径换了一道
        deliveryCheckpoint: createDeliveryCheckpoint({
          file: deployPath(CHECKPOINT_FILE),
          uniqueWriter: checkpointWriter,
          eventLog: deployPath(runtimeName('terminalEventsFile')),
          onNotify: (text, signal) => {
            if (!PRIVATE_USERS.size) return false;
            // 检查点控制补发时刻，未知回执转人工，传输层不快速重发。
            return sendMessage([...PRIVATE_USERS][0], text, null, {
              retryTransport: false, requireMessageReceipt: true, trackDelivery: false, signal,
            });
          },
          log: console.log,
        }),
        onReconnect: () => {
          if (reconcileQueued) return;
          reconcileQueued = true;
          engine.ready.then(reconcileSettledEngineAcks).catch(() => {}).finally(() => { reconcileQueued = false; });
        },
        onThoughtDelivery,
        log: console.log,
      });
      break;
    }
    default:
      throw new Error(`未知 engineMode: ${ENGINE_MODE}（合法值：inprocess / daemon）`);
  }
  // BACKEND_MODE 是"用哪个模型后端"（agy/openrouter/acp-diagnostic），engineMode 是
  // "引擎跑在哪"（进程内/独立daemon）——两件事互相独立，不能用 engine.mode 代替：
  // daemon 客户端的 mode 是 'daemon-client'，跟 agy/openrouter 判断完全对不上号
  const BACKEND_MODE = config.backendMode || 'agy';

  // 首次连接超时后退出，是否自动重启由托管配置决定。
  engine.ready.catch((error) => {
    console.error(`引擎未能就绪（${diagnosticError(error)}）。手动运行时请先启动引擎再启动桥，托管运行时请检查服务日志和重启策略。`);
    if (!isDraining()) process.exit(1);
  });
  // 上一只桥停的时候把引擎切进了维护态；只重启桥时引擎没退，原来没人把它切回来，
  // 心跳从此不醒。新桥连上引擎就解除一次（引擎自己正在停时什么都不做）。
  if (engine.mode === 'daemon-client' && typeof engine.endMaintenance === 'function') {
    engine.ready.then(() => { reconcileSettledEngineAcks(); }).catch(() => {});
    engine.ready.then(() => {
      if (isDraining()) return null;
      const owner = [...PRIVATE_USERS][0];
      return engine.endMaintenance({ source: 'telegram', trustZone: 'dm', senderId: owner, chatId: owner, senderIsBot: false })
        .then((result) => { if (result?.resumed) console.log('[maintenance] 引擎还停在上一只桥留下的维护态，已解除'); });
    }).catch((error) => console.error(`[maintenance] 解除引擎维护态没做成：${diagnosticError(error)}`));
  }
  return { engine, BACKEND_MODE, ENGINE_MODE };
}
module.exports = { createBridgeEngine };
