// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { agentCommandPattern } = require('../../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');
const { formatLaneLines } = require('./agy-model-menu.js');

function formatBackendTime(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return String(value || '');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

// 把引擎给的原因代码换成一眼能看懂的话；不认识的原样显示，方便对日志。
function backendReasonLabel(reason) {
  const code = String(reason || '');
  const table = [
    [/safety-template/, '第一稿像安全模板，交给 API 重写'],
    [/needs-continuation/, '第一稿没写完，交给 API 重写'],
    [/contract/, '第一稿格式不合，交给 API 重写'],
    [/empty-tool-denied/, '工具被拒后没出字'],
    [/empty/, '没出字'],
    [/handoff-failed/, '开窗交接没成功'],
    [/user-text-too-large/, '这句话太长，直接走了 API'],
    [/TRUNCAT/i, '发过去的内容被截断'],
    [/TIMEOUT|timeout|deadline/, 'agy 超时'],
    [/AUTH|auth/, 'agy 登录失效'],
    [/QUOTA|quota/, 'agy 额度用完'],
    [/agy-version-changed/, 'agy 版本变了'],
    [/agy-compacted/, 'agy 自己压缩过上下文'],
    [/after-commit|committed-round-not-found|cursor/, '游标没对上'],
    [/interrupted/, '被中止'],
    [/EXITED|SOCKET|CONNECT|SPAWN|unavailable/i, 'agy 进程不在'],
  ];
  for (const [pattern, label] of table) if (pattern.test(code)) return `${label}｜${code}`;
  return code;
}

function formatBackendStatus(info) {
  const agy = info && info.agyMain;
  if (!agy || agy.enabled === false) return '这座桥没有启用 agy 主回复后端。';
  const count = (n) => Number(n).toLocaleString('en-US');
  // 阶段 2：优先用引擎给的 window 对象（used/size/toSoft），旧引擎没有就退回 contextUsed/contextSize。
  const win = agy.window && agy.window.used != null ? agy.window : null;
  const used = win ? win.used : agy.contextUsed;
  const size = win ? win.size : agy.contextSize;
  let windowLine;
  if (used == null) {
    windowLine = '还没有用量记录';
  } else if (Number(size) > 0) {
    windowLine = `已用 ${count(used)} / ${count(size)}（${(Number(used) / Number(size) * 100).toFixed(1)}%）`;
    if (win && win.sizeIsHint) windowLine += '，总量是估计值';
  } else {
    windowLine = `已用 ${count(used)}`;
  }
  if (win && win.toSoft != null && Number.isFinite(Number(win.toSoft))) {
    windowLine += Number(win.toSoft) > 0 ? `；离换窗线还差 ${count(win.toSoft)}` : '；已过换窗线';
  }
  const modelNote = agy.modelSource === 'state' ? requirePersonaSection('ui').BACKEND_MODEL_SELECTED : (agy.modelSource === 'config' ? '（配置默认）' : '');
  const lines = [
    `主回复后端：${agy.owner === 'agy' ? 'agy（私聊由 agy 出字）' : 'api（私聊走中转站线路）'}`,
    `agy 模型：${agy.modelId || '（未知）'}${modelNote}`,
    `agy 这扇窗：${windowLine}`,
    `上次换窗：${agy.lastReseedAt ? formatBackendTime(agy.lastReseedAt) : '还没换过'}`,
  ];
  const reseed = agy.reseed || null;
  if (reseed && reseed.state === 'running') {
    lines.push(`后台换窗中${reseed.segment ? `：交接第 ${reseed.segment} 段` : ''}（这期间私聊由 api 回）`);
  } else if (reseed && reseed.nextRetryAt) {
    lines.push(`换窗没成功，${formatBackendTime(reseed.nextRetryAt)} 之后再试（这期间私聊由 api 回）`);
  } else if (agy.owner === 'agy' && !agy.sessionId) {
    lines.push('agy 还没开窗：下一句私聊由 api 回，同时在后台开窗');
  }
  if (agy.lastFallback && agy.lastFallback.at) {
    lines.push(`上次退回 API：${formatBackendTime(agy.lastFallback.at)}${agy.lastFallback.reason ? `（${backendReasonLabel(agy.lastFallback.reason)}）` : ''}`);
  }
  if (agy.quotaCooldownUntil) {
    lines.push(`额度冷却中：到 ${formatBackendTime(agy.quotaCooldownUntil)}`);
  }
  if (agy.dirty) {
    lines.push(`这扇窗已标脏，等待换窗${agy.dirtyReason ? `（${backendReasonLabel(agy.dirtyReason)}）` : ''}`);
  }
  // 心跳和群聊可各自选 API 或 CLI。旧引擎未提供 lanes 时省略。
  if (typeof formatLaneLines === 'function') lines.push(...formatLaneLines(agy, ['heartbeat', 'group']));
  return lines.join('\n');
}

function createBackendCommand({ privateUsers: PRIVATE_USERS, getEngine, sendMessage, sendPanel, buildEngineRequestContext }) {
  return async function handleBackendCommand(rawText, chatId, fromId, isPrivate) {
    if (!isPrivate || !PRIVATE_USERS.has(fromId)) return false;
    const m = String(rawText || '').trim().match(agentCommandPattern(String.raw`backend(?:@\w+)?(?:\s+([\s\S]+))?$`));
    if (!m) return false;
    const arg = String(m[1] || '').trim().toLowerCase();
    const requestContext = buildEngineRequestContext({ isGroup: false, chatId, senderId: fromId });

    const engine = getEngine();
    try {
      if (!arg || arg === 'status') {
        // 状态下方附切换按钮，用户无需记忆参数。
        await sendPanel(chatId, fromId, formatBackendStatus(await engine.describeModels(requestContext)));
        return true;
      }
      if (arg === 'agy' || arg === 'api') {
        if (typeof engine.setMainBackend !== 'function') throw new Error('当前引擎不支持切主回复后端');
        await engine.setMainBackend(arg, requestContext);
        await sendMessage(chatId, arg === 'agy'
          ? requirePersonaSection('ui').CLI_SWITCH_PROGRESS
          : '主回复后端已切回 api（立即生效，私聊走回中转站线路）。');
        return true;
      }
      await sendMessage(chatId, '发 /model，点按钮切 API / CLI。');
      return true;
    } catch (error) {
      await sendMessage(chatId, `主回复后端操作失败：${diagnosticError(error)}`);
      return true;
    }
  };
}

module.exports = { formatBackendStatus, createBackendCommand };
