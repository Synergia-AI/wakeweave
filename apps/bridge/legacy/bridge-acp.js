// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');
/*
 * 角色 ACP 双门桥 —— 一个常驻 `gemini --acp` 活进程，tg 和终端两扇门都通向同一个活着的他。
 * 左门: Telegram long-poll（桥账号）
 * 右门: 本地 unix socket /tmp/桥服务.sock（终端 `角色` 命令）
 * 两门汇进同一条串行队列，喂给同一个 AcpClient 活进程。零依赖。
 */
const { requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
require('../../shared/install-agent-deploy-profile.js');
require('../../shared/install-agent-persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { AcpClient } = require('../../../providers/agy/legacy-cli/acp-client');
const { deployPath } = require('../../../core/config/deploy-root.js');

// ---------- 配置 ----------
const env = {};
for (const line of fs.readFileSync(deployPath('.env'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
  if (m) env[m[1]] = m[2];
}
const TOKEN = env.BOT_TOKEN;
const ALLOWED = new Set(String(env.ALLOWED_CHAT_ID || '').split(',').map((s) => s.trim()).filter(Boolean));
const WORKDIR = env.WORKDIR || requireDeploySection('paths').acpWorkdir;
const API = `${requireDeploySection('endpoints').telegramApi}/bot${TOKEN}`;
const SESSION_FILE = deployPath(runtimeName('sessionFile'));
const SOCK = runtimeName('bridgeSocketFile');
if (!TOKEN || !ALLOWED.size) { console.error('配置不全：.env 需要 BOT_TOKEN / ALLOWED_CHAT_ID'); process.exit(1); }

let savedSession = null;
try { savedSession = fs.readFileSync(SESSION_FILE, 'utf8').trim() || null; } catch (_) {}

// ---------- ACP 活进程（养着一个不死的角色）----------
const acp = new AcpClient({
  workdir: WORKDIR,
  sessionId: savedSession,
  onReady: (sid) => { try { fs.writeFileSync(SESSION_FILE, sid); } catch (_) {} console.log(`[acp] ready｜session ${sid}`); },
});

// ---------- 串行队列：tg + 终端共用，一次只一条 prompt 飞向 gemini ----------
let chain = Promise.resolve();
function enqueue(job) { const p = chain.then(job).catch((e) => console.error('处理出错:', diagnosticError(e))); chain = p.catch(() => {}); return p; }

// ---------- 左门：Telegram ----------
async function tg(method, params) {
  const res = await fetch(`${API}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
  return res.json();
}
async function sendMessage(chatId, text) {
  for (let i = 0; i < text.length; i += 4000) await tg('sendMessage', { chat_id: chatId, text: text.slice(i, i + 4000) });
}
function handleTg(msg) {
  if (!msg || !msg.text) return;
  const fromId = String(msg.from && msg.from.id);
  const chatId = String(msg.chat && msg.chat.id);
  if (!ALLOWED.has(fromId) && !ALLOWED.has(chatId)) { console.log(`挡掉非授权 from=${fromId} chat=${chatId}`); return; }
  enqueue(async () => {
    const beat = setInterval(() => tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing' }).catch(() => {}), 4000);
    tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing' }).catch(() => {});
    try { const r = await acp.ask(msg.text); await sendMessage(msg.chat.id, r); }
    finally { clearInterval(beat); }
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollTg() {
  let offset = 0;
  for (;;) {
    try {
      const data = await (await fetch(`${API}/getUpdates?offset=${offset}&timeout=30`)).json();
      if (data.ok && data.result) for (const u of data.result) { offset = u.update_id + 1; handleTg(u.message); }
      else if (!data.ok) { console.error('getUpdates 异常:', '回执无效'); await sleep(3000); }
    } catch (e) { console.error('poll 出错，2 秒重试:', diagnosticError(e)); await sleep(2000); }
  }
}

// ---------- 右门：终端 IPC（unix socket）----------
try { fs.unlinkSync(SOCK); } catch (_) {}
net.createServer((conn) => {
  let inbuf = '';
  conn.setEncoding('utf8');
  conn.on('data', (d) => {
    inbuf += d;
    const nl = inbuf.indexOf('\n');
    if (nl < 0) return;
    const text = inbuf.slice(0, nl).trim(); inbuf = '';
    if (!text) { conn.end(); return; }
    enqueue(async () => {
      try { const r = await acp.ask(text); conn.write(r + '\n'); }
      catch (e) { conn.write('(出错: ' + e.message + ')\n'); }
      conn.end();
    });
  });
  conn.on('error', () => {});
}).listen(SOCK, () => console.log(`[ipc] 终端门已开: ${SOCK}`));

console.log(`ACP 双门桥启动｜目录 ${WORKDIR}｜白名单 ${[...ALLOWED].join(',')}｜旧会话 ${savedSession || '(新建)'}`);
pollTg();
