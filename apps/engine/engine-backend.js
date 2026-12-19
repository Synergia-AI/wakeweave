// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const os = require('node:os');
const { deployRoot } = require('../../core/config/deploy-root.js');
const { AgyClient } = require('../../providers/agy/legacy-cli/agy-client');
const { AcpClient } = require('../../providers/agy/legacy-cli/acp-client');
const { isDangerousCommand, isPathWithinRoots, extractWriteTargets } = require('../../safety/safety.cjs');
const { safetyOutputGuard } = require('../../safety/safety-output-guard.js');
const { createSwitchJournal, journalPath } = require('../../providers/agy/switch-journal/store.js');
const { createOpenRouterBackend } = require('./engine-openrouter-backend.js');

// 能力随这一个后端实例装配；可选操作直接持有调用入口，null 表示该实例不提供。
function backendCapabilities(client, { group, streaming, autonomous }, stateFile, log) {
  const agy = client.agyMain;
  const accounts = agy?.accounts;
  const history = client.history;
  let journal = agy?.switchJournal;
  const method = name => typeof client[name] === 'function' ? client[name].bind(client) : null;
  return Object.freeze({
    privateChat: true, group, streaming, autonomous,
    resetConversation: method('resetConversation'), initConversation: method('initConversation'),
    replaceConversation: method('replaceConversation'), rewindLastTurn: method('rewindLastTurn'),
    recoverCommittedAsk: method('recoverCommittedAsk'), probeModel: method('probeModel'),
    listModels: method('listModels'), setModel: method('setModel'),
    describeModels: () => {
      const described = client.describeModels?.() ?? null;
      // 启用了 agyMain 才多带一格 agyMain（owner、会话号、已用上下文、上次换窗、上次回退、冷却期）
      return described && agy ? { ...described, agyMain: agy.describe() } : described;
    },
    setMainBackend: agy ? (owner, reason) => agy.setOwner(owner, reason) : null,
    setLaneBackend: agy ? (lane, owner, reason) => agy.setLane(lane, owner, reason) : null,
    setAgyModel: agy ? model => agy.setModel(model) : null,
    getThoughtDelivery: agy ? () => agy.getThoughtDelivery() : null,
    setThoughtDelivery: agy ? patch => agy.setThoughtDelivery(patch) : null,
    setAgyAccount: accounts ? id => require('../../providers/agy/accounts/agy-account-switch.js').selectAccount(agy, id) : null,
    refreshAgyUsage: accounts?.usage?.enabled ? () => require('../../providers/agy/accounts/agy-account-switch.js').refreshUsage(agy) : null,
    appendTurn: typeof history?.appendTurn === 'function' ? history.appendTurn.bind(history) : null,
    importTurns: typeof history?.appendTurn === 'function' ? (turns, options) =>
      require('../../providers/agy/handoff/agy-import-contract.js').applyImportTurns(history, turns, options) : null,
    readSwitchHistory: options => {
      journal ??= createSwitchJournal({ file: journalPath(path.dirname(stateFile)), log });
      return journal.read(options);
    },
  });
}

function createBackend({ mode, config, env, workdir, acpSessionId, onAcpReady, onAcpFatal,
  notify, onThoughtDelivery, log, files, memoryRuntimeRole, memory }) {
  // 显式分派 + default 抛错（未识别的 backendMode 直接失败，不悄悄接错后端）
  let client;
  let capabilities;
  switch (mode) {
    case 'agy': {
      client = new AgyClient({
        workdir: deployRoot(),
        model: config.model || null,
        diaryDir: config.diaryDir || null,
        conversationFile: files.conversationFile,
        circuitFile: files.circuitFile,
        versionFile: files.versionFile,
        timeoutMs: Number(config.timeoutMs) || 120000,
        notify,
        auditCheck: isDangerousCommand,
        auditExtractTargets: extractWriteTargets,
        auditPathCheck: (writtenPath, cwd) => isPathWithinRoots(
          writtenPath,
          [
            ...(config.diaryDir ? [config.diaryDir] : []),
            path.join(os.homedir(), '.gemini', 'antigravity-cli', 'scratch'),
            path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
          ],
          cwd || deployRoot(),
        ),
        outputGuard: safetyOutputGuard,
        log,
      });
      capabilities = { group: false, streaming: false, autonomous: false };
      break;
    }
    case 'openrouter':
      client = createOpenRouterBackend({
        config, env, files, memoryRuntimeRole, memoryJobs: memory.jobs,
        memoryContextSnapshotFile: memory.contextSnapshotFile, memoryLookupResultDir: memory.lookupResultDir, notify, onThoughtDelivery, log,
      });
      capabilities = { group: true, streaming: true, autonomous: true };
      break;
    case 'acp-diagnostic': {
      client = new AcpClient({
        workdir,
        sessionId: acpSessionId,
        model: config.model || null,
        onReady: onAcpReady,
        onFatal: onAcpFatal,
      });
      capabilities = { group: false, streaming: false, autonomous: false };
      break;
    }
    default:
      throw new Error(`未知 backendMode: ${mode}（合法值：agy / openrouter / acp-diagnostic）`);
  }
  const stateFile = typeof config.agyMain?.stateFile === 'string' && config.agyMain.stateFile
    ? config.agyMain.stateFile : files.historyFile;
  client.capabilities = backendCapabilities(client, capabilities, stateFile, log);
  return client;
}

module.exports = { createBackend, backendCapabilities };
