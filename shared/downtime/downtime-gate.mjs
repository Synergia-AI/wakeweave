// SPDX-License-Identifier: AGPL-3.0-only
// 桥侧停机闸门
//
// 控制面（shared/downtime-control.mjs）在各桥的 controlDir 里写两种文件：
//   PAUSED.json  —— 存在即「停生成、留收件」：桥照常轮询、照常 durable 落盘、照常推进 offset，
//                   但任何消息都不进模型队列；外群按规则直接标终态 downtime_external_discarded，
//                   内部群/访客群与私聊只落盘保留（hold），等恢复时分类。
//   RESUME.json  —— 恢复指令：{ mode: 'digest' | 'replay', window, digestId, recordId }。
//                   mode=digest（停机 > 6 小时）：窗口内被 hold 的内部群/访客群记录标 downtime_digest_included，
//                   不逐条回复；私聊照常逐条恢复。mode=replay（≤ 6 小时）：全部按正常路径回放。
// 桥在察觉 PAUSED 时写一份 PAUSE-OBSERVED.json（自己的 offset / 最后 update_id / 时间），
// 供控制面对账（状态里记 effectiveFromUpdateId / offset / pausedAt，不能只靠墙钟）。
//
// 这层只读控制指令，持久化本桥 observed / 恢复事务 / 完成收据；不做 launchd 操作。
// 文件每次 stat 一下（几微秒），不用轮询定时器，避免给桥再加一个后台循环。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { classifyUpdate, DISPOSITION } from './downtime-digest.mjs';

export const PAUSE_FILE = 'PAUSED.json';
export const RESUME_FILE = 'RESUME.json';
export const OBSERVED_FILE = 'PAUSE-OBSERVED.json';
export const GATE_DISPOSITION = Object.freeze({
  ...DISPOSITION,
  hold: 'downtime_hold',           // 内部群/访客群/私聊：停机期间只落盘，恢复时分类
  ignored: 'downtime_ignored',     // 非 message / 空服务消息：停机期间直接终态
});

export const expandHome = p => (typeof p === 'string' && p.startsWith('~/')) ? path.join(os.homedir(), p.slice(2)) : p;

function readJsonOrNull(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    // 控制文件损坏：宁可当作「仍在暂停」也不能放消息进模型——fail-closed
    return { corrupt: true, error: String(error.message ?? error), file };
  }
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  const dir = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

const resumeIdentity = resume => crypto.createHash('sha256').update(JSON.stringify(resume)).digest('hex');

// 每份恢复指令独立持久化；RESUME.json 仅是兼容旧桥的最新指针，不能覆盖前一事务的欠账。
export function publishResume(controlDir, resume) {
  const gate = new PauseGate({ controlDir, bridge: resume.target ?? 'unknown' });
  const previous = readJsonOrNull(gate.resumeFile);
  if (previous?.corrupt) throw new Error(`${gate.resumeFile} 损坏：${previous.error}`);
  if (previous) gate.retainResume(previous);
  gate.retainResume(resume);
  atomicWrite(gate.resumeFile, resume);
}

export class PauseGate {
  constructor({ controlDir, bridge }) {
    if (!controlDir || !bridge) throw new Error('PauseGate 需要 controlDir 与 bridge');
    this.controlDir = expandHome(controlDir);
    this.bridge = bridge;
    this.pauseFile = path.join(this.controlDir, PAUSE_FILE);
    this.resumeFile = path.join(this.controlDir, RESUME_FILE);
    this.observedFile = path.join(this.controlDir, OBSERVED_FILE);
    this.resumeDir = path.join(this.controlDir, 'resume-pending');
    this.receiptDir = path.join(this.controlDir, 'resume-receipts');
    this.progressDir = path.join(this.controlDir, 'resume-progress');
    this.lastObservedRecordId = null;
  }

  // 每次调用都 stat；paused=true 的判定是 fail-closed 的（文件损坏也算暂停）
  state() {
    const pause = readJsonOrNull(this.pauseFile);
    const resume = readJsonOrNull(this.resumeFile);
    if (pause && pause.corrupt) return { paused: true, corrupt: true, pause, resume: null };
    return { paused: Boolean(pause), pause, resume: resume && !resume.corrupt ? resume : null, resumeCorrupt: Boolean(resume?.corrupt) };
  }

  isPaused() { return this.state().paused; }

  // 桥察觉暂停时记录自己的视角：offset / 最后 update_id / 时间。同一条记录只写一次。
  markObserved({ offset = null, lastUpdateId = null, now = Date.now() } = {}) {
    const { pause } = this.state();
    if (!pause || pause.corrupt) return null;
    if (this.lastObservedRecordId === pause.recordId) return null;
    const existing = readJsonOrNull(this.observedFile);
    if (existing && !existing.corrupt && existing.recordId === pause.recordId) { this.lastObservedRecordId = pause.recordId; return existing; }
    const observed = { recordId: pause.recordId, bridge: this.bridge, observedAt: new Date(now).toISOString(), offset, effectiveFromUpdateId: lastUpdateId };
    atomicWrite(this.observedFile, observed);
    this.lastObservedRecordId = pause.recordId;
    return observed;
  }

  retainResume(resume) {
    const identity = resumeIdentity(resume);
    const file = path.join(this.resumeDir, `${identity}.json`);
    if (!fs.existsSync(file)) atomicWrite(file, resume);
    return { ...resume, resumeIdentity: identity, resumeFile: file };
  }

  // 兼容旧 RESUME 文件：先复制到不可变事务文件。崩溃、后续 pause/resume 都不能耗尽旧指令。
  resumes({ includeCompleted = false, promoteLegacy = true } = {}) {
    const current = readJsonOrNull(this.resumeFile);
    if (current?.corrupt) throw new Error(`${this.resumeFile} 损坏：${current.error}`);
    if (current && promoteLegacy) this.retainResume(current);
    const names = fs.existsSync(this.resumeDir) ? fs.readdirSync(this.resumeDir) : [];
    if (current && !promoteLegacy && !names.includes(`${resumeIdentity(current)}.json`)) names.push(`${resumeIdentity(current)}.json`);
    return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
      const file = path.join(this.resumeDir, name);
      const value = (!promoteLegacy && current && `${resumeIdentity(current)}.json` === name) ? current : readJsonOrNull(file);
      if (!value || value.corrupt) throw new Error(`${file} 恢复事务损坏`);
      const identity = resumeIdentity(value);
      if (`${identity}.json` !== name) throw new Error(`${file} 恢复事务身份不匹配`);
      const progress = readJsonOrNull(path.join(this.progressDir, name));
      return { ...value, resumeIdentity: identity, resumeFile: file, acknowledged: fs.existsSync(path.join(this.receiptDir, name)), recoveryPending: Boolean(progress && (progress.corrupt || !progress.complete)), recoveryProgress: progress };
    }).filter(value => includeCompleted || !value.acknowledged || value.recoveryPending)
      .sort((a, b) => String(a.resumedAt ?? a.window?.end).localeCompare(String(b.resumedAt ?? b.window?.end)) || a.resumeIdentity.localeCompare(b.resumeIdentity));
  }

  markRecoveryProgress(resume, progress) {
    if (!resume?.resumeIdentity) throw new Error('恢复进度缺少事务身份');
    const file = path.join(this.progressDir, `${resume.resumeIdentity}.json`);
    const next = { resumeIdentity: resume.resumeIdentity, recordId: resume.recordId, ...progress };
    const previous = readJsonOrNull(file);
    if (previous && !previous.corrupt && JSON.stringify(previous) === JSON.stringify(next)) return previous;
    atomicWrite(file, next);
    return next;
  }

  consumeResume() { return this.resumes()[0] ?? null; }

  // 仅在调用方成功持久化分类后确认。保留原事务；未来迟到消息仍按原窗口/来源判定。
  acknowledgeResume(resume, { now = Date.now() } = {}) {
    if (!resume?.resumeIdentity) throw new Error('恢复确认缺少 resumeIdentity');
    const file = path.join(this.resumeDir, `${resume.resumeIdentity}.json`);
    const original = readJsonOrNull(file);
    if (!original || original.corrupt || resumeIdentity(original) !== resume.resumeIdentity) throw new Error('恢复确认的原事务已改变');
    const receiptFile = path.join(this.receiptDir, `${resume.resumeIdentity}.json`);
    if (!fs.existsSync(receiptFile)) atomicWrite(receiptFile, { resumeIdentity: resume.resumeIdentity, recordId: resume.recordId, acknowledgedAt: new Date(now).toISOString() });
    // 指针是非权威副本。保留作兼容档案，绝不删除不可变事务或其接收记录。
    const pointer = readJsonOrNull(this.resumeFile);
    if (pointer && !pointer.corrupt && resumeIdentity(pointer) === resume.resumeIdentity) {
      try { fs.renameSync(this.resumeFile, `${this.resumeFile}.consumed-${resume.resumeIdentity}`); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { ...resume, acknowledged: true, receiptFile };
  }

}

// 停机期间一条 update 该怎么处置。返回 { disposition, terminal, category }。
export function pausedDisposition(update, scope) {
  // 编辑和普通消息按同一套停机规则留住（外群照样弃读），不再当「非 message」直接作废；
  // 恢复时分类器对编辑走回放。补读包仍只收 message（chat_id:message_id 唯一的合同不动）。
  if (!update?.message && update?.edited_message && typeof update.edited_message === 'object') update = { ...update, message: update.edited_message };
  const c = classifyUpdate(update, scope);
  if (c.kind === 'item') return { disposition: GATE_DISPOSITION.hold, terminal: false, category: c.category, chatId: c.chatId };
  switch (c.reason) {
    case 'private': return { disposition: GATE_DISPOSITION.hold, terminal: false, category: 'private', chatId: String(update?.message?.chat?.id ?? '') };
    case 'external': return { disposition: GATE_DISPOSITION.external, terminal: true, category: 'external', chatId: c.chatId };
    case 'unclassified': return { disposition: GATE_DISPOSITION.hold, terminal: false, category: 'unclassified', chatId: c.chatId };
    default: return { disposition: GATE_DISPOSITION.ignored, terminal: true, category: c.reason, chatId: c.chatId ?? null };
  }
}

// 恢复时给一条曾被 hold 的记录定终态：digest 模式下窗口内的内部群/访客群 → downtime_digest_included；
// 其他（私聊、窗口外、replay 模式）→ null 表示按正常路径回放
export function inResumeWindow(date, resume) {
  const start = Date.parse(resume?.window?.start);
  const end = Date.parse(resume?.window?.end);
  return Number.isFinite(start) && Number.isFinite(end) && end > start && typeof date === 'number' && date >= Math.floor(start / 1000) && date < Math.floor(end / 1000);
}

// category/date 只能证明候选资格；终态必须另有经验证的来源集合证明。
export function resumeDisposition(held, resume) {
  if (!resume || resume.mode !== 'digest') return null;
  if (held.category !== 'home' && held.category !== 'lounge') return null;
  if (!inResumeWindow(held.date, resume)) return null;
  if (!resume.digestId || !held.sourceKey || !resume.verifiedSourceKeys?.has(held.sourceKey)) {
    return { disposition: GATE_DISPOSITION.hold, terminal: false, digestId: resume.digestId ?? null, recordId: resume.recordId, reason: 'downtime_digest_pending' };
  }
  return { disposition: GATE_DISPOSITION.included, terminal: true, digestId: resume.digestId, recordId: resume.recordId };
}
