// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { currentHeartbeatUsage } = require('../../core/turn/heartbeat-usage-context');
const { heartbeatRuntime } = require('../../core/turn/heartbeat-context');

const USAGE_LOG_ROTATE_BYTES = 64 * 1024 * 1024;
const ROTATE_LOCK_STALE_MS = 30_000;
function rotateIfLarge(filePath, limitBytes = USAGE_LOG_ROTATE_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (st.size < limitBytes) return;
    const lockPath = `${filePath}.rotate.lock`;
    let lockFd = null;
    try {
      lockFd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > ROTATE_LOCK_STALE_MS) fs.unlinkSync(lockPath);
        } catch (_) {}
      }
      return;
    }
    try {
      const recheck = fs.statSync(filePath);
      if (recheck.size >= limitBytes) fs.renameSync(filePath, `${filePath}.1`);
    } finally {
      try { fs.closeSync(lockFd); } catch (_) {}
      try { fs.unlinkSync(lockPath); } catch (_) {}
    }
  } catch (_) {}
}

function recordUsage(usage, meta, usageLogFile, activeProvider) {
  (meta.heartbeatRuntime || currentHeartbeatUsage())?.recordProvider?.(usage, meta);
  if (!usageLogFile) return;
  try {
    rotateIfLarge(usageLogFile);
    fs.appendFileSync(
      usageLogFile,
      JSON.stringify({
        at: new Date().toISOString(),
        purpose: meta?.purpose || 'chat',
        provider: meta?.provider || activeProvider()?.name,
        model: meta?.model || activeProvider()?.model,
        trustZone: meta?.trustZone || null,
        toolIteration: meta?.toolIteration || null,
        controlTokensEstimate: meta?.controlTokensEstimate || 0,
        payloadTokensEstimate: meta?.payloadTokensEstimate || 0,
        contractRepairAttempt: meta?.contractRepairAttempt || null,
        safetyRerollAttempt: meta?.safetyRerollAttempt || null,
        continuationAttempt: meta?.continuationAttempt || null,
        candidatePhase: meta?.candidatePhase || null,
        contextComponents: meta?.contextComponents || null,
        usageMissing: !usage,
        ...(usage || {}),
      }) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    fs.chmodSync(usageLogFile, 0o600);
  } catch (_) { /* usage 日志失败不影响主流程 */ }
}

function recordTimeline(timeline, outcome, errorCode, context, timelineFile, log) {
  const record = {
    type: 'provider-attempt-timeline',
    at: new Date().toISOString(),
    outcome: String(outcome || 'unknown'),
    errorCode: errorCode == null ? null : String(errorCode).slice(0, 80),
    ...timeline,
  };
  // 系统日志和磁盘时间线只记录正文长度。
  const forJournal = record.notes
    ? { ...record, notes: record.notes.map(({ text, ...rest }) => (text == null ? rest : { ...rest, textChars: String(text).length })) }
    : record;
  log(`[provider-timeline] ${JSON.stringify(forJournal)}`);
  if (!timelineFile) return;
  try {
    rotateIfLarge(timelineFile);
    const scene = {
      source: context?.source || null,
      trustZone: context?.trustZone || null,
      chatId: context?.chatId == null ? null : String(context.chatId),
      heartbeat: Boolean(heartbeatRuntime(context)),
      causalIds: Array.isArray(context?.causalIds) ? context.causalIds.map(String).slice(0, 32) : [],
    };
    fs.appendFileSync(timelineFile, JSON.stringify({ ...forJournal, scene }) + '\n',
      { encoding: 'utf8', mode: 0o600 });
  } catch (_) { /* 账写失败不影响主流程 */ }
}

module.exports = { recordUsage, recordTimeline, rotateIfLarge };
