// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
/* 终端斜杠命令的解析、格式化和执行集中在此，入口只接线，测试可直接载入。命令不作为聊天送入角色历史。
 */

const { formatLaneLines } = require('../telegram/commands/agy-model-menu.js');

const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const KNOWN_COMMANDS = Object.freeze(['backend', 'lane', 'model', 'status', 'help', 'quit']);
// /lane 的车道名（含简写、中文）→ 引擎的 lane
const LANE_ALIASES = Object.freeze({ heartbeat: 'heartbeat', hb: 'heartbeat', 心跳: 'heartbeat', group: 'group', gr: 'group', 群聊: 'group' });

// 一行输入 → { type: 'empty' } | { type: 'chat', text } | { type: 'command', name, arg, known }
// 首词形如 /name，且可带机器人后缀时才作为命令。多段绝对路径或孤立的斜杠照常作为聊天输入。
function parseTerminalLine(line) {
  const text = String(line ?? '').trim();
  if (!text) return { type: 'empty' };
  const m = text.match(/^\/([A-Za-z][A-Za-z0-9_]*)(?:@\w+)?(?:\s+([\s\S]*))?$/);
  if (!m) return { type: 'chat', text };
  const name = m[1].toLowerCase();
  return { type: 'command', name, arg: String(m[2] || '').trim(), known: KNOWN_COMMANDS.includes(name) };
}

function formatTime(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return String(value || '');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function agyOf(info) {
  const agy = info && info.agyMain;
  return agy && agy.enabled !== false ? agy : null;
}

function backendOf(info) {
  const agy = agyOf(info);
  return agy && (agy.backend || agy.owner) === 'agy' ? 'agy' : 'api';
}

function windowPercent(agy) {
  const w = agy && agy.window;
  let ratio = null;
  if (w && w.usedRatio != null && Number.isFinite(Number(w.usedRatio))) ratio = Number(w.usedRatio);
  else if (w && w.used != null && Number(w.size) > 0) ratio = Number(w.used) / Number(w.size);
  else if (agy && agy.contextUsed != null && Number(agy.contextSize) > 0) ratio = Number(agy.contextUsed) / Number(agy.contextSize);
  if (ratio == null) return null;
  const text = `${(ratio * 100).toFixed(1)}%`;
  return w && w.sizeIsHint ? `约 ${text}` : text;
}

// 一行小字：后端 · 模型 · 水位。API 出字时没有 agy 的窗口水位，写「无」。
function formatStatusLine(info) {
  const backend = backendOf(info);
  const agy = agyOf(info);
  if (backend === 'agy') {
    return `后端 CLI · 模型 ${agy.modelId || '未知'} · 这扇窗 ${windowPercent(agy) || '还没有用量记录'}`;
  }
  const model = info && info.main ? info.main : '未知';
  return `后端 API · 模型 ${model} · 水位 无`;
}

function formatStatusBlock(info) {
  const lines = [formatStatusLine(info)];
  const agy = agyOf(info);
  if (!agy) {
    lines.push('这座桥没有启用 agy，只有 API。');
    return lines.join('\n');
  }
  if (backendOf(info) === 'api') {
    lines.push(`agy 已选模型 ${agy.modelId || '未知'}（切到 CLI 后用它）`);
  } else if (agy.modelSource) {
    lines.push(requirePersonaSection('ui').terminalModelSource(agy.modelSource));
  }
  if (agy.sessionModelId && agy.sessionModelId !== agy.modelId) {
    lines.push(`这扇窗此刻用的是 ${agy.sessionModelId}，下一句前会对齐`);
  }
  const w = agy.window;
  if (w && w.toSoft != null && Number.isFinite(Number(w.toSoft))) {
    lines.push(Number(w.toSoft) > 0
      ? `离换窗线还差 ${Number(w.toSoft).toLocaleString('en-US')}`
      : '已过换窗线，空闲时会换窗');
  }
  const reseed = agy.reseed || null;
  if (reseed && reseed.state === 'running') lines.push('后台换窗中，这期间由 API 回');
  else if (reseed && reseed.nextRetryAt) lines.push(`换窗没成功，${formatTime(reseed.nextRetryAt)} 之后再试`);
  if (agy.lastFallback && agy.lastFallback.at) {
    lines.push(`上次退回 API：${formatTime(agy.lastFallback.at)}${agy.lastFallback.reason ? `（${agy.lastFallback.reason}）` : ''}`);
  }
  if (agy.quotaCooldownUntil) lines.push(`额度冷却中：到 ${formatTime(agy.quotaCooldownUntil)}`);
  if (agy.dirty) lines.push(`这扇窗已标脏，等待换窗${agy.dirtyReason ? `（${agy.dirtyReason}）` : ''}`);
  lines.push(...formatLaneLines(agy, ['heartbeat', 'group']));
  return lines.join('\n');
}

function formatModelList(info) {
  const agy = agyOf(info);
  if (!agy) return '这座桥没有启用 agy，没有可选的 CLI 模型。';
  const models = Array.isArray(agy.models) ? agy.models : [];
  if (!models.length) return '引擎没有给出可选模型清单。';
  const lines = models.map((id, i) => `${id === agy.modelId ? '✓' : ' '} ${String(i + 1).padStart(2, ' ')}. ${id}`);
  const head = backendOf(info) === 'api'
    ? '现在是 API 出字；下面是 CLI（agy）的模型，选了也只是记下，切到 CLI 后用。'
    : '可选模型（✓ 是当前）：';
  return [head, ...lines, '', '用法：/model <模型名或序号>，/model default 回到配置默认'].join('\n');
}

function formatApplyResult(result) {
  const id = result && result.modelId;
  if (result && result.applied === 'live') return `已切到 ${id}，马上生效。`;
  if (result && result.applied === 'unchanged') return `本来就是 ${id}。`;
  if (result && result.applied === 'deferred') {
    return result.applyError
      ? `已记下 ${id}，这一刻没能立刻切换：${String(result.applyError).slice(0, 120)}。下一句开始前会再试一次。`
      : `已记下 ${id}，下一句生效。`;
  }
  return `已选 ${id}。`;
}

const HELP_TEXT = [
  requirePersonaSection('ui').TERMINAL_HELP_HEADING,
  '  /backend [api|agy]   看或切主回复后端（agy 就是 CLI）',
  '  /lane [心跳|群聊 api|agy]  看三条车道各自走哪边；带参数切心跳或群聊（hb、gr 也行）',
  '  /model [模型名|序号]  不带参数列出可选项；带参数换 CLI 的模型',
  '  /status              看后端、模型、水位和换窗情况',
  '  /help                这份说明',
  '  /quit                退出（Ctrl+D 也行）',
].join('\n');

// deps: { client, requestContext, print(text), quit() }
async function runTerminalCommand(cmd, deps) {
  const { client, requestContext, print, quit } = deps;
  if (!cmd.known) {
    print(`不认识这个命令：/${cmd.name}（/help 看有哪些）`);
    return;
  }
  try {
    if (cmd.name === 'help') { print(HELP_TEXT); return; }
    if (cmd.name === 'quit') { quit(); return; }
    if (cmd.name === 'status') {
      print(formatStatusBlock(await client.describeModels(requestContext)));
      return;
    }
    if (cmd.name === 'backend') {
      const arg = cmd.arg.toLowerCase();
      if (!arg || arg === 'status') {
        print(formatStatusLine(await client.describeModels(requestContext)));
        return;
      }
      const target = arg === 'cli' ? 'agy' : arg;
      if (target !== 'api' && target !== 'agy') { print('用法：/backend（看状态）｜/backend agy｜/backend api'); return; }
      if (typeof client.setMainBackend !== 'function') throw new Error('当前引擎不支持切主回复后端');
      await client.setMainBackend(target, requestContext);
      print(target === 'agy'
        ? '已切到 CLI（agy）。下一句还是由 API 回，同时在后台给 agy 开窗交接（半分钟到两分钟）；开好之后由 CLI 出字。'
        : '已切回 API，立即生效。');
      return;
    }
    if (cmd.name === 'lane') {
      const usage = '用法：/lane（看三条车道）｜/lane heartbeat agy｜/lane group api（heartbeat 可写 hb 或 心跳，group 可写 gr 或 群聊）';
      const parts = cmd.arg.split(/\s+/).filter(Boolean);
      if (!parts.length || parts[0].toLowerCase() === 'status') {
        const lines = formatLaneLines(agyOf(await client.describeModels(requestContext)));
        print(lines.length ? lines.join('\n') : '引擎没有给出车道信息（旧引擎只有私聊这一条），或这座桥没有启用 agy。');
        return;
      }
      const lane = LANE_ALIASES[parts[0].toLowerCase()];
      const targetRaw = (parts[1] || '').toLowerCase();
      const owner = targetRaw === 'cli' ? 'agy' : targetRaw;
      if (!lane || parts.length !== 2 || (owner !== 'api' && owner !== 'agy')) { print(usage); return; }
      if (typeof client.setLaneBackend !== 'function') throw new Error('当前引擎不支持分车道切换');
      await client.setLaneBackend(lane, owner, requestContext);
      const lines = formatLaneLines(agyOf(await client.describeModels(requestContext)), [lane]);
      print([`已记下：${lane === 'heartbeat' ? '心跳' : '群聊'}选 ${owner === 'agy' ? 'CLI' : 'API'}。`, ...lines].join('\n'));
      return;
    }
    if (cmd.name === 'model') {
      if (!cmd.arg) { print(formatModelList(await client.describeModels(requestContext))); return; }
      let modelId = cmd.arg.trim();
      if (/^\d{1,3}$/.test(modelId)) {
        const agy = agyOf(await client.describeModels(requestContext));
        const picked = agy && Array.isArray(agy.models) ? agy.models[Number(modelId) - 1] : null;
        if (!picked) { print(`没有第 ${modelId} 项（/model 看清单）`); return; }
        modelId = picked;
      }
      if (!MODEL_ID_RE.test(modelId)) { print('模型名只能是字母、数字、点、横线和下划线（/model 看清单）'); return; }
      if (typeof client.setAgyModel !== 'function') throw new Error('当前引擎不支持换 agy 模型');
      print(formatApplyResult(await client.setAgyModel(modelId, requestContext)));
    }
  } catch (error) {
    print(`没成功：${diagnosticError(error)}`);
  }
}

module.exports = {
  HELP_TEXT,
  KNOWN_COMMANDS,
  backendOf,
  formatApplyResult,
  formatModelList,
  formatStatusBlock,
  formatStatusLine,
  parseTerminalLine,
  runTerminalCommand,
};
