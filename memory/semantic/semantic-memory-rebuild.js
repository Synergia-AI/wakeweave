// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

// Materialize a validated bundle and enqueue an explicitly confirmed import.
const fs = require('node:fs');
const path = require('node:path');
const { stableHash } = require('./semantic-memory-pipeline.js');
const { appendFsynced, atomicWriteJson, ensurePrivateDirectory } = require('./semantic-memory-store.js');
const { fileSha256, readJsonl, causalKey, effectiveTranscriptTurns, telegramUpdateMap } = require('./semantic-rebuild-source-journals.js');
const {
  assistantRawMessages, buildTurnPackets, telegramRawMessage, transcriptRawUser, turnRawMessages,
} = require('./semantic-rebuild-message-recovery.js');
const { auditRebuildPackets, coalescePackets } = require('./semantic-rebuild-packet-plans.js');

function writeRebuildBundle({
  outputDirectory,
  transcriptFile,
  telegramFile,
  historyFile = null,
  ownerIds = [],
  conversationId = runtimeName('mainConversationId'),
  limits = {},
} = {}) {
  const before = {
    transcript: {
      path: path.resolve(transcriptFile),
      size: fs.statSync(transcriptFile).size,
      sha256: fileSha256(transcriptFile),
    },
    telegram: {
      path: path.resolve(telegramFile),
      size: fs.statSync(telegramFile).size,
      sha256: fileSha256(telegramFile),
    },
    ...(historyFile ? {
      history: {
        path: path.resolve(historyFile),
        size: fs.statSync(historyFile).size,
        sha256: fileSha256(historyFile),
      },
    } : {}),
  };
  const built = buildTurnPackets({
    transcriptFile,
    telegramFile,
    ownerIds,
    conversationId,
  });
  const packets = coalescePackets(built.packets, limits);
  let currentWindowTurns = 0;
  if (historyFile) {
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    currentWindowTurns = Number(history.rounds?.length || 0)
      + (history.summaryHistory || []).reduce(
        (sum, summary) => sum + Math.max(0, Number(summary.roundCount) || 0),
        0,
      );
  }
  const currentWindowTurnKeys = new Set(
    currentWindowTurns > 0
      ? built.packets
        .slice(-currentWindowTurns)
        .flatMap((packet) => packet.rebuild?.turnKeys || [])
      : [],
  );
  if (packets.length === 0) {
    throw new Error('historical rebuild 没有生成任何可导入 packet');
  }
  const latestOccurredAt = Math.max(
    ...packets.map((packet) => Date.parse(packet.occurredTo || '') || 0),
  );
  const recentWeekStart = latestOccurredAt - 7 * 24 * 60 * 60 * 1000;
  const recentMonthStart = latestOccurredAt - 31 * 24 * 60 * 60 * 1000;
  const tiers = {
    currentWindow: [],
    recentWeek: [],
    recentMonth: [],
  };
  for (const packet of packets) {
    const packetTurnKeys = packet.rebuild?.turnKeys || [];
    if (packetTurnKeys.some((key) => currentWindowTurnKeys.has(String(key)))) {
      tiers.currentWindow.push(packet.packetId);
    }
    const occurredTo = Date.parse(packet.occurredTo || '') || 0;
    if (occurredTo >= recentWeekStart) tiers.recentWeek.push(packet.packetId);
    if (occurredTo >= recentMonthStart) tiers.recentMonth.push(packet.packetId);
  }
  const audit = auditRebuildPackets(packets);
  if (!audit.passed) {
    throw new Error(`historical rebuild bundle 未通过机械审计：${audit.errors[0]?.code}`);
  }
  ensurePrivateDirectory(outputDirectory);
  const packetsFile = path.join(outputDirectory, 'packets.jsonl');
  const gapsFile = path.join(outputDirectory, 'gaps.jsonl');
  fs.rmSync(packetsFile, { force: true });
  fs.rmSync(gapsFile, { force: true });
  fs.writeFileSync(packetsFile, '', { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(gapsFile, '', { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(packetsFile, 0o600);
  fs.chmodSync(gapsFile, 0o600);
  for (const packet of packets) appendFsynced(packetsFile, packet);
  for (const gap of built.gaps) appendFsynced(gapsFile, gap);
  const auditFile = path.join(outputDirectory, 'mechanical-audit.json');
  atomicWriteJson(auditFile, audit);
  const tiersFile = path.join(outputDirectory, 'tiers.json');
  atomicWriteJson(tiersFile, {
    schemaVersion: 1,
    latestOccurredAt: new Date(latestOccurredAt).toISOString(),
    currentWindowTurns,
    tiers,
  });
  const after = Object.fromEntries(Object.entries(before).map(([key, source]) => [
    key,
    {
      ...source,
      sizeAfter: fs.statSync(source.path).size,
      sha256After: fileSha256(source.path),
      unchanged: source.size === fs.statSync(source.path).size
        && source.sha256 === fileSha256(source.path),
    },
  ]));
  const manifest = {
    schemaVersion: 1,
    bundleType: runtimeName('historyRebuildBundle'),
    createdAt: new Date().toISOString(),
    conversationId,
    sources: after,
    limits: {
      maxTurns: limits.maxTurns || 8,
      maxMessages: limits.maxMessages || 32,
      maxChars: limits.maxChars || 24_000,
    },
    counts: {
      effectiveTurns: built.transcript.turns.length,
      rewoundTurns: built.transcript.rewound.length,
      turnPackets: built.packets.length,
      rebuildPackets: packets.length,
      telegramUpdates: built.telegram.updates.size,
      sourceGaps: built.gaps.length,
      transcriptOnlyTurns: built.gaps.filter(
        (gap) => gap.code === 'TRANSCRIPT_ONLY_SOURCE',
      ).length,
      missingTelegramUpdates: built.gaps.filter(
        (gap) => gap.code === 'TELEGRAM_UPDATE_MISSING',
      ).length,
      currentWindowPackets: tiers.currentWindow.length,
      recentWeekPackets: tiers.recentWeek.length,
      recentMonthPackets: tiers.recentMonth.length,
    },
    transcriptStats: built.transcript.stats,
    files: {
      packets: {
        path: packetsFile,
        sha256: fileSha256(packetsFile),
      },
      gaps: {
        path: gapsFile,
        sha256: fileSha256(gapsFile),
      },
      mechanicalAudit: {
        path: auditFile,
        sha256: fileSha256(auditFile),
      },
      tiers: {
        path: tiersFile,
        sha256: fileSha256(tiersFile),
      },
    },
  };
  atomicWriteJson(path.join(outputDirectory, 'manifest.json'), manifest);
  return manifest;
}

function importRebuildBundle({
  bundleDirectory,
  semanticDirectory,
  tier = 'currentWindow',
  mode = null,
  confirmWrite = false,
  clock = () => new Date().toISOString(),
  log = console.log,
} = {}) {
  if (!confirmWrite) {
    const error = new Error('导入会写 semantic sidecar；缺少显式 --confirm-write');
    error.code = 'REBUILD_WRITE_CONFIRMATION_REQUIRED';
    throw error;
  }
  const bundlePath = path.resolve(bundleDirectory);
  const targetPath = path.resolve(semanticDirectory);
  if (bundlePath === targetPath || targetPath.startsWith(`${bundlePath}${path.sep}`)) {
    throw new Error('semantic target 不能位于 rebuild bundle 内部');
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.join(bundlePath, 'manifest.json'), 'utf8'),
  );
  const audit = JSON.parse(
    fs.readFileSync(path.join(bundlePath, 'mechanical-audit.json'), 'utf8'),
  );
  if (manifest.bundleType !== runtimeName('historyRebuildBundle') || audit.passed !== true) {
    throw new Error('rebuild bundle 未通过机械审计或类型不匹配');
  }
  if (
    fileSha256(path.join(bundlePath, 'packets.jsonl'))
      !== manifest.files?.packets?.sha256
    || fileSha256(path.join(bundlePath, 'gaps.jsonl'))
      !== manifest.files?.gaps?.sha256
    || fileSha256(path.join(bundlePath, 'mechanical-audit.json'))
      !== manifest.files?.mechanicalAudit?.sha256
    || fileSha256(path.join(bundlePath, 'tiers.json'))
      !== manifest.files?.tiers?.sha256
  ) {
    throw new Error('rebuild bundle 文件 hash 与 manifest 不一致');
  }
  const tierIndex = JSON.parse(fs.readFileSync(path.join(bundlePath, 'tiers.json'), 'utf8'));
  if (!['currentWindow', 'recentWeek', 'recentMonth', 'all'].includes(tier)) {
    throw new Error(`未知 rebuild tier：${tier}`);
  }
  const allowed = tier === 'all'
    ? null
    : new Set((tierIndex.tiers?.[tier] || []).map(String));
  const packets = [];
  readJsonl(path.join(bundlePath, 'packets.jsonl'), (packet) => {
    if (!allowed || allowed.has(String(packet.packetId))) packets.push(packet);
  });
  const existingManifestPath = path.join(targetPath, 'manifest.json');
  let effectiveMode = mode;
  if (!effectiveMode && fs.existsSync(existingManifestPath)) {
    effectiveMode = JSON.parse(fs.readFileSync(existingManifestPath, 'utf8')).mode;
  }
  effectiveMode = String(effectiveMode || 'shadow');
  if (effectiveMode === 'off') effectiveMode = 'shadow';
  const { SemanticMemoryManager } = require('./semantic-memory-manager.js');
  const disabledModelCall = async () => {
    throw new Error('rebuild importer 只入 durable queue，不执行模型');
  };
  const manager = new SemanticMemoryManager({
    directory: targetPath,
    mode: effectiveMode,
    extract: disabledModelCall,
    verify: disabledModelCall,
    verifyHighRisk: disabledModelCall,
    clock,
    log,
  });
  const queueClass = tier === 'currentWindow' ? 'rebuild-priority' : 'historical';
  const imported = manager.enqueueMany(packets, { queueClass });
  const importRecord = {
    schemaVersion: 1,
    importId: `import:${stableHash({
      bundleSha256: manifest.files.packets.sha256,
      targetPath,
      tier,
    })}`,
    createdAt: clock(),
    bundleDirectory: bundlePath,
    bundlePacketsSha256: manifest.files.packets.sha256,
    tier,
    queueClass,
    requestedPacketIds: packets.map((packet) => packet.packetId),
    result: imported,
    rollback: {
      action: 'set semanticMemoryMode=off or append cancelled status for these packet ids',
      destructiveDeleteRequired: false,
    },
  };
  const importDirectory = path.join(targetPath, '.imports');
  ensurePrivateDirectory(importDirectory);
  const importRecordPath = path.join(
    importDirectory,
    `${importRecord.importId.replace(':', '-')}.json`,
  );
  const canonicalRecordCreated = !fs.existsSync(importRecordPath);
  if (canonicalRecordCreated) {
    atomicWriteJson(importRecordPath, importRecord);
  }
  appendFsynced(path.join(importDirectory, 'attempts.jsonl'), {
    ...importRecord,
    canonicalRecordCreated,
  });
  return importRecord;
}

module.exports = {
  assistantRawMessages,
  auditRebuildPackets,
  buildTurnPackets,
  causalKey,
  coalescePackets,
  effectiveTranscriptTurns,
  fileSha256,
  importRebuildBundle,
  telegramRawMessage,
  telegramUpdateMap,
  transcriptRawUser,
  turnRawMessages,
  writeRebuildBundle,
};
