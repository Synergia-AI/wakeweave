// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

module.exports = Object.freeze({
  acpBackendFatal: (names, reason) => `[bridge-status] ${names.agent} 的后端无法恢复，已停止自动重连。错误：${reason}`,
  updateDeadLetter: (names, updateId, attempts, error) => `[bridge-status] ${names.agent} 的更新 ${updateId} 在 ${attempts} 次失败后已移入 dead-letter。错误：${error}`,
  groupUpdateDeadLetter: (names, updateId, attempts, error) => `[bridge-status] ${names.agent} 的群更新 ${updateId} 在 ${attempts} 次失败后已移入 dead-letter。错误：${error}`,
  MANAGEMENT_OWNER_ONLY: '会话管理须由管理员从私聊或可信终端发起。',
  groupReplyFailed: (names, source, disposition, error) => `[bridge-status] ${names.agent} 在群「${source}」的回复未完成。${disposition}错误：${error}`,
  PRIVATE_REPLY_FAILED: '本次私聊回复未完成。已保留消息和错误记录。',

  TOOL_SIDE_EFFECT_NOTICE: '[bridge-status] 本轮工具操作已发生，正文未完成。已暂停自动重试，请核对后重新排队。',
  providerCircuitNotice: (names, error) => `[bridge-status] ${names.agent} 的 API 后端已触发断路器。请排查并恢复桥。错误：${error}`,
  providerCircuitOffline: names => `[bridge-status] 本机网络中断，${names.agent} 已暂停回复，消息已保留。网络恢复后自动继续。`,
  providerCircuitRecovered: (names, trippedAt) => `[bridge-status] 网络已恢复，${names.agent} 已自动解除断路器（${trippedAt} 触发），将继续处理保留的消息。`,
  agyModelUnavailable: (names, modelId) => `[bridge-status] ${names.agent} 的 CLI 模型 ${modelId} 暂不可用，私聊暂走 API。模型可用后将自动恢复。`,
  agyModelRecovered: (names, modelId) => `[bridge-status] ${names.agent} 的 CLI 模型 ${modelId} 已恢复，私聊切回 CLI。`,
  agyWindowTooSmall: (names, modelId, limit) => `[bridge-status] ${names.agent} 的模型 ${modelId} 会在约 ${limit} token 自动压缩，无法容纳已有会话。私聊暂走 API，CLI 会话已保留。`,
  agyInputTooLarge: (names, bytes, maxBytes) => `[bridge-status] ${names.agent} 的准备内容为 ${bytes} 字节，超过 CLI 上限 ${maxBytes}。私聊暂走 API，输入缩短后自动恢复。`,
  agyLaneFailures: (names, lane, laneState, reason) => {
    const channel = lane === 'heartbeat' ? '心跳' : '群聊';
    return `[bridge-status] ${names.agent} 的${channel} CLI 连续失败 ${laneState.consecutiveFailures} 次，已切到 API。最近错误：${reason}`;
  },
  agyReplyFailures: (names, consecutiveFailures, reason) => `[bridge-status] ${names.agent} 的 CLI 回复连续失败 ${consecutiveFailures} 次，已切到 API。最近错误：${reason}`,
  AGY_AUTH_FAILURE: '[bridge-status] CLI 登录失效，私聊已切到 API。修复登录后可恢复 CLI。',
  legacyAgyCircuit: (names, consecutiveFailures, reason) => `[bridge-status] ${names.agent} 的 CLI 后端连续失败 ${consecutiveFailures} 次，桥已暂停。排查后恢复。错误：${reason}`,
  legacyAgyVersionChanged: (names, previousVersion, version) => `[bridge-status] ${names.agent} 的 CLI 版本已由 ${previousVersion} 更新到 ${version}。桥仍在运行。`,
  SAFETY_TEMPLATE_NOTICE: '[bridge-status] 后端多次返回无法交付的模板。未发送结果，也未写入历史。当前更新等待人工处理。',
});
