// SPDX-License-Identifier: AGPL-3.0-only
// 停机协议的中央控制事务
//
// 两条控制命令 pauseBridge / resumeBridge（外加只读 bridgeStatus）。桥的用户私聊处理器
// 与本机 scripts/bridge-control.mjs 都只调用这里，不各自实现。
//
// 一次事务做的事（顺序就是落盘顺序，任何一步失败都记 pausing/error 或 resuming/error，不许报「完成」）：
//   pause  : 校验目标在支持停机控制的桥名单内 → 查 Telegram 更新编号的幂等记录 → 拿独占锁
//            → journal 记 pausing → 写目标桥 controlDir/PAUSED.json（桥据此停生成、留收件）
//            → downtime.json 追加 paused 记录 → render 状态页与 ⛔ 守卫文件 → journal 记 paused
//   resume : 同样的锁与幂等 → 固定 6 小时规则分类（> 6h = digest，≤ 6h = replay）
//            → digest 模式下按停机窗口从该桥的全量归档生成补读 digest（失败只标 partial，不阻断恢复）
//            → 写 RESUME.json（桥据此给 hold 的记录定终态）→ 删 PAUSED.json
//            → 记录改 resumed → render（守卫文件随之撤销）→ journal 记 resumed
// 首版 pause 不做任何 launchd 操作：三座桥的「停生成」都靠闸门，收件层靠构造保住；
// 释放内存需要停止宿主，留给已批准的停机韧性工程。
//
// 状态 JSON 只记事实，不带可执行指令；reason 限长、去控制字符，存 JSON 不存 Markdown。

import identity from '../../core/contracts/runtime-identity.cjs';
import fs from 'node:fs';
import { readFileLines } from '../../core/durable/file-lines.js';

const { runtimeName } = identity;
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PROJECT_ROOT, DEFAULT_PATHS, DowntimeError, loadJson, validateProfiles, validateTruth, activeRecord, render, shareWithFamily,
} from './downtime-status.mjs';
import { CATEGORIES, buildDigest, loadScope, writeDigestFiles, readRawUpdateArchive, readSessionDurableInbox, isoCst, formatCst } from './downtime-digest.mjs';
import { PAUSE_FILE, RESUME_FILE, OBSERVED_FILE, expandHome, publishResume, PauseGate } from './downtime-gate.mjs';

export const COMMAND_TARGETS = Object.freeze(['peerAKey', 'peerBKey', 'peerCKey'].map(runtimeName));
export const CATCHUP_THRESHOLD_HOURS = 6; // 用户批准的固定补读阈值。
export const REASON_MAX = 200;
export const LOCK_STALE_MS = 120_000;

export function controlPaths(root = PROJECT_ROOT) {
  return {
    root,
    truth: path.join(root, 'downtime.json'),
    profiles: path.join(root, 'shared', 'downtime-bridge-profiles.json'),
    status: path.join(root, 'DOWNTIME_STATUS.md'),
    journal: path.join(root, 'downtime.journal.jsonl'),
    lock: path.join(root, 'downtime.lock'),
    digests: path.join(root, 'downtime-digests'),
    scope: path.join(root, 'shared', 'downtime-catchup-scope.json'),
  };
}

// resume 按窗口生成 digest，从对应桥的全量归档读取。
export const DEFAULT_READERS = Object.freeze({
  [runtimeName('peerAKey')]: ({ root, stream }) => readRawUpdateArchive(path.join(root, runtimeName('peerARawArchive')), { stream }),
  // 按 {archivedAt, updateId, update} 逐行归档，先 fsync 再推进 offset。
  [runtimeName('peerCKey')]: ({ root, stream }) => readRawUpdateArchive(path.join(root, runtimeName('peerCRawArchive')), { stream, kind: `${runtimeName('peerCKey')}-raw-jsonl` }),
  [runtimeName('peerBKey')]: () => readSessionDurableInbox(expandHome(runtimeName('peerBInbox'))),
});

export const PERSONAS = Object.freeze(Object.fromEntries(['A', 'B', 'C'].map(peer => [runtimeName(`peer${peer}Key`), runtimeName(`peer${peer}Display`)])));

export function sanitizeReason(reason) {
  if (typeof reason !== 'string') return '';
  // 去掉 C0 控制字符与 DEL（用转义写法，源码里不留裸控制字符），折叠空白，限长
  const cleaned = reason.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > REASON_MAX ? cleaned.slice(0, REASON_MAX) + '…' : cleaned;
}

export function assertTarget(target) {
  if (!COMMAND_TARGETS.includes(target)) {
    throw new DowntimeError(`目标只能是 ${COMMAND_TARGETS.join(' / ')}，收到：${target}`, { code: 'bad-target' });
  }
}

// ---------- journal / lock ----------

function appendJournal(paths, event) {
  fs.mkdirSync(path.dirname(paths.journal), { recursive: true });
  const fd = fs.openSync(paths.journal, 'a');
  try {
    fs.writeSync(fd, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  shareWithFamily(paths.journal);
}

function* journalEvents(paths) {
  if (!fs.existsSync(paths.journal)) return;
  let line = 0;
  for (const { raw } of readFileLines(paths.journal)) {
    if (!raw.length) continue;
    line++;
    try { yield JSON.parse(raw.toString('utf8')); }
    catch (error) { throw new DowntimeError(`${paths.journal} 第 ${line} 行损坏：${error.message}`); }
  }
}

export function readJournal(paths) {
  return Array.from(journalEvents(paths));
}

function findCompleted(paths, updateId) {
  if (updateId === undefined || updateId === null) return null;
  let latest = null;
  for (const event of journalEvents(paths)) {
    if (event.updateId === updateId && ['paused', 'resumed', 'noop'].includes(event.phase)) latest = event;
  }
  return latest;
}

// Every contender publishes a unique ticket before checking peers. It keeps that ticket
// through release, so two reclaimers cannot unlink different generations at the shared pathname.
// Ticket names are never reused; even parallel cleanup of dead tickets is harmless.
function acquireLock(paths, txId) {
  const dir = path.dirname(paths.lock), prefix = path.basename(paths.lock) + '.ticket-';
  fs.mkdirSync(dir, { recursive: true });
  const token = crypto.randomUUID(), identity = process.pid + '-' + token;
  const own = prefix + identity + '.lock'; // Same Syncthing exclusion as downtime.lock.
  const ticket = path.join(dir, own);
  const busy = () => new DowntimeError('另一个控制事务正在进行，或旧锁归属待核对', { code: 'busy' });
  const remove = file => { try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
  const dead = pid => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  };
  const fd = fs.openSync(ticket, 'wx', 0o644);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify({txId, pid: process.pid, at: Date.now(), token}));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || name === own) continue;
      const match = /^(\d+)-[a-f0-9-]{36}\.lock$/.exec(name.slice(prefix.length));
      if (!match || !dead(Number(match[1]))) throw busy();
      remove(path.join(dir, name));
    }
    // Preserve the old lock contract, but incomprehensible or live holders never time out.
    // A hard link publishes an already-complete record in one exclusive filesystem operation.
    try { fs.linkSync(ticket, paths.lock); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder;
      try { holder = JSON.parse(fs.readFileSync(paths.lock, 'utf8')); }
      catch (err) { if (err.code && err.code !== 'ENOENT') throw err; throw busy(); }
      if (!dead(holder?.pid)) throw busy();
      remove(paths.lock);
      fs.linkSync(ticket, paths.lock);
    }
    let released = false;
    return () => {
      if (released) return;
      try {
        let holder;
        try { holder = JSON.parse(fs.readFileSync(paths.lock, 'utf8')); }
        catch (e) { if (e.code && e.code !== 'ENOENT') throw e; }
        if (holder?.token === token) remove(paths.lock);
      } finally { remove(ticket); released = true; }
    };
  } catch (err) { remove(ticket); throw err; }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
  shareWithFamily(file);
}

function writeTruth(paths, truth) {
  atomicWriteJson(paths.truth, { ...truth, updatedAt: isoCst() });
}

function loadContext(paths) {
  const profiles = validateProfiles(loadJson(paths.profiles));
  const truth = validateTruth(loadJson(paths.truth), profiles);
  return { profiles, truth };
}

function controlDirOf(profiles, target, root) {
  const dir = profiles.bridges[target]?.controlDir;
  if (!dir) throw new DowntimeError(`档案里 ${target} 没有 controlDir，不能下控制命令`, { code: 'no-control-dir' });
  const expanded = expandHome(dir);
  return path.isAbsolute(expanded) ? expanded : path.join(root, expanded);
}

function nextRecordId(truth, target, nowMs) {
  const base = `dt-${formatCst(Math.floor(nowMs / 1000), { withYear: true }).slice(0, 10).replace(/-/g, '')}-${target}`;
  const taken = new Set(truth.records.map(r => r.id));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 100; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  throw new DowntimeError('同一天同一桥停机次数异常', { code: 'id-exhausted' });
}

const describeVia = via => via?.kind === 'telegram'
  ? `Telegram 私聊（update ${via.updateId ?? '?'}，user ${via.userId ?? '?'}）`
  : via?.kind === 'cli' ? `本机 CLI（${via.user ?? process.env.USER ?? 'unknown'}）` : '未知入口';

// ---------- pause ----------

// 目标桥不在本机时，PAUSED/RESUME 经协调服务投递到目标机（shared/coord/control.cjs 的
// createCoordControlTransport）。缺省 null = 原样写本机文件，行为一字不变。远程时只有拿到目标机 observed 回执才叫
// paused/resumed；没等到就是 *-pending（命令已入队，真源已记，回复里明说「未观察」）。
export async function pauseBridge({ target, reason, decidedBy = runtimeName('ownerDisplay'), decision, requestedVia = { kind: 'cli' }, now = Date.now(), root = PROJECT_ROOT, transport = null }) {
  assertTarget(target);
  const paths = controlPaths(root);
  const txId = crypto.randomUUID();
  const updateId = requestedVia?.updateId ?? null;
  const prior = findCompleted(paths, updateId);
  if (prior) return { ...prior.result, idempotent: true, txId: prior.txId };
  const cleanReason = sanitizeReason(reason);
  if (!cleanReason) throw new DowntimeError(`/bridge_pause 需要理由：/bridge_pause <${COMMAND_TARGETS.join('|')}> <理由>`, { code: 'no-reason' });

  const release = acquireLock(paths, txId);
  let stage = 'pausing';
  try {
    const { profiles, truth } = loadContext(paths);
    const controlDir = controlDirOf(profiles, target, root);
    const existing = activeRecord(truth, target);
    const pauseFile = path.join(controlDir, PAUSE_FILE);
    const remote = Boolean(transport && transport.handles(target));
    const priorPause = existing && remote ? await transport.pauseState(target, existing.id) : null;
    if (existing && (remote ? priorPause : fs.existsSync(pauseFile))) {
      const result = { status: remote && !priorPause.observed ? 'paused-pending' : 'already-paused',
        target, recordId: existing.id, since: existing.since, ...(remote ? { remote: priorPause } : {}) };
      appendJournal(paths, { phase: 'noop', txId, target, updateId, via: requestedVia, result });
      return { ...result, txId };
    }
    appendJournal(paths, { phase: 'pausing', txId, target, updateId, via: requestedVia, reason: cleanReason });

    const recordId = existing?.id ?? nextRecordId(truth, target, now);
    const since = existing?.since ?? isoCst(now);
    // 1. 先让桥停生成（PAUSED.json 一落盘，闸门就生效；远程目标 = 命令先持久化进 coord，再等目标机落地回执）
    const pausePayload = { schema: `${runtimeName('projectNamespace')}.downtime-pause/1`, recordId, target, pausedAt: since, reason: cleanReason, decidedBy, txId, via: requestedVia };
    let remoteResult = null;
    if (remote) { stage = 'pausing/remote'; remoteResult = await transport.pause(target, pausePayload); }
    else atomicWriteJson(pauseFile, pausePayload);
    // 2. 再写真源（若上次事务半途失败、pause 文件已在而记录没写，这里补齐）
    stage = 'pausing/truth';
    if (!existing) {
      truth.records.push({
        id: recordId, bridge: target, state: 'paused', since, sinceDetail: `${formatCst(Math.floor(now / 1000), { withYear: true })} 东八区`,
        decidedBy, decision: decision ?? cleanReason, reason: cleanReason,
        executedBy: requestedVia?.kind === 'telegram' ? `${runtimeName('agentDisplay')} 控制面（handler 层）` : '本机 CLI scripts/bridge-control.mjs',
        resumeCondition: `${runtimeName('ownerDisplay')} 发 /bridge_resume ${target}（或本机 CLI resume ${target}）`,
        pauseMode: 'gate', disabledUnits: [],
        stateAtStop: ['闸门模式：poller 照常收件并 durable 落盘，不进模型；未停任何 launchd 单元（内存未释放）',
          ...(remote ? [remoteResult?.observed ? `跨机：命令经 coord 送达目标机并已落地（${remoteResult.observedBy ?? '?'} 观察）` : '跨机：命令已入 coord 队列，目标机尚未观察（它上线时会自动落地）'] : [])],
        via: describeVia(requestedVia), evidence: ['downtime.journal.jsonl'], resumedAt: null,
      });
      validateTruth(truth, profiles);
      writeTruth(paths, truth);
    }
    // 3. 公告：状态页 + 该桥目录的 ⛔ 守卫文件
    stage = 'pausing/render';
    const rendered = render({ truth, profiles, root, statusPath: paths.status, now });
    const result = { status: remote && !remoteResult?.observed ? 'paused-pending' : 'paused', target, recordId, since, reason: cleanReason, pauseFile: remote ? null : pauseFile,
      remote: remote ? remoteResult : null, guard: rendered.actions.find(a => a.kind === 'guard' && a.bridge === target)?.action ?? null };
    appendJournal(paths, { phase: 'paused', txId, target, updateId, via: requestedVia, result });
    return { ...result, txId };
  } catch (error) {
    appendJournal(paths, { phase: `${stage}/error`, txId, target, updateId, via: requestedVia, error: String(error?.message ?? error) });
    throw new DowntimeError(`pause ${target} 在 ${stage} 阶段失败：${error?.message ?? error}（已记 journal，未宣布完成）`, { code: 'partial', txId, stage });
  } finally {
    release();
  }
}

// ---------- resume ----------

export function classifyRecovery({ since, now }) {
  const hours = (now - Date.parse(since)) / 3600000;
  return { hours: Math.round(hours * 100) / 100, mode: hours > CATCHUP_THRESHOLD_HOURS ? 'digest' : 'replay', thresholdHours: CATCHUP_THRESHOLD_HOURS };
}

export async function resumeBridge({ target, requestedVia = { kind: 'cli' }, now = Date.now(), root = PROJECT_ROOT, readers = DEFAULT_READERS, generateDigest = true, transport = null }) {
  assertTarget(target);
  const paths = controlPaths(root);
  const txId = crypto.randomUUID();
  const updateId = requestedVia?.updateId ?? null;
  const prior = findCompleted(paths, updateId);
  if (prior) return { ...prior.result, idempotent: true, txId: prior.txId };

  const release = acquireLock(paths, txId);
  let stage = 'resuming';
  try {
    const { profiles, truth } = loadContext(paths);
    const controlDir = controlDirOf(profiles, target, root);
    const pauseFile = path.join(controlDir, PAUSE_FILE);
    let record = activeRecord(truth, target);
    const remote = Boolean(transport && transport.handles(target));
    const pauseFilePresent = remote ? false : fs.existsSync(pauseFile);
    // 原窗口首次生成失败后，新的 /bridge_resume 命令可重试同一主包；不能把窗口扩到重试时刻。
    const recoveryRetry = !record && !pauseFilePresent
      ? [...truth.records].reverse().find(item => item.bridge === target && item.state === 'resumed'
        && item.recoveryMode === 'digest' && (item.digestError || !item.digestId)) : null;
    if (recoveryRetry) record = recoveryRetry;
    if (!record && !pauseFilePresent) {
      const result = { status: 'not-paused', target };
      appendJournal(paths, { phase: 'noop', txId, target, updateId, via: requestedVia, result });
      return { ...result, txId };
    }
    appendJournal(paths, { phase: 'resuming', txId, target, updateId, via: requestedVia });
    const since = record?.since ?? JSON.parse(fs.readFileSync(pauseFile, 'utf8')).pausedAt;
    const resumedAt = recoveryRetry ? recoveryRetry.resumedAt : isoCst(now);
    const recovery = classifyRecovery({ since, now: Date.parse(resumedAt) });
    const observed = remote
      ? await transport.observed(target, record?.id ?? null).catch(() => null)
      : (() => { try { return JSON.parse(fs.readFileSync(path.join(controlDir, OBSERVED_FILE), 'utf8')); } catch { return null; } })();

    // digest：从该桥的全量归档按停机窗口生成；失败不阻断恢复，但结果必须标 partial
    let digestId = null;
    let digestError = null;
    let digestSummary = null;
    if (recovery.mode === 'digest' && generateDigest) {
      stage = 'resuming/digest';
      try {
        const reader = readers[target];
        if (!reader) throw new DowntimeError(`${target} 还没有归档读取器，digest 需稍后用 scripts/generate-downtime-digest.mjs 补生成`);
        const archive = reader(reader === DEFAULT_READERS[target] ? { root, stream: true } : { root });
        const scope = loadScope(paths.scope);
        const result = buildDigest({ updates: archive.updates, window: { start: since, end: resumedAt }, scope, persona: PERSONAS[target], bridge: target, source: archive.source });
        // 跨机时本机归档不一定是目标机那份（可能是冻结的镜像）。窗口内一条更新都没有就说不清，
        // 不写空包、不报成功，记 digestError 走 partial；真修（目标桥本机生成）另议。
        const { scannedUpdates, excluded } = result.manifest;
        if (remote && scannedUpdates - excluded.outsideWindow - excluded.undated === 0) {
          throw new DowntimeError(`跨机恢复：发令端本机读到的 ${target} 归档在停机窗口内一条更新都没有，确认不了读的是目标机那份；本次未生成补读包，停机期间的群消息仍留在 ${target} 那边，需在它所在机器补生成`);
        }
        const written = writeDigestFiles(result, paths.digests);
        digestId = result.digestId;
        digestSummary = { items: result.manifest.digestItemCount, owner: result.manifest.ownerMessages, external: result.manifest.excluded.external, estimatedTokens: result.manifest.estimatedTokens, written: written.written };
      } catch (error) {
        digestError = String(error?.message ?? error);
        appendJournal(paths, { phase: 'resuming/digest-error', txId, target, updateId, error: digestError });
      }
    }

    // 先写恢复指令，再撤 pause 文件：桥看到 PAUSED 消失时 RESUME 已经在
    stage = remote ? 'resuming/remote' : 'resuming/control-files';
    const resumePayload = {
      schema: `${runtimeName('projectNamespace')}.downtime-resume/1`, recordId: record?.id ?? null, target, resumedAt, mode: recovery.mode,
      thresholdHours: recovery.thresholdHours, pausedHours: recovery.hours, window: { start: since, end: resumedAt },
      digestId, digestError, observed, txId,
    };
    let remoteResume = null;
    if (remote) remoteResume = await transport.resume(target, resumePayload);
    else {
      publishResume(controlDir, resumePayload);
      if (fs.existsSync(pauseFile)) fs.rmSync(pauseFile);
    }

    stage = 'resuming/truth';
    if (record) {
      record.state = 'resumed';
      record.until = resumedAt;
      record.resumedAt = resumedAt;
      record.resumeDecision = `恢复：${describeVia(requestedVia)}`;
      record.recoveryMode = recovery.mode;
      record.pausedHours = recovery.hours;
      if (digestId) record.digestId = digestId;
      if (digestError) record.digestError = digestError;
      else if (digestId) delete record.digestError;
      if (observed) record.observedAtStop = observed;
      delete record.resumeCondition;
      record.stateAtResume = [
        `停机 ${recovery.hours} 小时 → ${recovery.mode === 'digest' ? `超过 ${CATCHUP_THRESHOLD_HOURS} 小时：${CATEGORIES.home}/${CATEGORIES.lounge}不逐条回复，进 digest${digestId ? ` ${digestId}` : '（生成失败，待补）'}` : `未超过 ${CATCHUP_THRESHOLD_HOURS} 小时：按正常路径回放`}；私聊逐条恢复；外群已在停机期间标终态弃读`,
        ...(observed ? [`桥察觉暂停时 offset=${observed.offset ?? '?'}，effectiveFromUpdateId=${observed.effectiveFromUpdateId ?? '?'}`] : ['桥未写 PAUSE-OBSERVED.json（可能未加载闸门版本）']),
      ];
      validateTruth(truth, profiles);
      writeTruth(paths, truth);
    }
    stage = 'resuming/render';
    render({ truth, profiles, root, statusPath: paths.status, now });

    const result = { status: digestError ? 'resumed-partial' : (remote && !remoteResume?.observed ? 'resumed-pending' : 'resumed'), recoveryRetry: Boolean(recoveryRetry), target, recordId: record?.id ?? null, since, resumedAt, mode: recovery.mode, pausedHours: recovery.hours, digestId, digestSummary, digestError, partial: Boolean(digestError), remote: remote ? remoteResume : null };
    appendJournal(paths, { phase: 'resumed', txId, target, updateId, via: requestedVia, result });
    return { ...result, txId };
  } catch (error) {
    appendJournal(paths, { phase: `${stage}/error`, txId, target, updateId, via: requestedVia, error: String(error?.message ?? error) });
    throw new DowntimeError(`resume ${target} 在 ${stage} 阶段失败：${error?.message ?? error}（已记 journal，未宣布完成）`, { code: 'partial', txId, stage });
  } finally {
    release();
  }
}

// ---------- status（只读） ----------

// 传了 transport（跨机发令端）时返回 Promise：跨机目标不看本机文件（本机没有它的闸门），
// 改读 coord 里最新命令的落地回执；读不到就写「状态未知」，不报故障。不传 transport 时同步返回，一字不变。
export function bridgeStatus({ root = PROJECT_ROOT, now = Date.now(), transport = null } = {}) {
  if (!transport) return statusFrom({ root, now, remote: null });
  return (async () => {
    const { truth, profiles } = loadContext(controlPaths(root));
    const remote = {};
    for (const id of Object.keys(profiles.bridges)) {
      if (!transport.handles(id)) continue;
      const record = activeRecord(truth, id);
      try { remote[id] = { state: record ? await transport.pauseState(id, record.id) : null }; }
      catch (error) { remote[id] = { error: String(error?.message ?? error) }; }
    }
    return statusFrom({ root, now, remote });
  })();
}

function statusFrom({ root, now, remote }) {
  const paths = controlPaths(root);
  const { profiles, truth } = loadContext(paths);
  const bridges = [];
  for (const [id, profile] of Object.entries(profiles.bridges)) {
    const record = activeRecord(truth, id);
    const far = remote?.[id] ?? null;
    let controlDir = null, pauseFile = null, observed = null, resumePending = null, recoveryRecords = [], recoveryError = null;
    const problems = [], notes = [];
    if (far) {
      if (!record) { /* 运行中的跨机桥：本机看不到它的恢复事务，不推断 */ }
      else if (far.error) notes.push(`跨机：读不到 coord（${far.error}），目标机闸门状态未知`);
      else if (!far.state) notes.push('跨机：coord 里最新命令不是这次暂停，目标机闸门状态未知');
      else if (!far.state.observed) problems.push('跨机：暂停命令已入队，目标机尚未落地闸门文件（桥可能仍在生成；它上线时会自动落地）');
      else if (!far.state.consumed) notes.push('跨机：目标机已落地闸门文件；桥有没有察觉（PAUSE-OBSERVED）还没有回执');
      pauseFile = far.state?.observed ? { recordId: record?.id } : null;
    } else if (profile.controlDir) {
      controlDir = controlDirOf(profiles, id, root);
      const p = path.join(controlDir, PAUSE_FILE);
      pauseFile = fs.existsSync(p) ? (() => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return { corrupt: true }; } })() : null;
      const o = path.join(controlDir, OBSERVED_FILE);
      observed = fs.existsSync(o) ? (() => { try { return JSON.parse(fs.readFileSync(o, 'utf8')); } catch { return { corrupt: true }; } })() : null;
      try {
        recoveryRecords = new PauseGate({ controlDir, bridge: id }).resumes({ promoteLegacy: false });
        resumePending = recoveryRecords.length > 0;
      } catch (error) { resumePending = true; recoveryError = error.message; }
    }
    if (recoveryError) problems.push(`恢复事务待核对：${recoveryError}`);
    if (resumePending) problems.push(`恢复分类尚未完成（${recoveryRecords.length} 份事务待确认）`);
    if (!far && record && profile.commandTarget && !pauseFile) problems.push('真源停机中但 PAUSED.json 不在（桥可能仍在生成）');
    if (!far && !record && pauseFile) problems.push('PAUSED.json 在但真源无 paused 记录（上次事务半途失败？再 pause 一次可补齐）');
    if (!far && pauseFile && record && pauseFile.recordId !== record.id) problems.push(`PAUSED.json 记录 ${pauseFile.recordId} ≠ 真源 ${record.id}`);
    if (!far && record && pauseFile && !observed) problems.push('桥尚未写 PAUSE-OBSERVED.json（闸门未加载或还没收到下一条消息）');
    bridges.push({
      bridge: id, displayName: profile.displayName, commandTarget: Boolean(profile.commandTarget),
      state: record ? 'paused' : 'running', recordId: record?.id ?? null, since: record?.since ?? null,
      pausedHours: record ? Math.round(((now - Date.parse(record.since)) / 3600000) * 10) / 10 : null,
      reason: record?.reason ?? null, pauseMode: record?.pauseMode ?? (record ? 'launchd' : null),
      pauseFile: Boolean(pauseFile), observed: observed && !observed.corrupt ? { offset: observed.offset, effectiveFromUpdateId: observed.effectiveFromUpdateId, observedAt: observed.observedAt } : null,
      resumePending, recoveryPendingCount: recoveryRecords.length, problems, notes,
    });
  }
  return { generatedAt: isoCst(now), bridges };
}

// 给 Telegram 回复用的短文本（纯文本，不用 Markdown，避免 reason 里的符号被解释）
export function formatStatusReply(status) {
  const lines = [`🚦 桥状态 ${status.generatedAt}`];
  for (const b of status.bridges) {
    const head = b.state === 'paused' ? `⏸ ${b.displayName} 停机 ${b.pausedHours}h（${b.reason}）` : `✅ ${b.displayName} 运行中`;
    const tail = (b.problems.length ? `  ⚠ ${b.problems.join('；')}` : '') + (b.notes?.length ? `  ℹ ${b.notes.join('；')}` : '');
    lines.push(head + (b.commandTarget ? '' : '  [不可控]') + tail);
  }
  return lines.join('\n');
}

export function formatPauseReply(r) {
  if (r.status === 'already-paused') return `${r.target} 已经在停机中（${r.recordId}，自 ${r.since}）${r.idempotent ? '，这条命令之前已处理' : ''}`;
  if (r.status === 'paused-pending') return `⏳ ${r.target} 的暂停命令已入队（${r.recordId}），但目标机**还没观察到**（它不在线或隧道断了）——它上线时会自动落地。真源已记；恢复：/bridge_resume ${r.target}`;
  const where = r.remote ? `\n跨机：${r.remote.observedBy ?? '目标机'} 已落地闸门文件` : '';
  return `⏸ ${r.target} 已暂停生成（${r.recordId}）${where}\n收件层继续落盘；状态页与守卫文件已更新。恢复：/bridge_resume ${r.target}${r.idempotent ? '\n（这条命令之前已处理，未重复执行）' : ''}`;
}

export function formatResumeReply(r) {
  if (r.status === 'not-paused') return `${r.target} 本来就在运行，没有可恢复的停机`;
  const head = `▶ ${r.target} 已恢复（停机 ${r.pausedHours} 小时，${r.mode === 'digest' ? `超过 ${CATCHUP_THRESHOLD_HOURS} 小时：群消息不逐条回` : `未超过 ${CATCHUP_THRESHOLD_HOURS} 小时：正常回放`}）`;
  const digest = r.mode === 'digest'
    ? (r.digestId
      ? `\n📦 补读 digest：${r.digestId}（${r.digestSummary?.items ?? '?'} 条，你 ${r.digestSummary?.owner ?? '?'} 条，≈${r.digestSummary?.estimatedTokens ?? '?'} tokens）\n让他读：在他的私聊发 /catchup ${r.digestId}`
      : `\n⚠ 恢复完成但 digest 生成失败：${r.digestError}\n请稍后用 node scripts/generate-downtime-digest.mjs 补生成（归档没丢）`)
    : '';
  const pending = r.status === 'resumed-pending' ? '\n⏳ 跨机：恢复指令已入队，目标机还没观察到（它上线时会自动落地）' : (r.remote ? `\n跨机：${r.remote.observedBy ?? '目标机'} 已落地恢复指令` : '');
  return head + digest + pending + (r.idempotent ? '\n（这条命令之前已处理，未重复执行）' : '');
}
