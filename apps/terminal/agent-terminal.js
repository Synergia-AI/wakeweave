#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');
/*
 * 终端对话入口。连接公共引擎并在终端显示消息。

 *
 * 想聊就跑一下 `node 终端入口`，Ctrl+C 或 Ctrl+D 退出就退出——
 * 不做 tmux 式常驻 attach/detach（除非以后发现有真实需要）。
 *
 * 只负责三件事：接上引擎入口那个 daemon、把 event 广播实时显示出来
 * （Telegram 那边发生的一切都能在这里看到）、把打的字当 terminal 请求发出去
 * （回复只在这里显示，不回传 Telegram）。断线自动重连 + 补发都在
 * 引擎-client.js 里实现好了，这个文件不用管。
 */
require('../shared/install-agent-deploy-profile.js');
require('../shared/install-agent-persona-pack.js');

const readline = require('node:readline');
const { createAgentEngineClient } = require('../../core/session/agent-engine-client.js');
const { deployPath } = require('../../core/config/deploy-root.js');
const { formatStatusLine, parseTerminalLine, runTerminalCommand } = require('../../channels/terminal/agent-terminal-commands.js');

const SOCKET_PATH = environmentValue('AGENT_ENGINE_SOCKET') || deployPath(runtimeName('engineSocketFile'));

const TERMINAL_CONTEXT = Object.freeze({ source: 'terminal', trustZone: 'terminal', hubContext: 'dm' });
const dim = (text) => `\x1b[2m${text}\x1b[0m`;

// 每轮回复结束后由 main() 挂上，用来刷新那一行后端/模型/水位小字。
let onTurnFinal = null;

let thinkingLineActive = false;
function clearThinkingLine() {
  if (!thinkingLineActive) return;
  process.stdout.write('\r\x1b[2K');
  thinkingLineActive = false;
}

// 记录哪些 turnId 已经流式吐过内容——final 事件不再重复打印一遍完整正文，
// 只在"这一轮压根没走流式"（理论上不该发生，防御性兜底）时才整段兜底显示
let turnPrefixShown = false; // 一轮里第一个 content chunk 之前加 "角色：" 前缀，之后不再重复加
const turnsWithChunks = new Set();

// 执行过程行（工具调用/渠道报错/断路器）的人话化。
// 这些行只存在于显示层——不进角色保存的上下文，也不进折叠正文。
function formatExecLine(text) {
  const m = text.match(/^\[tool-loop\].*?\btool=(\S+).*?\baction=(\S+)/);
  if (m) {
    const [, tool, action] = m;
    if (action === 'blocked-final-round') return `⚙ 工具 ${tool} ✗（已达轮次上限被拦，未执行）`;
    const outcome = (text.match(/\boutcome=(\S+)/) || [])[1];
    const bytes = (text.match(/\bresult_bytes=(\d+)/) || [])[1];
    const mark = outcome === 'ok' ? '✓' : (outcome ? `✗ ${outcome}` : '…');
    const size = bytes ? `（${(Number(bytes) / 1024).toFixed(1)}KB）` : '';
    return `⚙ 工具 ${tool} ${mark}${size}`;
  }
  if (text.startsWith('[provider]')) return `⚠ ${text.replace(/^\[provider\]\s*/, '')}`;
  if (text.startsWith('[circuit]')) return `⚡ ${text.replace(/^\[circuit\]\s*/, '')}`;
  return text;
}

function formatOutputRoute(routes) {
  if (!Array.isArray(routes) || routes.length === 0) {
    return '站点：未记录｜模型：未记录';
  }
  if (routes.length === 1) {
    const [route] = routes;
    return `站点：${route.stationLabel || route.station || '未记录'}｜模型：${route.model || '未记录'}`;
  }
  return `输出路由：${routes.map((route) => (
    `${route.stationLabel || route.station || '站点未记录'} / ${route.model || '模型未记录'}`
  )).join(' → ')}`;
}

function displayEvent(event) {
  if (event.phase === 'exec') {
    // 新版 final 会带结构化 outputRoutes；output-route exec 只给仍在运行的旧终端兼容。
    if (event.kind === 'output-route') return;
    const wasThinking = thinkingLineActive;
    clearThinkingLine();
    console.log(`  \x1b[2m${formatExecLine(event.text || '')}\x1b[0m`);
    if (wasThinking) {
      process.stdout.write(requirePersonaSection('ui').TERMINAL_THINKING);
      thinkingLineActive = true;
    }
    return;
  }
  if (event.phase === 'received' && event.source === 'telegram') {
    clearThinkingLine();
    // 群里别人的消息原来也一律标成「用户：」。
    const who = event.senderName || event.speaker || (event.isGroup ? '群友' : requirePersonaSection('ui').TERMINAL_OWNER_FALLBACK);
    console.log(`\n[Telegram] ${who}：${event.text || '（无文字内容）'}`);
    return;
  }
  if (event.phase === 'started') {
    clearThinkingLine();
    process.stdout.write(event.source === 'telegram' ? requirePersonaSection('ui').TERMINAL_TELEGRAM_THINKING : requirePersonaSection('ui').TERMINAL_THINKING);
    thinkingLineActive = true;
    turnPrefixShown = false;
    return;
  }
  if (event.phase === 'chunk') {
    clearThinkingLine();
    turnsWithChunks.add(event.turnId);
    if (event.kind === 'log') {
      console.log(`\n—— 运行日志 ——\n${event.text.replace(/^【运行日志】\s*/, '')}\n`);
      return;
    }
    if (!turnPrefixShown) {
      console.log(requirePersonaSection('ui').terminalChunk(event.text));
      turnPrefixShown = true;
    } else {
      console.log(`${event.text}\n`);
    }
    return;
  }
  if (event.phase === 'final') {
    clearThinkingLine();
    if (!turnsWithChunks.has(event.turnId)) {
      // 兜底：这一轮没有走流式（比如没请求 stream），照旧整段显示
      console.log(requirePersonaSection('ui').terminalFinal(event.assistant));
    } else {
      turnsWithChunks.delete(event.turnId);
    }
    const elapsed = event.elapsedMs != null
      ? `｜这轮用时 ${(event.elapsedMs / 1000).toFixed(1)}s`
      : '';
    const replayed = event.routeReplayed ? '｜历史回放' : '';
    console.log(`  \x1b[2m（${formatOutputRoute(event.outputRoutes)}${replayed}${elapsed}）\x1b[0m\n`);
    if (onTurnFinal) onTurnFinal();
    return;
  }
  if (event.phase === 'error') {
    clearThinkingLine();
    const took = event.elapsedMs != null ? `（${(event.elapsedMs / 1000).toFixed(1)}s 后）` : '';
    console.error(`[没接上]${took} ${event.error}\n`);
  }
}

async function main() {
  console.log(requirePersonaSection('ui').TERMINAL_CONNECTING);

  const client = createAgentEngineClient({
    socketPath: SOCKET_PATH,
    source: 'terminal',
    onEvent: displayEvent,
    onReconnect: () => console.log('\n[连接断了，正在自动重连……]'),
    log: () => {}, // 底层 socket 错误已经通过 event/重连流程体现，这里不需要重复打印
  });

  try {
    await client.ready;
  } catch (error) {
    console.error(requirePersonaSection('ui').terminalConnectFailed(requirePersonaSection('names'), SOCKET_PATH, diagnosticError(error)));
    console.error('确认 agent-engine.js 那个 daemon 是不是在跑。');
    process.exit(1);
  }

  console.log(client.isTripped()
    ? requirePersonaSection('ui').TERMINAL_CIRCUIT_WARNING
    : '已连接。随便说点什么（/help 看终端命令）：');

  // 后端 / 模型 / 水位的小字。引擎不认 describe_models 或暂时问不到就不显示，不影响聊天。
  let statusInFlight = false;
  async function showStatusLine() {
    if (statusInFlight) return;
    statusInFlight = true;
    try {
      const info = await client.describeModels(TERMINAL_CONTEXT);
      clearThinkingLine();
      console.log(`  ${dim(formatStatusLine(info))}\n`);
    } catch (_) {
      // 不显示就好
    } finally {
      statusInFlight = false;
    }
  }
  onTurnFinal = showStatusLine;
  await showStatusLine();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '' });
  rl.prompt();
  rl.on('line', (line) => {
    const parsed = parseTerminalLine(line);
    if (parsed.type === 'command') {
      // 斜杠命令只在本地处理，不发给角色，也不进他的历史。
      runTerminalCommand(parsed, {
        client,
        requestContext: TERMINAL_CONTEXT,
        print: (text) => console.log(`${text}\n`),
        quit: () => rl.close(),
      }).then(() => { if (parsed.name === 'backend' || parsed.name === 'model') return showStatusLine(); return undefined; });
    } else if (parsed.type === 'chat') {
      // 第三个参数只是为了让 daemon 知道"这条请求要流式"（daemon 靠有没有传
      // onChunk 决定要不要真的开 stream），实际显示统一走上面的 onEvent/
      // displayEvent——chunk 广播本来就会发给包括自己在内的所有连着的客户端，
      // 这里再重复处理一遍会导致同一段内容显示两遍
      client.ask(
        [{ type: 'text', text: parsed.text }],
        10,
        () => {},
        { ...TERMINAL_CONTEXT },
      ).catch(() => {
        // 失败原因已经通过 error 阶段的 event 显示过了，这里只是不让 promise 变成
        // unhandled rejection，不用重复报错
      });
    }
    rl.prompt();
  });
  rl.on('close', () => {
    console.log(requirePersonaSection('ui').TERMINAL_GOODBYE);
    client.close();
    process.exit(0);
  });
}

function startTerminal() {
  return main().catch((error) => {
    console.error(requirePersonaSection('ui').terminalStartFailed(diagnosticError(error)));
    process.exit(1);
  });
}

module.exports = { main, startTerminal };
if (require.main === module) startTerminal();
