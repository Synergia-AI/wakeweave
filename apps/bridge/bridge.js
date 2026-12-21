#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName, agentCommand } = require('../../core/contracts/runtime-identity.cjs');
/*
 * 角色私聊桥 —— 把 Telegram 私信接到 gemini CLI（带全局 GEMINI.md 人格）
 * 零依赖：只用 Node 内置 fetch / child_process / fs
 *
 * 用法：
 *   node bridge.js              启动，盯着 Telegram 私信
 * node bridge.js --test "话" 只调一次角色，验证核心（不碰 Telegram）
 */
const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
try {
  require('../shared/install-agent-deploy-profile.js');
  require('../shared/install-agent-persona-pack.js');
} catch (error) {
  if (require.main !== module) throw error;
  return require('../shared/startup-error.cjs').reportStartupError('桥', error);
}

function startBridge() {
const fs = require('node:fs');
const path = require('node:path');
// 部署根（配置、.env、状态文件所在目录）只在这里取一次，下面交给各工厂的 directory 都是它；规则见 deploy-root.js。
const { deployRoot, sharedPath, sharedSelection } = require('../../core/config/deploy-root.js');
const DEPLOY_ROOT = deployRoot();
// 尽早安装：这之后的所有 console 输出都带 ISO UTC 时间戳，排障不用再靠
// 文件 mtime 猜时间（见 log-stamp.js 的说明）。
require('../shared/log-stamp.js').installLogTimestamps();
console.log(`[shared] 来源 ${sharedSelection().source}`);
const { redactSensitiveText } = require('../../safety/safety.cjs');
const { writeAtomic } = require('../../core/durable/durable-inbox.js');
const { followUpPiece } = require('../../channels/telegram/transport/telegram-album-batcher.js');
// 群流、回执、迁群、群限速和停机控制都走跨机协调层（shared/coord）。
// 不同部署主机无法代理彼此的本机文件，因此桥入口不再直接引用单机实现。
const { createAgentCoordWiring } = require('./coord-wiring.js');
const { buildMessageTextWithAttachments, downloadTelegramFiles: downloadTelegramFilesRaw, downloadTelegramImages: downloadTelegramImagesRaw, getTelegramMessageText, hasTelegramFiles, hasTelegramImages, setTelegramApiBase } = require('../../channels/telegram/media/image-utils.cjs');
const { createDrawingRegistration } = require('../../tools/drawing/bridge-drawing-registration.cjs');
const { isNonConversationalBotMessage } = require('../../channels/telegram/group/group-batcher.cjs');
const { createAgyModelHandlers } = require('../../channels/telegram/commands/agy-model-menu.js');
const { createTelegramTransport } = require('../../channels/telegram/transport/bridge-telegram-transport.cjs');
const { createOutboundMessages, splitTelegramText } = require('../../channels/telegram/transport/bridge-outbound-messages.cjs');
const { createModelCommands } = require('../../channels/telegram/commands/bridge-model-commands.cjs');
const { createModelSettingsFile } = require('../../channels/telegram/commands/bridge-model-settings.cjs');
const { createBackendCommand } = require('../../channels/telegram/commands/bridge-backend-command.cjs');
const { createThoughtCommand } = require('../../channels/telegram/commands/bridge-thought-command.cjs');
const { createThoughtBubbleSender, DEFAULT_LEDGER_FILE_NAME: THOUGHT_LEDGER_FILE } = require('../../channels/telegram/transport/thought-bubble-sender.cjs');
const { createBridgeHeartbeat, isHeartbeatGroupOpen, createHeartbeatExperienceDelivery } = require('./bridge-heartbeat-runtime.cjs');

const lifecycle = require('./bridge-lifecycle.cjs').createBridgeLifecycle();
const { bridgeWork, maintenanceTimer } = lifecycle;

process.umask(0o077);

const { readBridgeConfiguration } = require('../../core/config/bridge-config.cjs');
const { DeploymentConfigError } = require('../../core/config/deployment-json.cjs');
let settings;
try {
  settings = readBridgeConfiguration(DEPLOY_ROOT);
} catch (error) {
  if (!(error instanceof DeploymentConfigError) && error.code !== 'MISSING_ENV') throw error;
  console.error(error.message);
  process.exitCode = 1;
  return;
}
const { env, config, TOKEN, PRIVATE_USERS, ALLOWED_GROUPS, FAMILY_GROUPS, groupPresenceFor, OWNER_WORK_EXCLUDED_GROUPS,
    NO_REPLY_GROUPS, RATE_LIMITED_GROUPS, RATE_LIMIT_STATE_DIR, WORKDIR } = settings;
const coordWiring = createAgentCoordWiring({ bridgeDir: DEPLOY_ROOT, log: console.log, actorId: () => `${runtimeName('agentKey')}:${botId || process.pid}` });
const groupFlow = coordWiring.flow;
const botLimits = require('../../channels/telegram/group/bot-limits.cjs').createBotLimits({ person: runtimeName('agentKey'), log: console.log });
// 共用的关怀判断读不到配置时回退到未触发，避免缺配置阻止桥启动。
const care = require('../../memory/context/owner-care.cjs');
// 群聊唤醒仅覆盖 humanFirstWakeGroupIds 指定的群，逻辑在 group-wake.js。
const groupWake = require('../../channels/telegram/group/group-wake.js').createGroupWake({
  groupIds: config.humanFirstWakeGroupIds || [],
  windowMs: config.botWakeWindowMs ?? 5000,
  log: console.log,
});
// 原物区与第一眼快照共用 group-carry.js。
const groupCarry = require('../../channels/telegram/group/group-carry.js').createGroupCarry({
  file: path.join(DEPLOY_ROOT, 'group-carry-state.json'),
  log: console.log,
});
const groupFlowAck = coordWiring.flowAcknowledgements;
const groupMigration = coordWiring.migrations;
const sendWithGroupRateLimit = coordWiring.sendWithGroupRateLimit;
// Telegram 接口地址看 .env 的 TELEGRAM_API_BASE（自架 Bot API 服务器用），没写就是官方；见 telegram-api-base.cjs。
const TELEGRAM_API_BASE = setTelegramApiBase(env.TELEGRAM_API_BASE);
// 与向导同一格式，仅提示，不改变 getMe 次数或自建服务兼容性。
if (TOKEN && !/^\d+:[a-zA-Z0-9_-]+$/u.test(TOKEN)) {
  console.error('部署根 .env（Docker 卷内 /data 目录下的 .env）的 BOT_TOKEN 格式异常。请从 BotFather 复制完整令牌，包括冒号和两侧内容。');
}
const API = `${TELEGRAM_API_BASE}/bot${TOKEN}`;
let tg = createTelegramTransport({
  api: API,
  isPrivateChat: chatId => PRIVATE_USERS.has(chatId),
  checkLegacyUpload: bytes => drawingRegistration.checkLegacyUpload(bytes),
});
// 整条回复恰好为贴纸标记时按配置发送实际贴纸。贴纸配置缺失时原样发标记，让桥照常启动。
let stickerMarker = null;
try { stickerMarker = require(sharedPath('telegram-stickers', 'sticker-marker.cjs')); }
catch (error) { console.log(`[sticker] 贴纸模块没装上，标记会按原文发：${diagnosticError(error)}`); }
const resolveSticker = stickerMarker?.createStickerResolver({
  fetchSet: async (name) => (await tg('getStickerSet', { name })).result,
});
const { createBridgeLocalState, StartPositionError } = require('./bridge-local-state.cjs');
let localState;
try {
  localState = createBridgeLocalState({ startup: true, directory: DEPLOY_ROOT, config, TOKEN, PRIVATE_USERS, WORKDIR });
} catch (error) {
  if (!(error instanceof StartPositionError)) throw error;
  console.error(`桥启动失败，部署目录 ${DEPLOY_ROOT} 的 ${error.message}。`);
  process.exitCode = 1;
  return;
}
const { initialOffset: offset, OFFSET_FILE, DYNAMIC_GROUPS_FILE, inbox, updateStorage, IMAGE_CACHE_DIR, FILE_CACHE_DIR,
    SESSION_FILE, GROUP_REPLY_DELIVERY_UNKNOWN_RETRY_AFTER_MS, PRIVATE_CHUNK_DELIVERY_UNKNOWN_RETRY_AFTER_MS,
    acquireSingleInstanceLock, releaseSingleInstanceLock, capLogFile } = localState;
const attachmentBudget = require('./bridge-media-cache.cjs').createBridgeMediaCache({
  inbox, imageDir: IMAGE_CACHE_DIR, fileDir: FILE_CACHE_DIR,
});
const downloadTelegramFiles = (msg, options) => downloadTelegramFilesRaw(msg, { ...options, attachmentBudget });
const { createGroupRegistry, createGroupGateCommand } = require('../../channels/telegram/group/bridge-dynamic-groups.cjs');
const groupRegistry = createGroupRegistry(DYNAMIC_GROUPS_FILE, ALLOWED_GROUPS);
const { readDynamicGroups, groupTitleFor } = groupRegistry;
const handleGateCommand = createGroupGateCommand({ PRIVATE_USERS, ALLOWED_GROUPS, ...groupRegistry, sendMessage: (...args) => sendMessage(...args) });
const { buildEngineRequestContext, telegramSemanticMessages } = require('../../channels/telegram/transport/bridge-telegram-context.cjs').createTelegramContext({
  FAMILY_GROUPS, PRIVATE_USERS, getBotId: () => botId,
});
const { handleRewindCommand, handleSessionCommand } = require('../../channels/telegram/commands/bridge-session-commands.cjs').createBridgeSessionCommands({
  PRIVATE_USERS, inbox, updateStorage, getEngine: () => engine, getBackendMode: () => BACKEND_MODE,
  sendMessage: (...args) => sendMessage(...args), buildEngineRequestContext,
  processPrivateMessage: (...args) => processPrivateMessage(...args), telegramSemanticMessages,
});
let receiving = false;
const { handleAdminCommand, handleStateCommand } = require('../../channels/telegram/commands/bridge-admin-commands.cjs').createBridgeAdminCommands({
  isReceiving: () => receiving,
  directory: DEPLOY_ROOT, PRIVATE_USERS, config, env, getEngineMode: () => ENGINE_MODE, getBackendMode: () => BACKEND_MODE,
  getEngine: () => engine, sendMessage: (...args) => sendMessage(...args),
});
// 群消息编号见证：群回复送达说不清被扣下时，桥靠它核实那条有没有进群（收件在 poll 循环、自己的回执在 tg 外层登记）。
const groupWitness = require('../../channels/telegram/group/group-message-witness.cjs').createGroupMessageWitness();
// 返回 true = 已作为管理指令处理
const deliveryReview = require('./bridge-delivery-review.cjs').createBridgeDeliveryReview({
  directory: DEPLOY_ROOT, inbox, config, DYNAMIC_GROUPS_FILE, PRIVATE_USERS, getEngine: () => engine,
  isDraining: () => lifecycle.isDraining(), maintenanceTimer, scheduleSnapshot: () => writeDeliveryReviewSnapshot(),
  heartbeatBridgeJournal: (...args) => heartbeatBridgeJournal(...args), sendMessage: (...args) => sendMessage(...args),
  tg: (...args) => tg(...args), splitTelegramText, sendPublicationDocument: (...args) => sendPublicationDocument(...args),
  groupWitness, isGroupMuted: id => groupBatcher.getState(id).muted,
});
const { isDeliveryRecoveryUpdate, handleDeliveryReviewCommand, offerUnconfirmedDm, offerHeldGroupReply } = deliveryReview;
let { handleDeliveryReviewCallback, writeDeliveryReviewSnapshot } = deliveryReview;

// ---------- Rewind（用户需求：私聊撤回重答） ----------
// 两个入口共用同一个引擎方法 engine.rewindLastTurn：
// 撤回重答命令 —— 无条件撤最后一轮，用同一句话重新问一次（换个说法再答）
//   编辑私聊消息（见 poll 循环里的 handleEditedMessage）—— 只有编辑的是"最后
//   一轮的来源消息"才撤，用编辑后的新文本重新问
// V1 只支持私聊、只支持撤"最新的那一轮"——群聊走批处理没有单条 sourceMessageId
// 可对应；撤更早的轮次要牵扯它之后的内容算不算数，是更大的"对话分支"设计，
// 这次不做。已经被折叠进摘要的轮次天然撤不了，engine 会如实回报 found:false。

const modelCommands = createModelCommands({
  config, privateUsers: PRIVATE_USERS, getEngine: () => engine,
  tg: (...args) => tg(...args), sendMessage: (...args) => sendMessage(...args),
  buildEngineRequestContext,
  settings: createModelSettingsFile(path.join(DEPLOY_ROOT, 'config.json'), config.modelPresets || {}),
});
const { handleModelCommand } = modelCommands;
let { handleModelCallback } = modelCommands;
const handleBackendCommand = createBackendCommand({
  privateUsers: PRIVATE_USERS, getEngine: () => engine, buildEngineRequestContext,
  sendMessage: (...args) => sendMessage(...args),
  sendPanel: (...args) => agyModelHandlers.sendPanel(...args),
});
const handleThoughtCommand = createThoughtCommand({
  privateUsers: PRIVATE_USERS, getEngine: () => engine, buildEngineRequestContext,
  sendMessage: (...args) => sendMessage(...args),
});

// /model：agy 出字时的「模型＋档位」按钮（agy-model-menu.js）。依赖都用惰性包装：
// tg / sendMessage 在文件末尾会被 bridgeWork.track 重新包一层，engine 要等启动后才有。
const agyModelHandlers = createAgyModelHandlers({
  engine: {
    describeModels: (...args) => engine.describeModels(...args),
    setAgyModel: (...args) => engine.setAgyModel(...args),
    setMainBackend: (...args) => engine.setMainBackend(...args),
    setAgyAccount: (...args) => engine.setAgyAccount(...args), // 号池：面板「号」那一行手动换号
    // 号池：面板「刷新额度」；旧引擎没有就报错给人类看
    refreshAgyUsage: (...args) => {
      if (typeof engine.refreshAgyUsage !== 'function') throw new Error('当前引擎不支持查额度');
      return engine.refreshAgyUsage(...args);
    },
    // 心跳 / 群聊车道各自选 API 或 CLI：setLaneBackend(lane, owner, requestContext)；旧引擎没有就报错给人类看
    setLaneBackend: (...args) => {
      if (typeof engine.setLaneBackend !== 'function') throw new Error('当前引擎不支持分车道切换');
      return engine.setLaneBackend(...args);
    },
  },
  // 面板上「换 API 模型」按钮：打开原有的模型设置命令按钮菜单
  openApiModelMenu: (chatId, fromId) => handleModelCommand(`/${agentCommand('model')}`, chatId, fromId, true),
  tg: (...args) => tg(...args),
  sendMessage: (...args) => sendMessage(...args),
  privateUsers: PRIVATE_USERS,
  buildEngineRequestContext: (...args) => buildEngineRequestContext(...args),
});
const handleAgyModelCommand = (...args) => agyModelHandlers.handleAgyModelCommand(...args);
let handleAgyModelCallback = (...args) => agyModelHandlers.handleAgyModelCallback(...args);


const ownerEditHandlers = require('../../channels/telegram/transport/bridge-owner-edits.cjs').createOwnerEditHandlers({
  inbox, PRIVATE_USERS, TOKEN, IMAGE_CACHE_DIR, FILE_CACHE_DIR,
  downloadTelegramImages: (...args) => downloadTelegramImages(...args), downloadTelegramFiles,
  telegramSemanticMessages, updateStorage, processPrivateMessage: (...args) => processPrivateMessage(...args),
  getDispatcher: () => durableDispatcher, getEngine: () => engine, buildEngineRequestContext,
  sendMessage: (...args) => sendMessage(...args),
});
const { processEditedMedia } = ownerEditHandlers;
let { handleEditedMessage } = ownerEditHandlers;
const ownerEditIntake = require('../../channels/telegram/transport/owner-edit-intake').createOwnerEditIntake({
  inbox, run: handleEditedMessage, track: task => bridgeWork.track(task), log: message => console.warn(message),
});

const handleBridgeControlCommand = require('../../channels/telegram/commands/bridge-downtime-command.cjs').createDowntimeCommand({
  isOwner: id => PRIVATE_USERS.has(id), currentUpdateId: () => updateStorage.getStore()?.updateId,
  inbox, sendMessage: (...args) => sendMessage(...args), transport: coordWiring.controlTransport,
});

let botId = '';
let botUsername = '';
const { createGroupBotRunState, createBotLimitPolicy } = require('../../channels/telegram/group/group-bot-run-state.cjs');
const currentBotLimit = createBotLimitPolicy(groupFlow, botLimits);
const groupBotRuns = createGroupBotRunState({
  privateUsers: PRIVATE_USERS, groupWake, log: console.log,
  openingMarks: new Map([[requireDeploySection('telegram').heartOpeningSender, '💓'], [requireDeploySection('telegram').leafOpeningSender, '🍁']]),
});
const { handleReaction, isHeartbeatOpening, resetHeartbeatBotRun } = groupBotRuns;

const lastFlowMessageIds = new Map();
const failedGroupChats = new Map();

const flowCommands = require('../../channels/telegram/commands/bridge-flow-command.cjs').createFlowCommands({
  isDraining: () => lifecycle.isDraining(), track: task => bridgeWork.track(task),
  groupFlow, PRIVATE_USERS, sendMessage: (...args) => sendMessage(...args), groupFlowAck, lastFlowMessageIds,
  groupBotRuns, config, readDynamicGroups, ALLOWED_GROUPS, sendWithGroupRateLimit, tg: (...args) => tg(...args),
  RATE_LIMITED_GROUPS, RATE_LIMIT_STATE_DIR, getBotId: () => botId,
});
const { handleFlowCommand } = flowCommands;
let { retryFlowAcknowledgements } = flowCommands;
const groupContext = require('../../channels/telegram/group/bridge-group-context.cjs').createGroupContext({ directory: DEPLOY_ROOT, readState, writeState });
const { rememberGroupPassive, deltaGroupContext, advanceGroupContextCursor, confirmGroupContextCursor,
  rollbackGroupContextCursor } = groupContext;
const batchReplyIndexes = new WeakMap();
const batchPublicationPlans = new WeakMap();
const publicationGroupGuards = new Map();
// 默认在桥内持有引擎。daemon 模式通过套接字连接独立引擎，未知模式由装配入口报错。
const checkpointWriter = config.engineMode === 'daemon';
if (checkpointWriter) acquireSingleInstanceLock();
const thoughtBubbleSender = createThoughtBubbleSender({
  file: path.join(DEPLOY_ROOT, THOUGHT_LEDGER_FILE),
  privateUsers: PRIVATE_USERS,
  tg: (...args) => tg(...args),
  redact: redactSensitiveText,
  log: console.log,
});
let deliverThoughtBubble = (payload) => thoughtBubbleSender.deliver(payload);
const { engine, BACKEND_MODE, ENGINE_MODE } = require('./bridge-engine-host.cjs').createBridgeEngine({
  config, env, WORKDIR, readState, SESSION_FILE, writeState, PRIVATE_USERS, checkpointWriter, sendMessage: (...args) => sendMessage(...args),
  onThoughtDelivery: (payload) => deliverThoughtBubble(payload),
  reconcileSettledEngineAcks: (...args) => reconcileSettledEngineAcks(...args), isDraining: () => lifecycle.isDraining(),
});

function readState(filePath) {
  try { return fs.readFileSync(filePath, 'utf8').trim(); } catch (_) { return ''; }
}

function writeState(filePath, value) {
  writeAtomic(filePath, String(value));
}

const { askAgent, askEngineOrRecover, imagesToAcpParts } = require('./bridge-conversation.cjs').createBridgeConversation({
  engine, inbox, updateStorage, buildEngineRequestContext, BACKEND_MODE, IMAGE_CACHE_DIR,
});
// ---------- Telegram ----------
const drawingPort = require('../../tools/drawing/drawing-port.cjs').get(runtimeName('agentKey'));
// 自家贴纸包（菜单里登记过的）收到时附上菜单里的名字和样子。
const stickerMenuNote = require('../../channels/telegram/media/sticker-menu-note.cjs').createStickerMenuNote({
  loadMenus: () => stickerMarker?.loadStickerMenus?.() || [],
});
// Lottie（.tgs）动态贴纸按时间均匀取 16 帧拼一张：渲染器从部署侧共享目录接上，没有就只给第一帧（附件说明写明）。
const renderLottieSticker = require('./bridge-lottie-renderer.cjs').loadSharedLottieRenderer({ sharedSelection, log: console.log });
const drawingRegistration = createDrawingRegistration({
  drawingPort, directory: DEPLOY_ROOT,
  downloadTelegramImagesRaw: async (msg, options) => stickerMenuNote.annotate(msg,
    await downloadTelegramImagesRaw(msg, { ...options, attachmentBudget, renderLottieSticker })),
});
const { downloadTelegramImages } = drawingRegistration;
const drawingReviewWake = drawingPort ? require('../../tools/drawing/drawing-wake.cjs').dispatcher({
  port:drawingPort,engine,directory:path.join(DEPLOY_ROOT,'.drawing-review'),
  paused:()=>lifecycle.isDraining(),log:console.log,
}) : null;
const { answerDrawingCallback } = require('../../tools/drawing/bridge-drawing-delivery.cjs').createBridgeDrawingDelivery({
  drawingPort, reviewWake: drawingReviewWake, tg: (...args) => tg(...args),
  isGroupOpen: chatId => isHeartbeatGroupOpen(config, DYNAMIC_GROUPS_FILE, chatId),
  isDraining: () => lifecycle.isDraining(), sendWithGroupRateLimit,
  rateLimitedGroups: RATE_LIMITED_GROUPS, rateLimitStateDir: RATE_LIMIT_STATE_DIR,
});
const batchExperienceNotes = new WeakMap();  // 群批 → 这一轮他改的心跳账（送达后折叠发给用户）
let notifyHeartbeatExperience = createHeartbeatExperienceDelivery({
  directory: DEPLOY_ROOT, tg: (...args) => tg(...args), privateUsers: PRIVATE_USERS,
  redactSensitiveText, log: line => console.log(line),
});

const outboundMessages = createOutboundMessages({
  identity: require('../../channels/telegram/transport/bridge-outbound-identity.cjs').createOutboundIdentity({ updateStorage, inbox }),
  inbox, NO_REPLY_GROUPS, RATE_LIMITED_GROUPS, RATE_LIMIT_STATE_DIR, stickerMarker, resolveSticker,
  tg: (...args) => tg(...args), sendWithGroupRateLimit,
});
let { sendMessage } = outboundMessages;
const { sendPublicationDocument } = outboundMessages;

const { generateGroupReplies, notifyGroupFailure } = require('../../channels/telegram/group/bridge-group-generation.cjs').createGroupReplyGenerator({
  inbox, groupWake, currentBotLimit, readDynamicGroups, tg: (...args) => tg(...args), imagesToAcpParts,
  groupCarry, groupPresenceFor, askEngineOrRecover, buildEngineRequestContext, batchPublicationPlans,
  batchExperienceNotes, groupIngressHint: { finish: id => groupIngressHint.finish(id) }, failedGroupChats,
  sendMessage: (...args) => sendMessage(...args), IMAGE_CACHE_DIR, ALLOWED_GROUPS, BACKEND_MODE,
  PRIVATE_USERS, OWNER_WORK_EXCLUDED_GROUPS,
});

const groupDelivery = require('../../channels/telegram/group/bridge-group-delivery.cjs').createGroupDelivery({
  tg: (...args) => tg(...args), inbox, confirmGroupContextCursor,
  acknowledgeSettledEngineResult: (...args) => acknowledgeSettledEngineResult(...args),
  failedGroupChats, batchPublicationPlans, publicationGroupGuards,
  notifyHeartbeatExperience: (...args) => notifyHeartbeatExperience(...args),
  batchExperienceNotes, groupTitleFor, heartbeatForegroundOutbox: (...args) => heartbeatForegroundOutbox(...args), groupCarry,
  PRIVATE_USERS, sendMessage: (...args) => sendMessage(...args), GROUP_REPLY_DELIVERY_UNKNOWN_RETRY_AFTER_MS,
  offerHeldGroupReply,
});
const { sendGroupReaction, holdGroupUnknownBatch, sendGroupReply } = groupDelivery;
const groupBatcher = require('../../channels/telegram/group/bridge-group-queue.cjs').createGroupQueue({
  delivery: groupDelivery, config, inbox, generateGroupReplies, notifyGroupFailure, batchReplyIndexes, groupWake, failedGroupChats,
  waitForBatchSettlement: batch => waitForGroupBatchSettlement(batch),
});

const processPrivateMessage = require('../../channels/telegram/transport/bridge-private-message.cjs').createPrivateMessageHandler({
  tg: (...args) => tg(...args), askAgent, currentUpdateId: () => updateStorage.getStore()?.updateId,
  inbox, heartbeatForegroundOutbox: (...args) => heartbeatForegroundOutbox(...args), sendMessage: (...args) => sendMessage(...args),
  notifyHeartbeatExperience: (...args) => notifyHeartbeatExperience(...args),
  unknownRetryAfterMs: PRIVATE_CHUNK_DELIVERY_UNKNOWN_RETRY_AFTER_MS,
});

const { allowGroupIngress, enqueueGroupMessage } = require('../../channels/telegram/group/bridge-group-ingress.cjs').createGroupIngress({
  PRIVATE_USERS, config, IMAGE_CACHE_DIR, inbox, groupBatcher, rollbackGroupContextCursor,
});
const groupIngressHint = require('../../core/session/foreground-ingress-hint').createIngressHint(DEPLOY_ROOT, console.log);
const handle = require('../../channels/telegram/transport/bridge-message-router.cjs').createTelegramRouter({
  commands: { handleBridgeControlCommand, handleDeliveryReviewCommand, handleAdminCommand, handleModelCommand,
    handleBackendCommand, handleThoughtCommand, handleAgyModelCommand, handleFlowCommand, handleRewindCommand, handleStateCommand,
    handleSessionCommand, handleGateCommand },
  groups: { readDynamicGroups, allowGroupIngress, rememberGroupPassive, groupWake, isHeartbeatOpening,
    rememberPassiveImages: (chatId, message) => groupCarry.rememberImages(chatId, [message]),
    resetHeartbeatBotRun, currentBotLimit, groupBotRuns, groupIngressHint,
    deltaGroupContext, enqueueGroupMessage, advanceGroupContextCursor },
  media: { getTelegramMessageText, hasTelegramImages, hasTelegramFiles, downloadTelegramImages, downloadTelegramFiles,
    buildMessageTextWithAttachments, followUpPiece },
  conversation: { processPrivateMessage, telegramSemanticMessages },
  policy: { care, PRIVATE_USERS, config, ALLOWED_GROUPS, OWNER_WORK_EXCLUDED_GROUPS, isNonConversationalBotMessage },
  telegram: { getIdentity: () => ({ botId, botUsername }), TOKEN, IMAGE_CACHE_DIR, FILE_CACHE_DIR },
});

// ---------- 长轮询 ----------
const { sleep } = require('../../channels/telegram/transport/telegram-request-policy.js');
const { acknowledgeSettledEngineResult, reconcileSettledEngineAcks } = require('./bridge-engine-receipts.cjs').createEngineReceipts({ inbox, engine });
const dispatchExactGroupBatch = require('../../channels/telegram/group/bridge-frozen-group-replay.cjs').createFrozenGroupReplay({
  inbox, generateGroupReplies, sendGroupReaction, sendGroupReply, holdGroupUnknownBatch, failedGroupChats,
});
const { durableDispatcher, replayPendingUpdates, isGroupChatUpdate, applyInflightBackpressure, ingestGroupUpdate,
  processDurableUpdate, waitForInflight, waitForGroupBatchSettlement } = require('./bridge-inbox-runtime.cjs').createInboxRuntime({
  config, inbox, failedGroupChats, dispatchExactGroupBatch, isDeliveryRecoveryUpdate, updateStorage, PRIVATE_USERS, processEditedMedia,
  handle, sendMessage: (...args) => sendMessage(...args), writeDeliveryReviewSnapshot: (...args) => writeDeliveryReviewSnapshot(...args),
  tg: (...args) => tg(...args), acknowledgeSettledEngineResult, enqueueGroupMessage,
  expectGroupAlbumMember: (chatId, albumId) => groupBatcher.expectAlbumMember(chatId, albumId),
});

const migration = require('./bridge-migration-notifications.cjs').createMigrationNotifications({
  sendMessage: (...args) => sendMessage(...args), PRIVATE_USERS, groupMigration,
  directory: DEPLOY_ROOT, isDraining: () => lifecycle.isDraining(), track: task => bridgeWork.track(task),
});
const { observeGroupMigration } = migration;
let { retryMigrationNotifications, trackMigrationDelivery } = migration;

const heartbeat = createBridgeHeartbeat({
  inbox, engine, getIdentity: () => [botId, botUsername], PRIVATE_USERS, maintenanceTimer, offerUnconfirmedDm,
  config, DYNAMIC_GROUPS_FILE, groupWitness, publicationGroupGuards, isGroupMuted: id => groupBatcher.getState(id).muted,
  sendMessage: (...args) => sendMessage(...args),
  sendPublicationDocument, splitTelegramText, resetHeartbeatBotRun,
});
const { heartbeatBridgeJournal, heartbeatOwnerDrain, heartbeatForegroundOutbox, startHeartbeatOutboxPeek, heartbeatOutbox } = heartbeat;
let { observeHeartbeatMessage } = heartbeat;

const poll = require('../../channels/telegram/transport/bridge-telegram-poller.cjs').createTelegramPoller({
  host: { acquireSingleInstanceLock, capLogFile, maintenanceTimer, bridgeWork, isDraining: () => lifecycle.isDraining(), sleep,
    firstEngineReady: engine.mode === 'daemon-client' ? engine.ready : null },
  position: { initialOffset: offset, writeState, OFFSET_FILE,
    onReceiving(value) {
      receiving = value;
      if (process.connected && process.send) process.send({ type: 'telegram-receiving', receiving }, error => {
        if (error) console.error('[telegram] 监督进程未收到收信状态');
      });
    },
    publishIdentity: (id, username) => {
      botId = id;
      botUsername = username;
    },
  },
  telegram: { tg: (...args) => tg(...args), TELEGRAM_API_BASE, config, WORKDIR, PRIVATE_USERS, ALLOWED_GROUPS },
  intake: { inbox, ownerEditIntake, updateStorage, replayPendingUpdates, durableDispatcher, isGroupChatUpdate,
    applyInflightBackpressure, ingestGroupUpdate, isDeliveryRecoveryUpdate, processDurableUpdate },
  callbacks: { handleReaction, drawingPort, answerDrawingCallback, handleDeliveryReviewCallback: (...args) => handleDeliveryReviewCallback(...args),
    handleAgyModelCallback: (...args) => handleAgyModelCallback(...args), handleModelCallback: (...args) => handleModelCallback(...args) },
  // 每个拉到的 update 都先过这里（早于落盘和各种分流），顺手给群消息编号见证登记一条。
  room: { coordWiring, groupFlow, observeGroupMigration: upd => {
    try { groupWitness.observe(upd?.message); } catch (_) { /* 见证只影响核实，不挡收件 */ }
    return observeGroupMigration(upd);
  },
    retryMigrationNotifications: (...args) => retryMigrationNotifications(...args),
    retryFlowAcknowledgements: (...args) => retryFlowAcknowledgements(...args) },
  heartbeat: { startHeartbeatOutboxPeek, heartbeatOutbox, heartbeatOwnerDrain, heartbeatBridgeJournal,
    observeHeartbeatMessage: (...args) => observeHeartbeatMessage(...args) },
});

// Include fire-and-forget children (edits, button actions, receipts and typing)
// without changing their ordinary ordering, retry or durable-delivery semantics.
const raw_tg = tg;
const SENDS_MESSAGE = /^(send|forward|copy)/;
tg = (...args) => bridgeWork.track(raw_tg(...args).then(data => {
  // 自己发出去拿到回执的群消息登记给编号见证；登记出错不影响发送结果。
  if (SENDS_MESSAGE.test(String(args[0]))) { try { groupWitness.noteSent(data?.result); } catch (_) { /* 见证只影响核实 */ } }
  return data;
}));
const raw_sendMessage = sendMessage;
sendMessage = (...args) => bridgeWork.track(raw_sendMessage(...args));
const raw_writeDeliveryReviewSnapshot = writeDeliveryReviewSnapshot;
writeDeliveryReviewSnapshot = (...args) => bridgeWork.track(raw_writeDeliveryReviewSnapshot(...args));
const raw_observeHeartbeatMessage = observeHeartbeatMessage;
observeHeartbeatMessage = (...args) => bridgeWork.track(raw_observeHeartbeatMessage(...args));
const raw_notifyHeartbeatExperience = notifyHeartbeatExperience;
notifyHeartbeatExperience = (...args) => bridgeWork.track(raw_notifyHeartbeatExperience(...args));
const raw_deliverThoughtBubble = deliverThoughtBubble;
deliverThoughtBubble = (...args) => bridgeWork.track(raw_deliverThoughtBubble(...args));
const raw_retryFlowAcknowledgements = retryFlowAcknowledgements;
retryFlowAcknowledgements = (...args) => bridgeWork.track(raw_retryFlowAcknowledgements(...args));
const raw_retryMigrationNotifications = retryMigrationNotifications;
retryMigrationNotifications = (...args) => bridgeWork.track(raw_retryMigrationNotifications(...args));
const raw_trackMigrationDelivery = trackMigrationDelivery;
trackMigrationDelivery = (...args) => bridgeWork.track(raw_trackMigrationDelivery(...args));
const raw_handleEditedMessage = handleEditedMessage;
handleEditedMessage = (...args) => bridgeWork.track(raw_handleEditedMessage(...args));
const raw_handleDeliveryReviewCallback = handleDeliveryReviewCallback;
handleDeliveryReviewCallback = (...args) => bridgeWork.track(raw_handleDeliveryReviewCallback(...args));
const raw_handleAgyModelCallback = handleAgyModelCallback;
handleAgyModelCallback = (...args) => bridgeWork.track(raw_handleAgyModelCallback(...args));
const raw_handleModelCallback = handleModelCallback;
handleModelCallback = (...args) => bridgeWork.track(raw_handleModelCallback(...args));
const raw_ownerPump = heartbeatOwnerDrain.pump.bind(heartbeatOwnerDrain);
heartbeatOwnerDrain.pump = (...args) => bridgeWork.track(raw_ownerPump(...args));
if (typeof groupFlowAck.deliverFlowAcknowledgement === 'function') {
  const raw_deliverFlowAck = groupFlowAck.deliverFlowAcknowledgement.bind(groupFlowAck);
  groupFlowAck.deliverFlowAcknowledgement = (...args) => bridgeWork.track(raw_deliverFlowAck(...args));
}
lifecycle.start({
  acquireSingleInstanceLock, releaseSingleInstanceLock, askAgent, poll, engine, durableDispatcher, groupFlow, PRIVATE_USERS,
  waitForInflight, groupContext,
});
}

module.exports = { startBridge };
if (require.main === module) startBridge();
