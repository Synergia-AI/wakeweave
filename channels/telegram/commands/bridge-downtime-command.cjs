// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const { installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');
const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

// ---------- 停机协议控制命令----------
// 用户可在聊天中暂停或恢复各桥，并让停机通知随事务写入或撤回。
//
// 停机控制入口由使用 API 的桥承担，避免其他订阅制桥额度耗尽时连控制入口一起失效。
//
// 命令由消息处理器直接认证并执行。若交给模型，外部群聊里的模型输出就可能触发跨桥停机。
const { pathToFileURL } = require('node:url');
const { deployRoot, sharedPath, sharedSelection } = require('../../../core/config/deploy-root.js');

let downtimeControlPromise = null;
function loadDowntimeControl() {
  // shared/ 是 ESM，本文件是 CJS：只能动态 import，且只加载一次。目录由 deploy-root.js 统一给出。
  if (!downtimeControlPromise) {
    downtimeControlPromise = import(pathToFileURL(sharedPath('downtime-control.mjs')).href).then(control => {
      if (sharedSelection().source !== 'bundled') return control;
      // 自带模块放在职责子目录。部署资料仍按部署根内的原有布局读取。
      const root = deployRoot();
      return {
        ...control,
        bridgeStatus: options => control.bridgeStatus({ root, ...options }),
        pauseBridge: options => control.pauseBridge({ root, ...options }),
        resumeBridge: options => control.resumeBridge({ root, ...options }),
      };
    }).catch((error) => {
      downtimeControlPromise = null;   // 让下一次命令能重试，而不是永久哑掉
      throw error;
    });
  }
  return downtimeControlPromise;
}

const BRIDGE_CONTROL_RE = /^\/bridge_(pause|resume|status)(?:@\w+)?(?:\s+([\s\S]+))?$/i;

function createDowntimeCommand({ isOwner, currentUpdateId, inbox, sendMessage, transport, loadControl = loadDowntimeControl }) {
  if (installedDeployProfile()?.telegram?.downtimeCommands !== true) return async () => false;
  return async function handleBridgeControlCommand(rawText, chatId, fromId, isPrivate, msg) {
    if (!isPrivate) return false;
    const match = String(rawText || '').trim().match(BRIDGE_CONTROL_RE);
    if (!match) return false;
    if (!isOwner(fromId)) return true;   // 双保险：静默吞掉，不给非授权者任何回音
    // 只认真正的 message.text：拒绝 caption / forward / 任何非本人手打的入口。
    // （edited_message 走的是另一条轻量路径，本来就到不了这里。）
    if (typeof msg?.text !== 'string' || msg.forward_origin || msg.forward_from || msg.forward_from_chat) {
      await sendMessage(chatId, '⚠️ 停机命令只接受你本人手打的私聊文字，不接受图片说明或转发。');
      return true;
    }

    const action = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    const updateId = currentUpdateId();
    const operationKey = Number.isFinite(Number(updateId)) ? `telegram:${Number(updateId)}:bridge_${action}` : null;
    const recorded = operationKey ? inbox.getOperationResult(operationKey) : null;
    if (recorded) {
      // 同一条 update 重放：原样回既有结果，绝不重复停 / 重复起。
      await sendMessage(chatId, String(recorded.result?.reply || '这条命令之前已经处理过了。'));
      return true;
    }

    let control;
    try {
      control = await loadControl();
    } catch (error) {
      await sendMessage(chatId, `❌ 停机控制模块加载失败，命令没有执行：${diagnosticError(error)}`);
      return true;
    }

    const requestedVia = { kind: 'telegram', updateId: Number.isFinite(Number(updateId)) ? Number(updateId) : null, userId: fromId, chatId };
    let reply;
    try {
      if (action === 'status') {
        reply = control.formatStatusReply(control.bridgeStatus());
      } else if (action === 'pause') {
        const [target, ...reasonParts] = rest.split(/\s+/);
        const reason = reasonParts.join(' ');
        if (!target) reply = requirePersonaSection('ui').BRIDGE_PAUSE_USAGE;
        else reply = control.formatPauseReply(await control.pauseBridge({ target: target.toLowerCase(), reason, requestedVia, transport: transport }));
      } else {
        const target = rest.split(/\s+/)[0];
        if (!target) reply = requirePersonaSection('ui').BRIDGE_RESUME_USAGE;
        else reply = control.formatResumeReply(await control.resumeBridge({ target: target.toLowerCase(), requestedVia, transport: transport }));
      }
    } catch (error) {
      // 部分失败必须如实说，绝不报「已完成」。事务本身已把阶段写进 journal。
      reply = `❌ ${diagnosticError(error)}`;
    }
    if (operationKey) inbox.markOperationResult(operationKey, updateId, { reply });
    await sendMessage(chatId, reply);
    return true;
  };
}

module.exports = { createDowntimeCommand };
