#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function shimEnv(suffix, env = process.env) {
  const direct = env[`AGENT_TOOLS_${suffix}`];
  if (direct !== undefined) return direct;
  const tail = `_TOOLS_${suffix}`;
  const key = Object.keys(env).sort().find((name) => name.endsWith(tail) && /^[A-Z][A-Z0-9_]*$/.test(name));
  return key ? env[key] : undefined;
}

/*
 * agy-tools-mcp-shim.cjs —— 由 agy 拉起的极小 stdio MCP 服务器
 *
 * 部署时放在隔离账号可读的目录，由 agy 按 session/new 的 mcpServers 配置启动。
 * 所以：零依赖、不 require 仓库里的任何文件、不读任何配置文件；需要的东西全从环境变量拿：
 * 主机环境变量 / 端口环境变量引擎工具通道（只会是本机回环）
 * 令牌环境变量这一扇窗的令牌（引擎内存里随机生成，每开新窗换一个）
 * 名称环境变量服务器名（只用于 serverInfo）
 * 毫秒超时环境变量一次工具调用最多等多久（再加几秒余量）
 *
 * MCP（stdio，逐行 JSON-RPC 2.0）：
 *   initialize → 回 protocolVersion（照对方给的）、capabilities.tools、serverInfo
 *   notifications/*（含 notifications/initialized）→ 不回
 *   ping → {}
 *   server/discover → {}（真机 agy 1.5.10 在 initialize 之前会先发它；附录 mcp_echo.py 对它回 {} 能跑通）
 *   tools/list、tools/call → 转发给引擎
 *   其余带 id 的 → -32601
 * 引擎连不上、超时、断开：tools/list 回 JSON-RPC 错误；tools/call 回 isError 的工具结果，说清「结果不明，不要重试」。
 * stdin 关了就退。stdout 只写 JSON-RPC；日志（不含令牌、参数正文）写 stderr。
 */

function runShim() {
const net = require('node:net');
const readline = require('node:readline');

const HOST = shimEnv('HOST') === '::1' ? '::1' : '127.0.0.1';
const PORT = Number(shimEnv('PORT') || 0);
const TOKEN = String(shimEnv('TOKEN') || '');
const SERVER_NAME = String(shimEnv('SERVER_NAME') || 'agent');
const OWNER_DISPLAY = String(shimEnv('OWNER_DISPLAY') || 'Owner');
const CALL_TIMEOUT_MS = Math.max(1000, Number(shimEnv('CALL_TIMEOUT_MS')) || 120000);
const WAIT_MS = CALL_TIMEOUT_MS + 5000; // 引擎那边自己会在 CALL_TIMEOUT_MS 回超时，这里再留余量
const CONNECT_TIMEOUT_MS = 5000;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

function warn(text) {
  try { process.stderr.write(`[${SERVER_NAME}-tools-shim] ${text}\n`); } catch (_) { /* ignore */ }
}

function send(message) {
  try { process.stdout.write(`${JSON.stringify(message)}\n`); } catch (_) { /* agy 走了 */ }
}

let seq = 0;

// 问引擎一次：一条连接、一行请求、一行回应，然后关掉。任何异常都变成 reject，不让进程崩。
function askEngine(method, params) {
  return new Promise((resolve, reject) => {
    if (!PORT || !TOKEN) {
      reject(new Error('没有配置引擎工具通道'));
      return;
    }
    const id = ++seq;
    let done = false;
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host: HOST, port: PORT });
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch (_) { /* ignore */ }
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`引擎 ${Math.round(WAIT_MS / 1000)} 秒没回`)), WAIT_MS);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => { if (!socket.connecting) return; finish(new Error('连不上引擎')); });
    socket.on('connect', () => {
      socket.setTimeout(0);
      socket.write(`${JSON.stringify({ v: 1, token: TOKEN, id, method, params })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (buffer.length > MAX_LINE_BYTES) { finish(new Error('引擎回的一行太长')); return; }
      const index = buffer.indexOf(0x0a);
      if (index < 0) return;
      let message;
      try { message = JSON.parse(buffer.subarray(0, index).toString('utf8')); } catch (_) { finish(new Error('引擎回的不是 JSON')); return; }
      if (message && message.error) finish(new Error(String(message.error.message || '引擎报错')));
      else finish(null, message ? message.result : null);
    });
    socket.on('error', (error) => finish(new Error(`引擎通道出错：连接失败`)));
    socket.on('close', () => finish(new Error('引擎断开了（可能是令牌不对，或引擎在停机）')));
  });
}

async function handle(message) {
  const { id, method } = message;
  const params = message.params && typeof message.params === 'object' ? message.params : {};
  const isRequest = id !== undefined && id !== null;
  const result = (value) => { if (isRequest) send({ jsonrpc: '2.0', id, result: value }); };
  const error = (code, text) => { if (isRequest) send({ jsonrpc: '2.0', id, error: { code, message: text } }); };

  if (typeof method !== 'string') { error(-32600, 'Invalid Request'); return; }
  if (!isRequest) return; // 通知（notifications/initialized、notifications/cancelled 等）一律不回
  switch (method) {
    case 'initialize':
      result({
        protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `${SERVER_NAME}-engine-tools`, version: '1.0.0' },
      });
      return;
    case 'ping':
    case 'server/discover':
      result({});
      return;
    case 'tools/list': {
      try {
        const value = await askEngine('tools/list', {});
        result({ tools: Array.isArray(value && value.tools) ? value.tools : [] });
      } catch (e) {
        warn(`tools/list 失败：引擎调用失败`);
        error(-32603, `引擎工具清单拿不到：引擎调用失败`);
      }
      return;
    }
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      if (!name) { error(-32602, 'tools/call 需要 name'); return; }
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      try {
        const value = await askEngine('tools/call', { name, arguments: args });
        const content = Array.isArray(value && value.content) ? value.content : [{ type: 'text', text: JSON.stringify(value) }];
        result({ content, isError: Boolean(value && value.isError) });
      } catch (e) {
        warn(`tools/call ${name} 失败：引擎调用失败`);
        result({
          content: [{ type: 'text', text: `桥没把这个工具的结果送回来（引擎调用失败）。执行结果不明：它可能已经做了，也可能没做。不要再调用一次，照实告诉 ${OWNER_DISPLAY} 结果不确定。` }],
          isError: true,
        });
      }
      return;
    }
    default:
      error(-32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try { message = JSON.parse(text); } catch (_) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (Array.isArray(message) || !message || typeof message !== 'object') {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  handle(message).catch((e) => {
    warn(`处理出错：${e && e.message}`);
    if (message.id !== undefined && message.id !== null) send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error' } });
  });
});
rl.on('close', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
process.stderr.on('error', () => {});
}

module.exports = { runShim };
if (require.main === module) runShim();
