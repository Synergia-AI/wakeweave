// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');
const { requireDeploySection } = require('../core/contracts/deploy-profile.js');

const fs = require('node:fs');
const path = require('node:path');
const { buildReadFileTool } = require('./read-file-tool.js');
const { buildWriteDiaryTool } = require('./write-diary-tool.js');
const { buildWriteFileTool, buildRunCommandTool, buildMoveToTrashTool, buildWebFetchTool, buildWebSearchTool } = require('./agent-tools.js');
const { createToolPolicy, readToolPolicyConfig } = require('./tool-policy.cjs');
const { buildSearchCodeTool, normalizeCodeRoots } = require('./search-code-tool.cjs');
const { ToolResultLedger, buildLookupToolResultTool, toolResultFileFor } = require('./tool-result-ledger.js');
const { buildHubRememberTool, buildHubSearchTool, buildHubGetTool, buildHubWatchTool } = require('../memory/recall/hub-memory.js');
const { BaoerSearchClient } = require('./baoer-search-client.js');
const { createEventHistorySearch } = require('../memory/recall/event-history-search.js');
const { buildRecallEventTool, buildLookupVerifiedMemoryTool } = require('../memory/recall/semantic-recall-tools.js');
const { buildSearchMemoryTool } = require('./memory-search-tool.js');

function readToolRoots(opts) {
  const readFileRoots = Array.isArray(opts.readFileRoots)
    ? opts.readFileRoots.map(root => path.resolve(String(root))) : [];
  if (opts.attachmentDir) readFileRoots.push(path.resolve(String(opts.attachmentDir)));
  const agentWorkspaceRoots = Array.isArray(opts.agentWorkspaceRoots)
    ? opts.agentWorkspaceRoots.map(root => path.resolve(String(root))).filter(root => {
        try { return fs.statSync(root).isDirectory(); } catch (_) { return false; }
      }) : [];
  return { readFileRoots, agentWorkspaceRoots };
}

function createToolResultLedger(historyFile, semanticMemoryDir, role) {
  return historyFile && role === 'chat'
    ? new ToolResultLedger({ filePath: toolResultFileFor({ historyFile, semanticMemoryDir }) }) : null;
}

function resolveFilePolicy(opts, { agentWorkspaceRoots, usageLogFile, log }) {
  // If the engine omitted these config keys, use the same config file, not
  // a less restrictive default. Protect state paths without protecting the
  // entire bridge checkout.
  const fileConfig = (opts.toolPolicy === undefined || opts.searchCodeCwd === undefined) ? readToolPolicyConfig() : {};
  const policyConfig = opts.toolPolicy ?? fileConfig.toolPolicy ?? {};
  const deployPaths = requireDeploySection('paths');
  const localRoot = agentWorkspaceRoots[0];
  const localDefaults = !fs.existsSync(deployPaths.toolDeploymentPresence) ? {
    worksDir: deployPaths.worksDir,
    backupDir: path.join(usageLogFile ? path.dirname(usageLogFile) : (localRoot || deployPaths.worksDir), runtimeName('writeBackupsDir')),
    trashDir: path.join(usageLogFile ? path.dirname(usageLogFile) : (localRoot || deployPaths.worksDir), runtimeName('trashDir')),
  } : {};
  return {
    searchCodeCwd: opts.searchCodeCwd ?? fileConfig.searchCodeCwd,
    toolPolicy: createToolPolicy({
      ...localDefaults,
      ...policyConfig,
      usageLogFile,
      stateDirs: [
        opts.historyFile ? path.dirname(path.resolve(String(opts.historyFile))) : null,
        opts.memoryCardDir, opts.semanticMemoryDir, opts.statusCardDir, opts.memoryFoldLogDir, opts.diaryDir,
        opts.memoryLookupResultDir, opts.memoryContextSnapshotFile ? path.dirname(String(opts.memoryContextSnapshotFile)) : null,
        ...(Array.isArray(policyConfig.stateDirs) ? policyConfig.stateDirs : []),
      ],
      log,
    }),
  };
}

function createBaoerClient(opts, cwd, log) {
  return new BaoerSearchClient({
    command: opts.searchMemoryCommand,
    cwd,
    timeoutMs: Number(opts.searchMemoryTimeoutMs) || 30_000,
    log,
  });
}

function registerMemorySearch(opts, { memoryCards, memoryFoldLogDir, memoryPolicy, log, onDiagnostic }) {
  if (!opts.searchMemoryCommand || !opts.searchMemoryCwd) return { searchMemoryTool: null };
  // The event pipeline still reads fold logs by absolute path. The memory
  // tool and the raw-text adapter keep their own roots.
  const baoerSearch = createBaoerClient(opts, opts.searchMemoryCwd, onDiagnostic);
  const memorySearch = opts.searchMemoryToolCwd && opts.searchMemoryToolCwd !== opts.searchMemoryCwd
    ? createBaoerClient(opts, opts.searchMemoryToolCwd, onDiagnostic) : baoerSearch;
  const rawSearch = opts.searchMemoryRawCwd ? createBaoerClient(opts, opts.searchMemoryRawCwd, onDiagnostic) : null;
  const searchMemoryTool = buildSearchMemoryTool(memorySearch, rawSearch);
  if (memoryCards?.eventCards && memoryFoldLogDir) {
    memoryCards.searchEventHistory = createEventHistorySearch({ baoerSearch, foldLogDir: memoryFoldLogDir, memoryPolicy, log });
  }
  return { searchMemoryTool, baoerSearch, memorySearch, rawSearch };
}

function registerBridgeTools(opts, {
  readFileRoots, agentWorkspaceRoots, usageLogFile, diaryDir, toolResultLedger,
  memoryCards, memoryFoldLogDir, memoryPolicy, readEvents, lookupVerified, selectEvent, log, onDiagnostic,
}) {
  const { serviceForBase } = require('../memory/recall/memory-service.js');
  const memoryService = opts.memoryService || serviceForBase(opts.hubBase);
  const hubBase = memoryService.base;
  const { searchCodeCwd, toolPolicy } = resolveFilePolicy(opts, { agentWorkspaceRoots, usageLogFile, log: onDiagnostic });
  const tools = [buildReadFileTool(readFileRoots, toolPolicy), buildWriteDiaryTool(diaryDir, memoryPolicy)];
  const searchPrefix = String(requireDeploySection('endpoints')?.webSearchPrefix || '');
  const webSearchConfigured = (() => {
    try {
      const host = new URL(searchPrefix).hostname.toLowerCase();
      return Boolean(host) && host !== 'invalid' && !host.endsWith('.invalid');
    } catch (_) { return false; }
  })();
  const agentTools = [
    buildWriteFileTool(agentWorkspaceRoots, toolPolicy),
    buildRunCommandTool(agentWorkspaceRoots, toolPolicy),
    buildMoveToTrashTool(toolPolicy),
    buildWebFetchTool(),
    ...(webSearchConfigured ? [buildWebSearchTool()] : []),
    ...(toolResultLedger ? [buildLookupToolResultTool(toolResultLedger)] : []),
  ];
  tools.push(buildLookupVerifiedMemoryTool(lookupVerified));
  if (memoryService.type !== 'none') {
    tools.push(buildHubRememberTool({ service: memoryService, log }), buildHubSearchTool({ service: memoryService, log }),
      buildHubGetTool({ service: memoryService, log }), buildHubWatchTool({ service: memoryService, log }));
  }
  const memorySearch = registerMemorySearch(opts, { memoryCards, memoryFoldLogDir, memoryPolicy, log, onDiagnostic });
  if (memorySearch.searchMemoryTool) tools.push(memorySearch.searchMemoryTool);
  // Code lookup remains a separate root and separate tool; foreground
  // context selection still determines who may see/execute each tool.
  const codeRoots = normalizeCodeRoots(searchCodeCwd);
  const searchCodeTool = codeRoots.length && opts.searchMemoryCommand
    ? buildSearchCodeTool(codeRoots.map(root => ({
        root, client: createBaoerClient(opts, root, onDiagnostic),
      })), { policy: toolPolicy }) : null;
  const recallEventTool = memoryCards?.eventCards ? buildRecallEventTool(readEvents, selectEvent) : null;
  if (recallEventTool) tools.push(recallEventTool);
  const toolsByName = new Map(tools.map(tool => [tool.definition.function.name, tool]));
  return { hubBase, memoryService, toolPolicy, tools, agentTools, ...memorySearch, searchCodeTool, recallEventTool, toolsByName };
}

module.exports = { readToolRoots, createToolResultLedger, registerBridgeTools };
