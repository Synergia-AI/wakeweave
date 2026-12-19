#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

// 用户状态卡判定进程（设计约束：状态卡判定不占用聊天进程）。
//
// 职责单一：消费聊天进程写的 spool.jsonl → 更新静默计时 → 把积压的信号消息
// **合成一次**模型调用（节流要求：群聊密集时不逐句验）→ 本地裁决 → 写卡。
// status.json / status-log.jsonl 的唯一写者是本进程；聊天进程只读。
//
// 刻意独立于 memory-worker（它整读 1.06GB 语义存储、刚有 OOM 前科）：本进程
// 只 require status-card.js（纯标准库），常驻内存几十 MB，崩了 systemd 拉起，
// 与对话/折叠互不连坐。
//
// 模型档位按后台折叠链的配置取。请求超时为 60s，审核顶替时换档；
// 全部档位失败时消息留在游标之后，下轮重试。用量通过独立日志记录。

const profile = require('../shared/install-agent-deploy-profile.js');
require('../shared/install-agent-persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');
const { createStatusCardProvider } = require('../../providers/helpers/status-card-provider.js');
const { HelperQuotaStore } = require('../../providers/helpers/helper-quota-store.js');
const { deployRoot } = require('../../core/config/deploy-root.js');
const { installedDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { createModelOutbound } = require('../../core/transport/model-outbound.js');
const { waitForRead, waitForWorkerStop } = require('../../core/transport/worker-stop.js');
const { waitUntil } = require('../../core/session/maintenance-drain');

const {
  StatusCardStore, parseProposalText,
  ingestOwnerMessages,
  readStatusSpool,
  MAX_STATUS_BATCH_MESSAGES,
} = require('../../memory/cards/status/status-card.js');

const ROOT = deployRoot();
const CONFIG = require('../../core/config/deployment-json.cjs').readDeploymentJson(path.join(ROOT, 'config.json'));
const STATUS_DIR = path.resolve(CONFIG.statusCardDir || path.join(ROOT, 'status-card'));
const TICK_MS = Math.max(10_000, Number(CONFIG.statusCardTickMs) || 60_000);
const MAX_BATCH_MESSAGES = MAX_STATUS_BATCH_MESSAGES; // Preserve the nine-fact ceiling without consuming valid larger batches.
function log(line) {
  console.log(`[${new Date().toISOString()}] ${line}`);
}

const { readEnvFile } = require('../../core/config/env-file.cjs');
function readEnv() {
  return readEnvFile(path.join(ROOT, '.env.openrouter'));
}

const ENV = readEnv();
const modelOutbound = createModelOutbound(installedDeployProfile()?.modelOutbound, { env: { ...process.env, ...ENV }, log });
const { tierNames, generate } = createStatusCardProvider({
  env: ENV, config: CONFIG, session: runtimeName('statusSessionHeader'), log,
  stationLog: (line) => console.log(line), sharedHelperQuota, parseProposalText,
  request: (...args) => modelOutbound.request(...args),
});
const pushStatusSnapshot = profile.createStatusPush?.() || (async () => ({ status: 'not_configured' }));

let helperQuotaStore = null;
function sharedHelperQuota() {
  if (!helperQuotaStore) helperQuotaStore = new HelperQuotaStore(
    CONFIG.helperQuotaFile || process.env.HELPER_QUOTA_FILE || path.join(ROOT, 'helper-quota.sqlite3'),
  );
  return helperQuotaStore;
}

function atomicState(file, value) {
  const tmp = file + '.tmp-' + require('node:crypto').randomUUID();
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    const dir = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(tmp, {force:true}); }
}

function cursorStamp(directory, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('invalid offset');
  const fd = fs.openSync(path.join(directory, 'spool.jsonl'), 'r');
  try {
    const {dev, ino, size} = fs.fstatSync(fd);
    if (offset > size) throw Error('cursor past EOF');
    // Check only the separating newline, never reread consumed message text.
    const newline = Buffer.alloc(1);
    if (offset && (fs.readSync(fd,newline,0,1,offset-1)!==1 || newline[0]!==10))
      throw Error('cursor not at complete record');
    return require('node:crypto').createHash('sha256').update([dev,ino,offset].join(':')).digest('hex');
  } finally {fs.closeSync(fd);}
}

function readCursor(directory = STATUS_DIR) {
  const points = []; let present = false, hasCheckpoint = false;
  for (const name of ['spool.cursor.checkpoint.json','spool.cursor.json']) {
    let raw;
    try { raw = fs.readFileSync(path.join(directory,name),'utf8'); }
    catch(e){ if(e.code==='ENOENT') continue; throw e; }
    present = true;
    if (name === 'spool.cursor.checkpoint.json') hasCheckpoint = true;
    try {
      const v = JSON.parse(raw), stamp = cursorStamp(directory,v.offset);
      if (v.stamp === stamp || (name === 'spool.cursor.json' && !hasCheckpoint && !Object.hasOwn(v,'stamp'))) {
        points.push({offset:v.offset, verified:v.stamp===stamp});
      }
    } catch(e) { if(e.code && e.code!=='ENOENT')throw e; }
  }
  if (!present) return 0;
  if (!points.length) throw Error('状态卡游标损坏或越界；保留输入等待核对，不从头重判');
  const verified = points.filter(p=>p.verified);
  return Math.max(...(verified.length ? verified : points).map(p=>p.offset));
}
function writeCursor(offset, directory = STATUS_DIR) {
  const value = {offset, stamp:cursorStamp(directory,offset), at:new Date().toISOString()};
  // Publish the same consumed boundary twice. A crash between renames cannot
  // make the reader prefer an older, still valid primary over the checkpoint.
  atomicState(path.join(directory,'spool.cursor.checkpoint.json'),value);
  atomicState(path.join(directory,'spool.cursor.json'),value);
}

const STATUS_PUSH_KEEPALIVE_MS = 15 * 60 * 1000;
let ticking = false;
let closing = false;
let controller;
let lastAckedVersion = null;
let lastAckedAt = 0;

async function tick(store) {
  if (ticking || closing) return;
  ticking = true;
  controller = new AbortController();
  const { signal } = controller;
  try {
    let offset = readCursor(store.directory);
    const { entries, starts, nextOffset } = readStatusSpool(store.directory, offset, true);
    if (!entries.length) {
      // Complete non-record lines have no activity to judge. Keep an unfinished tail unread.
      if (nextOffset > offset) writeCursor(nextOffset, store.directory);
      return;
    }
    // 顺序很要紧：先让判定器把本批里的「入睡」写进链，**再**按时间逐条跑活动——
    // 这样入睡之后的第一条发言才能正确闭合睡眠段（recordActivity 是唯一闭合入口）。
    // 反过来先跑活动，同批里的「我睡了」+ 后续发言会错过闭合，主人在账本上「长眠」。
    // 按实际行边界分批；只有判读及活动计时成功的前缀可推进。
    // durable 重放会重复把消息写进 spool，按 (at, chatId, text) 去重，避免同一事实反复进入提案或履历。
    const guardFile = path.join(store.directory, 'spool.protocol-retries.json');
    let guard = null;
    try { guard = JSON.parse(fs.readFileSync(guardFile,'utf8')); } catch(e){ if(e.code!=='ENOENT')throw e; }
    if (guard?.offset === offset && guard.attempts >= 3) { // durable hold: no further paid calls
      // 挂起只停付费判读，不停计时——和下面 provider 全败分支同一边界，
      // 卡住那批第一条信号之前的消息照常计时（之后的仍等判读，免得卡住的入睡解除后闭合不上）
      const first = entries.find((e) => e.signal && String(e.text || '').trim());
      const cutoff = String(first?.at || '');
      for (const entry of entries.slice().sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
        if (!entry.at || !cutoff || String(entry.at) >= cutoff) break;
        store.recordActivity(String(entry.at), { chatId: entry.chatId ?? null });
      }
      return;
    }
    const seen = new Set();
    const signals = entries.filter((e) => {
      if (!e.signal || !String(e.text || '').trim()) return false;
      const key = `${e.at}|${e.chatId}|${e.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let activityStart = 0;
    if (tierNames.length > 0) for (let i = 0; i < signals.length; i += MAX_BATCH_MESSAGES) {
      const batch = signals.slice(i, i + MAX_BATCH_MESSAGES)
        .map((e) => ({ text: e.text, at: e.at, chatId: e.chatId, evidenceContext: e.evidenceContext }));
      // Anchor to the oldest unprocessed signal, not batch length: new arrivals
      // must not reset the paid retry budget for an older broken response.
      const signature = require('node:crypto').createHash('sha256').update(JSON.stringify([offset,batch[0]])).digest('hex');
      if (guard?.signature === signature && guard.attempts >= 3) {
        log('[ingest] 状态提案连续截断，停止付费重试，输入已保留；核对后解除协议重试标记');
        return;
      }
      const result = await ingestOwnerMessages({ store, messages: batch, generate, log, signal });
      if (result.status === 'cancelled') {
        log(`[ingest] 放弃在途状态判定｜检查点 spool.offset=${offset}`);
        return;
      }
      log(`[ingest] batch=${batch.length} → ${result.status}${result.applied != null ? ` applied=${result.applied}/${result.total}` : ''}${result.reason ? ` (${result.reason})` : ''}`);
      if (result.status === 'error') {
        if (result.code === 'STATUS_PROTOCOL_INCOMPLETE') {
          const attempts = (guard?.signature === signature ? guard.attempts : 0) + 1;
          atomicState(guardFile,{offset, signature, attempts});
          if (attempts >= 3) log('[ingest] 协议失败达到三轮，保留未消费输入；修复后解除 spool.protocol-retries.json 标记');
        }
        // provider 全败：本轮不推进游标，整批下轮重试；已提交事实由耐久幂等识别。
        // 静默计时本身不需要模型。以前这里直接 return，lastActiveAt
        // 会冻到 provider 恢复为止，聊天进程却每轮都把这张卡注入给角色。现在把失败批
        // 第一条信号之前的消息照常计时——它们之前的信号都已入链，不会错过睡眠段闭合；
        // 下轮重放时 recordActivity 对不晚于 lastActiveAt 的时间是幂等的。
        const cutoff = String(batch[0]?.at || '');
        for (const entry of entries.slice(activityStart).sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
          if (!entry.at || !cutoff || String(entry.at) >= cutoff) break;
          store.recordActivity(String(entry.at), { chatId: entry.chatId ?? null });
        }
        return;
      }
      const nextSignal = signals[i + MAX_BATCH_MESSAGES];
      if (nextSignal) {
        // The next batch is not yet judged. Commit only the complete prefix;
        // after a restart it cannot be charged again for a completed batch.
        const end = entries.indexOf(nextSignal);
        for (const e of entries.slice(activityStart,end).sort((a,b)=>String(a.at).localeCompare(String(b.at)))) {
          if (e.at) store.recordActivity(String(e.at), {chatId: e.chatId ?? null});
        }
        activityStart = end;
        offset = starts[end];
        writeCursor(offset, store.directory);
      }
    }
    // 静默计时 + 睡眠段闭合：任何 owner 消息都算活跃，按时间升序逐条喂
    for (const entry of entries.slice(activityStart).sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
      if (entry.at) store.recordActivity(String(entry.at), { chatId: entry.chatId ?? null });
    }
    writeCursor(nextOffset, store.directory);
    if (guard) fs.rmSync(guardFile,{force:true});
  } catch (error) {
    log(`[tick] 异常（下一轮重试）：${diagnosticError(error)}`);
  } finally {
    // 仅在版本号递增、上次未送达或超过 15 分钟保活间隔时推送，避免无变更每分钟强推。
    try {
      if (!signal.aborted) {
        let currentVersion = null;
        try { currentVersion = JSON.parse(fs.readFileSync(store.file, 'utf8'))?.snapshotVersion ?? null; } catch (_) {}
        const nowMs = Date.now();
        const shouldPush = currentVersion !== lastAckedVersion || (nowMs - lastAckedAt) >= STATUS_PUSH_KEEPALIVE_MS;
        if (shouldPush) {
          const ack = await waitForRead(pushStatusSnapshot(store, { signal }), signal);
          if (ack?.status === 'ack') {
            lastAckedVersion = ack.version;
            lastAckedAt = nowMs;
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) log(`[hub-push] 未送达（下轮重试）：${diagnosticError(error)}`);
    }
    ticking = false;
  }
}

function main() {
  fs.mkdirSync(STATUS_DIR, { recursive: true, mode: 0o700 });
  const store = new StatusCardStore({ directory: STATUS_DIR, log });
  // ownerActivityTimes is persisted alongside the card; new activity is taken
  // from the unconsumed suffix in tick(). Never rebuild it by rereading old chat.
  log(`状态卡工作进程已启动｜pid=${process.pid}｜dir=${STATUS_DIR}｜tick=${TICK_MS}ms｜tiers=${tierNames.join('→') || '（无档位，仅静默计时）'}`);
  const timer = setInterval(() => tick(store), TICK_MS);
  let stopping;
  const close = () => {
    if (stopping) return stopping;
    closing = true;
    clearInterval(timer);
    controller?.abort();
    stopping = waitForWorkerStop(waitUntil(() => !ticking));
    return stopping;
  };
  const shutdown = () => close().then(stopped => {
    if (!stopped) log('[maintenance] 状态 worker 退出收尾超时');
    process.exit(stopped ? 0 : 1);
  }).catch(error => log(`[maintenance] ${diagnosticError(error)}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, shutdown);
  // 先接管停机信号再开始首轮，否则首轮请求刚发出时停机会被系统直接杀掉，走不到收尾。
  tick(store);
  return { close };
}

if (require.main === module) main();
module.exports = { main, tick, generate, readCursor, pushStatusSnapshot };
