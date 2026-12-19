#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 让记忆卡编纂任务通过独立运行器使用订阅模型。
//
// 运行器以管理员身份运行，只依赖 Node 内置模块。加载请求方可写的代码会让对方能以管理员权限执行，因此禁止从该目录导入。
//
// 记忆 worker 通过 REQUEST_DIR 中的 JSON 文件提交 id、prompt 与 effort。
// 运行器一次只处理一个请求，以免占用共享订阅的并发配额。
// 从实时配置提取约定分隔符之前的公共段，再接上编纂器角色说明，准备写卡专用配置。
// 订阅服务账号在临时隔离单元中运行，只能访问所需运行时和写卡目录。结果按请求编号写入响应目录，属主为请求方，最后清理请求。

let companion;
try {
  companion = require.resolve('./deploy-profile.cjs');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
  throw new Error('写卡运行器缺少同目录的 deploy-profile.cjs，请选择档案后运行 deploy/install-profile 并一并安装伴随文件');
}
const deployment = require(companion);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// 各请求方由同一运行器串行处理。配置用账号和目录对指定服务对象，未设时只服务默认账号。响应文件跟随请求方属主。
const CLIENTS = String(process.env.SOL_RUNNER_CLIENTS || `${deployment.accountPrefix}${process.env.SOL_RUNNER_BASE || deployment.baseDir}`)
  .split(',').map((item) => item.trim()).filter(Boolean)
  .map((item) => {
    const [user, base] = item.split(':');
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(user || '') || !path.isAbsolute(base || '')) throw new Error(`SOL_RUNNER_CLIENTS 格式不对：${item}`);
    return { user, base, requestDir: path.join(base, 'requests'), responseDir: path.join(base, 'responses') };
  });
const HOME = process.env.SOL_CARD_HOME || deployment.home;
const RUNTIME = process.env.SOL_CODEX_RUNTIME || deployment.runtime;
const CODEX = path.join(RUNTIME, 'node_modules/@openai/codex/bin/codex.js');
const BREAKER_SOURCE = process.env.SOL_BREAKER_SOURCE || deployment.breakerSource;
const MODEL = process.env.SOL_MODEL || 'gpt-5.6-sol';
const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const ID_RE = /^[a-f0-9]{16,64}$/;
const TIMEOUT_MS = 40 * 60 * 1000;
const MAX_PROMPT_BYTES = 8 * 1024 * 1024;
const ROLE = `You are the memory-card compiler for the ${deployment.archiveLabel} family archive. You are not a family member and you speak as no one. Each request gives you source material and an output contract; return only the requested card text in the requested language and format, with no preface or commentary. Do not run shell commands, read files, or use any tools: everything you need is in the request.`;

function log(line) {
  console.log(`[sol-runner] ${line}`);
}

function account(user) {
  const passwd = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith(`${user}:`));
  if (!passwd) throw new Error(`没有用户 ${user}`);
  const [, , uid, gid] = passwd.split(':');
  return { uid: Number(uid), gid: Number(gid) };
}

function writeAtomic(file, content, owner, mode = 0o600) {
  const tmp = `${file}.tmp-${require('node:crypto').randomUUID()}`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    try { fs.writeFileSync(fd, content); fs.fchownSync(fd, owner.uid, owner.gid); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    syncDir(path.dirname(file));
  } finally { try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}

// 每次调用重新提取实时配置的公共段，使上游更新无需重启即可生效。
function refreshInstructions() {
  const lines = fs.readFileSync(BREAKER_SOURCE, 'utf8').split('\n');
  const end = lines.findIndex((line) => line.trim() === '<|end|>');
  if (end < 0) throw new Error('破甲文件里找不到 <|end|> 分界，不调用');
  const breaker = lines.slice(0, end + 1).join('\n');
  if (breaker.includes(`You are ${deployment.writerPersona}`)) throw new Error(`切出的破甲里混进了 ${deployment.writerPersona} 人格，不调用`);
  writeAtomic(path.join(HOME, 'card-writer-instructions.md'), `${breaker}\n\n${ROLE}\n`, account(deployment.writerUser));
}

function readSafeRegularText(file, maxBytes = 64 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return '';
    return fs.readFileSync(fd, 'utf8').trim();
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function runSol(prompt, effort) {
  const tmpDir = path.join(HOME, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const writerOwner = account(deployment.writerUser);
  if (!fs.lstatSync(tmpDir).isDirectory()) throw new Error(`写手临时目录不是真目录：${tmpDir}`);
  const dirFd = fs.openSync(tmpDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fchownSync(dirFd, writerOwner.uid, writerOwner.gid); fs.fchmodSync(dirFd, 0o700); } finally { fs.closeSync(dirFd); }
  const outName = `out-${process.pid}-${crypto.randomBytes(16).toString('hex')}.txt`;
  const outFile = path.join(tmpDir, outName);
  const outFd = fs.openSync(outFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.fchownSync(outFd, writerOwner.uid, writerOwner.gid); } finally { fs.closeSync(outFd); }
  const args = ['--quiet', '--pipe', '--wait', '--collect', `--uid=${deployment.writerUser}`, `--gid=${deployment.writerUser}`,
    '-p', 'ProtectSystem=strict', '-p', 'ProtectHome=yes', '-p', 'PrivateTmp=yes', '-p', 'NoNewPrivileges=yes',
    '-p', 'MemoryHigh=1536M', '-p', 'MemoryMax=2G',
    '-p', 'TemporaryFileSystem=/srv:ro', '-p', `BindReadOnlyPaths=${RUNTIME}`,
    '-p', `BindPaths=${HOME}`, '-E', `HOME=${HOME}`, '-E', `CODEX_HOME=${HOME}`,
    '/usr/bin/node', CODEX, 'exec', '--ephemeral', '--skip-git-repo-check', '-C', '/tmp', '-s', 'read-only',
    '-m', MODEL, '-c', `model_reasoning_effort="${effort}"`, '--color', 'never', '-o', outFile, '-'];
  const started = Date.now();
  const res = spawnSync('systemd-run', args, {
    input: prompt, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
  });
  // root 读取低权限目录内回执必须强制 O_NOFOLLOW + 普通文件核对，防符号链接任意文件读提权。
  const text = readSafeRegularText(outFile, 64 * 1024 * 1024);
  try { fs.unlinkSync(outFile); } catch (_) {}
  const stderr = `${res.stderr || ''}${res.stdout || ''}`;
  const tokens = Number(((stderr.match(/tokens used\s*\n([\d,]+)/) || [])[1] || '').replace(/,/g, '')) || null;
  const detected = (stderr.match(/reasoning effort: (\w+)/) || [])[1] || null;
  const actualEffort = EFFORTS.has(detected) ? detected : null;
  const ms = Date.now() - started;
  if (res.status !== 0 || !text) {
    // 两路输出都可能带正文，失败回包只记退出状态。
    const error = new Error(`调用失败 exit=${res.status}${res.signal ? ` signal=${res.signal}` : ''}`);
    error.meta = { tokens, ms, actualEffort };
    throw error;
  }
  return { text, tokens, ms, actualEffort };
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function retireRequest(file) {
  try { fs.unlinkSync(file); }
  catch (e) { if (e.code !== 'ENOENT') return false; }
  syncDir(path.dirname(file)); return true;
}
function receiptBytes(file, id, staged) {
  let fd;
  try {
    // 响应目录同样由调用方写入。管理员进程不跟随符号链接，也不等待管道。
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return null;
    const raw = fs.readFileSync(fd);
    const text = raw.toString('utf8');
    const reply = JSON.parse(text);
    const complete = reply?.ok === false
      || (reply?.ok === true && typeof reply.text === 'string' && reply.text.trim());
    return complete && (reply.id === id || (!staged && reply.id === undefined))
      && raw.equals(Buffer.from(text)) ? raw : null;
  } catch (error) {
    return error.code === 'ENOENT' ? undefined : null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const THROTTLED_LOGS = new Map();
const LOG_THROTTLE_MS = 5 * 60 * 1000;
function logThrottled(key, message) {
  const now = Date.now();
  const last = THROTTLED_LOGS.get(key) || 0;
  if (now - last < LOG_THROTTLE_MS) return;
  if (THROTTLED_LOGS.size >= 512) {
    const oldest = THROTTLED_LOGS.keys().next().value;
    if (oldest !== undefined) THROTTLED_LOGS.delete(oldest);
  }
  THROTTLED_LOGS.set(key, now);
  log(message);
}

// Stage before publishing. A content-free marker survives the consumer taking
// its reply while an old request is still present. Rename consumes the staged
// pathname atomically, so a restart never republishes a consumed receipt.
function finishReceipt(name, client, owner, response) {
  const request = path.join(client.requestDir,name), dest = path.join(client.responseDir,name);
  const stage = dest + '.ready', marker = dest + '.committed';
  if (response !== undefined) writeAtomic(stage, JSON.stringify(response), owner);
  const id = name.slice(0, -5);
  const conflict = () => logThrottled(`conflict:${client.user}:${id}`, `${id} 正式回包异常或与暂存回包字节不符；保留原件和请求`);
  const staged = receiptBytes(stage, id, true);
  let formal = receiptBytes(dest, id, false);
  if (staged === null || formal === null || (staged && formal && !formal.equals(staged))) {
    conflict();
    return;
  }
  if (!fs.existsSync(marker)) writeAtomic(marker, '', owner);
  if (staged) {
    if (!formal) {
      // 与 worker 一样，公布不能覆盖已有正式名。任一方都可清理同字节的暂存名。
      try { fs.linkSync(stage, dest); }
      catch (error) { if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error; }
      formal = receiptBytes(dest, id, false);
    }
    // Existing published receipt takes precedence.
    if (!formal?.equals(staged)) { conflict(); return; }
    const current = receiptBytes(stage, id, true);
    if (current !== undefined) {
      if (!current?.equals(formal) || !receiptBytes(dest, id, false)?.equals(formal)) {
        conflict();
        return;
      }
      try { fs.unlinkSync(stage); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    syncDir(client.responseDir);
  }
  if (!retireRequest(request)) { log(`请求已完成，等待清理：${name}`); return; }
  try { fs.unlinkSync(marker); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
function hasReceiptState(client, name) {
  const file = path.join(client.responseDir,name);
  return fs.existsSync(file + '.committed') || fs.existsSync(file + '.ready') || fs.existsSync(file);
}
function handle(name, client = CLIENTS[0]) {
  const id = name.slice(0, -5);
  const owner = account(client.user);
  const requestFile = path.join(client.requestDir, name);
  if (hasReceiptState(client, name)) { finishReceipt(name, client, owner); return; }
  let request;
  try {
    // 请求目录由调用方写入。管理员进程不跟随其中的符号链接，以免读取请求目录之外的文件；
    // 不跟随链接打开、确认是普通文件再读，解析错误不回显内容片段
    const fd = fs.openSync(requestFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let text;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error('请求不是普通文件');
      if (stat.size > MAX_PROMPT_BYTES) throw new Error('请求过大');
      text = fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
    try { request = JSON.parse(text); } catch (_) { throw new Error('请求不是合法 JSON'); }
    if (request.id !== id || typeof request.prompt !== 'string' || !request.prompt.trim()) throw new Error('请求格式不对');
    if (!EFFORTS.has(request.effort)) throw new Error(`effort 不支持`);
  } catch (error) {
    finishReceipt(name, client, owner, { id, ok: false, error: `请求无效` });
    log(`拒绝 ${id}，请求无法读取或校验`);
    return;
  }
  log(`开始 ${client.user} ${id} effort=${request.effort} promptBytes=${Buffer.byteLength(request.prompt)}`);
  let response;
  try {
    refreshInstructions();
    const result = runSol(request.prompt, request.effort);
    response = { id, ok: true, model: MODEL, ...result };
    log(`完成 ${id} effort=${result.actualEffort} tokens=${result.tokens} chars=${result.text.length} ${Math.round(result.ms / 1000)}s`);
  } catch (error) {
    const reason = error.meta ? error.message : '写手执行失败';
    response = { id, ok: false, error: reason, ...(error.meta || {}) };
    log(`失败 ${id}：${reason}`);
  }
  finishReceipt(name, client, owner, response);
}

function loop() {
  for (const client of CLIENTS) {
    const { uid, gid } = account(client.user);
    for (const dir of [client.base, client.requestDir, client.responseDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // 调用方可把这些目录换成符号链接，若继续修改属主或权限，操作会落到链接目标上。
      // lstat 拒绝符号链接，再用不跟随链接打开的目录句柄改属主和权限
      if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} 不是真目录（可能是符号链接），不接管`);
      const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try {
        fs.fchownSync(fd, uid, gid);
        fs.fchmodSync(fd, 0o700);
      } finally { fs.closeSync(fd); }
    }
  }
  log(`已启动 pid=${process.pid} clients=${CLIENTS.map((c) => `${c.user}:${c.requestDir}`).join(',')}`);
  let stopping = false, timer = null;
  const stop = () => { stopping = true; if (timer) clearTimeout(timer); };
  const tick = () => {
    if (stopping) return;
    try {
      // 所有人的请求放在一起按时间排，最早的先跑。
      const pending = [];
      for (const client of CLIENTS) {
        for (const n of fs.readdirSync(client.requestDir)) {
          if (!n.endsWith('.json') || !ID_RE.test(n.slice(0, -5))) continue;
          if (hasReceiptState(client, n)) {
            try { handle(n, client); } catch (e) { log(`完成回执等待清理：${n} ${e.code || 'io'}`); }
            continue;
          }
          try {
            const lst = fs.lstatSync(path.join(client.requestDir, n));
            if (!lst.isFile()) {
              logThrottled(`nonfile:${client.user}:${n}`, `跳过非普通文件请求（可能是符号链接）：${client.user}/${n}`);
              continue;
            }
            pending.push({ client, n, t: lst.mtimeMs });
          } catch (statErr) {
            logThrottled(`stat:${client.user}:${n}`, `读取请求元数据失败：${client.user}/${n} ${statErr.code || 'io'}`);
          }
        }
      }
      pending.sort((a, b) => a.t - b.t);
      if (pending.length) handle(pending[0].n, pending[0].client);
    } catch (error) {
      logThrottled(`poll:${error?.code || 'err'}`, `轮询出错，请检查请求目录和权限`);
    }
    if (!stopping) timer = setTimeout(tick, 2000);
  };
  // spawnSync finishes and persists its receipt before JS signal callbacks run.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, stop);
  tick();
  return { stop };
}

if (require.main === module) loop();
module.exports = { loop, handle, refreshInstructions, CLIENTS };
