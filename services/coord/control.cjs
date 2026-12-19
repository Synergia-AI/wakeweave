// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 停机控制的跨机通道。现有闸门（shared/downtime-gate.mjs 的 PauseGate）**一字不改**：桥照样只看自己 controlDir 里的
// PAUSED.json / RESUME.json。跨机只加两端：
// · 发送方在用户私聊命令处理器或控制工具所在的机器，issueRemoteControl() 提交目标控制目录所需的 JSON，
//     作为命令存进 coord（先持久化再返回），然后等目标机的 observed / consumed 回执。
//   · 目标机：runControlAgent() 长轮询自己的命令队列，把命令**原样落成文件**（pause → PAUSED.json；resume → publishResume 再删 PAUSED.json，
//     顺序与本机版一致），随即回 observed 回执；再盯桥自己写的 PAUSE-OBSERVED.json / resume-receipts，看到就回 consumed 回执（附内容）。
// 保证：命令不会静默丢——目标机不在线时命令留在 coord 队列里，发令端拿到的是「已入队、未观察」而不是「已暂停」；
//       游标持久化在目标机本地，重复投递是幂等的（同一内容再写一次文件）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const POLL_WAIT_MS = 25000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let gateModule = null;
async function gate() { if (!gateModule) gateModule = await import('../downtime-gate.mjs'); return gateModule; }

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  const dir = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };

function sameResumePayload(original, payload) {
  return Object.keys(payload).every(key =>
    key === 'observed' && payload[key] == null || JSON.stringify(original[key]) === JSON.stringify(payload[key]));
}

// Retrying a materialization must reuse its first observed snapshot. It must not
// manufacture another resume identity from an observation that changed later.
function retainedResume(controlDir, payload) {
  if (!payload?.txId) return null;
  const dir = path.join(controlDir, 'resume-pending');
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let found = null;
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const original = readJson(path.join(dir, name));
    if (original?.txId !== payload.txId) continue;
    const identity = crypto.createHash('sha256').update(JSON.stringify(original)).digest('hex');
    if (`${identity}.json` !== name || !sameResumePayload(original, payload))
      throw new Error('Retained resume transaction does not match its command');
    if (found) throw new Error('Resume command has multiple retained identities; no new materialization performed');
    found = { original, identity };
  }
  return found;
}

// 把一条命令落成文件。返回落地证据（写了哪些文件）。
async function materializeCommand(controlDir, command) {
  const { PAUSE_FILE, OBSERVED_FILE, publishResume } = await gate();
  const pauseFile = path.join(controlDir, PAUSE_FILE);
  if (command.kind === 'pause') {
    const current = readJson(pauseFile);
    if (current && current.recordId === command.payload.recordId) return { kind: 'pause', file: pauseFile, alreadyPresent: true };
    atomicWrite(pauseFile, command.payload);
    return { kind: 'pause', file: pauseFile, written: true };
  }
  if (command.kind === 'resume') {
    const retained = retainedResume(controlDir, command.payload);
    if (retained && await consumptionEvidence(controlDir, command)) {
      return { kind: 'resume', alreadyConsumed: true, resumeIdentity: retained.identity };
    }
    const observedFile = retained ? retained.original.observed : readJson(path.join(controlDir, OBSERVED_FILE));
    const observed = observedFile?.recordId === command.payload.recordId ? observedFile : null;
    // 与本机版同序：先 publishResume（含 retainResume 的不可变副本），再撤对应的 PAUSED.json。
    publishResume(controlDir, retained?.original ?? { ...command.payload, observed: command.payload.observed ?? observed });
    const currentPause = readJson(pauseFile);
    const pauseRemoved = currentPause != null && currentPause.recordId === command.payload.recordId;
    if (pauseRemoved) fs.rmSync(pauseFile);
    return { kind: 'resume', resumeFile: path.join(controlDir, 'RESUME.json'), pauseRemoved, observed };
  }
  return { kind: command.kind, ignored: true };
}

// 桥消费的证据：pause → PAUSE-OBSERVED.json 的 recordId 对上；resume → resume-receipts/<identity>.json 存在
async function consumptionEvidence(controlDir, command) {
  const { OBSERVED_FILE } = await gate();
  if (command.kind === 'pause') {
    const observed = readJson(path.join(controlDir, OBSERVED_FILE));
    return observed && observed.recordId === command.payload.recordId ? { pauseObserved: observed } : null;
  }
  if (command.kind === 'resume') {
    const dir = path.join(controlDir, 'resume-receipts');
    let files = []; try { files = fs.readdirSync(dir); } catch (_) { return null; }
    const payload = command.payload;
    if (!payload?.txId) return null;
    for (const f of files) {
      const receiptFile = path.join(dir, f);
      const r = readJson(receiptFile);
      if (!r) continue;
      // Current bridge receipts name the immutable resume, not just the pause record.
      // observed may have been filled at materialization time, so use the retained
      // transaction rather than recomputing its hash from today's observation.
      if (r.resumeIdentity) {
        if (!/^[a-f0-9]{64}$/.test(r.resumeIdentity) || f !== `${r.resumeIdentity}.json`) continue;
        const original = readJson(path.join(controlDir, 'resume-pending', f));
        if (!original || crypto.createHash('sha256').update(JSON.stringify(original)).digest('hex') !== r.resumeIdentity) continue;
        if (original.txId !== payload.txId || !sameResumePayload(original, payload)) continue;
      } else {
        // Compatibility with receipts that carried their transaction directly.
        // A shared recordId alone cannot identify a retry of the same pause.
        if ((r.txId ?? r.resume?.txId) !== payload.txId) continue;
        if (r.resume && !sameResumePayload(r.resume, payload)) continue;
      }
      return { resumeReceipt: r, file: receiptFile };
    }
    return null;
  }
  return null;
}

function createControlAgent({ client, target, controlDir, cursorFile = path.join(controlDir, 'coord-cursor.json'), log = () => {}, pollWaitMs = POLL_WAIT_MS, evidenceWindowMs = 30 * 60 * 1000, now = Date.now } = {}) {
  if (!client || !target || !controlDir) throw new Error('createControlAgent needs client, target, controlDir');
  const saved = readJson(cursorFile);
  let cursor = saved?.after || 0;
  let stopped = false;
  const watching = new Map((saved?.watching || []).map(item => [item.command.seq, item]));
  // Cursor and outstanding observations must become durable together. This is
  // observation state only: restoring it never materializes or replays a command.
  const saveCursor = (seq = cursor) => {
    atomicWrite(cursorFile, { after: seq, savedAt: now(), watching: [...watching.values()] });
    cursor = seq;
  };
  async function handle(command) {
    // After loss of a local cursor, the coordinator still knows what this
    // target already applied. Restore observation only; do not apply it again.
    if (command.consumedAt != null || command.observedAt != null) {
      if (command.consumedAt == null) watching.set(command.seq, { command, deadline: command.observedAt + evidenceWindowMs });
      else watching.delete(command.seq);
      saveCursor(command.seq);
      return;
    }
    const evidence = await materializeCommand(controlDir, command);
    await client.controlReceipt(command.seq, 'observed', { host: client.host, ...evidence });
    log(`[control-agent] ${target} ${command.kind} seq=${command.seq} materialized`);
    watching.set(command.seq, { command, deadline: now() + evidenceWindowMs });
    saveCursor(command.seq);
  }
  async function checkEvidence() {
    for (const [seq, { command, deadline }] of watching) {
      const evidence = await consumptionEvidence(controlDir, command);
      if (evidence) {
        try { await client.controlReceipt(seq, 'consumed', evidence); }
        catch (error) {
          // Rejection is not evidence that the bridge did not consume it.
          // Keep the durable watcher for transient 429/auth failures as well.
          log(`[control-agent] ${target} seq=${seq} consumed receipt not accepted: 协调操作失败`);
          continue;
        }
        watching.delete(seq);
        saveCursor();
        log(`[control-agent] ${target} seq=${seq} consumed by bridge`);
      } else if (now() > deadline) {
        watching.delete(seq);
        saveCursor();
        log(`[control-agent] ${target} seq=${seq} no bridge evidence within window`);
      }
    }
  }
  async function tick(waitMs = 0) {
    const { commands } = await client.controlPoll(target, cursor, waitMs);
    for (const c of commands) await handle(c);
    await checkEvidence();
    return commands.length;
  }
  let runningLoop = null;
  async function loop() {
    try {
      while (!stopped) {
        try { await tick(pollWaitMs); }
        catch (error) { log(`[control-agent] ${target} 协调操作失败`); await sleep(client.isUnavailable(error) ? 3000 : 1000); }
      }
    } finally { runningLoop = null; }
  }
  return {
    start: () => { stopped = false; if (!runningLoop) runningLoop = loop(); },
    stop: () => { stopped = true; },
    tick,
    get cursor() { return cursor; },
  };
}

// 发令端：先入队再等回执。返回 { command, observed, consumed, evidence }；等不到只说「未观察」，绝不说「已暂停」。
async function issueRemoteControl({ client, target, kind, payload, idemKey, waitFor = 'observed', waitMs = 15000 }) {
  const issued = await client.controlIssue(target, { kind, idemKey, payload });
  let command = issued.command;
  if (waitFor && !(waitFor === 'observed' ? command.observedAt : command.consumedAt)) command = await client.controlGet(command.seq, waitFor, waitMs);
  return { command, issued: issued.created, observed: Boolean(command.observedAt), consumed: Boolean(command.consumedAt), evidence: command.receipts };
}

// 发令端给 shared/downtime-control.mjs 用的 transport：pause/resume 走 coord 队列而不是本机文件；observed 从目标机的 consumed 回执里取。
function createCoordControlTransport({ client, targets = require('./load-deployment.cjs').controlTargets, waitMs = 15000 } = {}) {
  if (!client) throw new Error('createCoordControlTransport needs a coord client');
  const set = new Set(targets);
  return {
    kind: 'coord',
    handles: (target) => set.has(String(target)),
    async pause(target, payload, { idemKey = `${target}:pause:${payload.recordId}`, waitMs: w = waitMs } = {}) {
      const r = await issueRemoteControl({ client, target, kind: 'pause', payload, idemKey, waitFor: 'observed', waitMs: w });
      return { seq: r.command.seq, observed: r.observed, observedBy: r.command.observedBy, observedAt: r.command.observedAt, queued: true };
    },
    async resume(target, payload, { idemKey = `${target}:resume:${payload.txId}`, waitMs: w = waitMs } = {}) {
      const r = await issueRemoteControl({ client, target, kind: 'resume', payload, idemKey, waitFor: 'observed', waitMs: w });
      return { seq: r.command.seq, observed: r.observed, observedBy: r.command.observedBy, observedAt: r.command.observedAt, queued: true };
    },
    // 目标机上桥写的 PAUSE-OBSERVED.json 内容（经 consumed 回执带回）；没有就 null
    async observed(target, recordId = null) {
      const { command } = await client.controlLatest(target, 'pause');
      if (!command || (recordId && command.payload?.recordId !== recordId)) return null;
      const consumed = [...command.receipts].reverse().find((r) => r.stage === 'consumed' && r.detail?.pauseObserved);
      return consumed ? consumed.detail.pauseObserved : null;
    },
    // Existing read-only callers still get a boolean, but never infer a pause from queue intent.
    async isPaused(target) {
      const { command } = await client.controlLatest(target);
      return command?.kind === 'pause' && Boolean(command.observedAt);
    },
    async pauseState(target, recordId) {
      const { command } = await client.controlLatest(target);
      if (command?.kind !== 'pause' || command.payload?.recordId !== recordId) return null;
      return { seq: command.seq, queued: true, observed: Boolean(command.observedAt),
        consumed: Boolean(command.consumedAt), observedAt: command.observedAt, observedBy: command.observedBy };
    },
  };
}

module.exports = { createControlAgent, issueRemoteControl, createCoordControlTransport, materializeCommand, consumptionEvidence, POLL_WAIT_MS };
