// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { installedDeployProfile } = require('./deploy-profile.js');

// 这些值进入文件系统、历史记录或跨进程协议。档案可保留既有字节。
const defaults = Object.freeze({
  instanceLockError: "AGENT_INSTANCE_LOCKED",
  albumIdentityError: "AGENT_ALBUM_IDENTITY_AMBIGUOUS",
  agentMentionExclusions: "family|peerd",
  agentMentionPattern: "agent|teamlead|gemini",
  ownerLegacyAlias: "林林",
  diaryFilePrefix: "agent_diary_",
  commandPrefix: "agent",
  engineSocketFile: ".agent-engine.sock",
  engineLockFile: ".agent-engine.lock",
  terminalEventsFile: ".agent-terminal-events.jsonl",
  engineLogFile: "agent-engine.log",
  engineErrorLogFile: "agent-engine.err.log",
  bridgeSocketFile: "/tmp/agent-bridge.sock",
  sessionFile: ".agent-session",
  agyEnrollmentSocket: '/run/agent-agy-enrollment/enrollment.sock',
  agyEnrollmentFallbackCommand: 'agent-agy-add-account',
  agySwitchJournalFile: ".agent-switch-journal.jsonl",
  agyConversationFile: ".agent-agy-conversation",
  conversationHistoryFile: ".agent-conversation-history.json",
  transcriptFile: ".agent-conversation-history.json.transcript.jsonl",
  semanticMemoryDir: "语义记忆",
  foldLogDir: "折叠日志",
  mainConversationId: "agent-main-continuous-session",
  historyRebuildBundle: "agent-semantic-history-rebuild",
  writeBackupsDir: ".agent-write-backups",
  trashDir: ".agent-trash",
  toolDenialsFile: ".agent-tool-denials.jsonl",
  toolCreatedFile: ".agent-tool-created.jsonl",
  recallAdapter: "engine_bridge",
  inputCapacityError: "AGENT_INPUT_CAPACITY_EXCEEDED",
  ownerWatchEndpoint: "/api/owner-state/watch",
  ownerReviewRef: "owner-discard",
  foldSessionHeader: "agent-memory",
  eventSessionHeader: 'agent-events',
  backgroundStationA: 'station-a',
  backgroundStationAKeyEnv: 'BACKGROUND_STATION_A_KEY',
  backgroundStationAUrlEnv: 'BACKGROUND_STATION_A_URL',
  backgroundStationB: 'station-b',
  backgroundStationBKeyEnv: 'BACKGROUND_STATION_B_KEY',
  backgroundStationBUrlEnv: 'BACKGROUND_STATION_B_URL',
  backgroundStationC: 'station-c',
  backgroundStationCKeyEnv: 'BACKGROUND_STATION_C_KEY',
  backgroundStationCUrlEnv: 'BACKGROUND_STATION_C_URL',
  backgroundStationD: 'station-d',
  backgroundStationDKeyEnv: 'BACKGROUND_STATION_D_KEY',
  backgroundStationDUrlEnv: 'BACKGROUND_STATION_D_URL',
  chatSessionHeader: "agent-chat",
  chatUserAgent: "project-agent/1.0",
  webUserAgent: "Mozilla/5.0 (Agent web tool)",
  drawingFallbackActor: "agent-author",
  drawingPeerBHeartbeat: "peerb-heartbeat",
  agentKey: "agent",
  ownerKey: "owner",
  peerAKey: "peera",
  peerBKey: "peerb",
  peerCKey: "peerc",
  peerDKey: "peerd",
  peerEKey: "peere",
  familyGroupRef: "family",
  peerADisplay: "Peer A",
  peerBDisplay: "Peer B",
  peerCDisplay: "Peer C",
  projectNamespace: "project",
  peerARawArchive: "bridges/peera/telegram-updates.raw.jsonl",
  peerCRawArchive: "bridges/peerc/.state/telegram-updates.raw.jsonl",
  peerBInbox: "~/.companion/inbox",
  projectSupportDir: "Companion Project",
  familyChatId: "-1000000000014",
  groupMigrationTool: "scripts/migrate-group-id.mjs",
  protectedTree: "agent|peera|peerc|peerf|project",
  protectedProcesses: "agent|peerf|peera|peerc|syncthing",
  protectedUnits: "agent|peera|peerc|peerf|project|syncthing|ssh|sshd|caddy|peerg",
  stickerMenuOne: 'desk-menu.json',
  stickerMenuTwo: 'garden-menu.json',
  collectiveLabel: '项目',
  workspaceQualifier: '本部署的',
  diaryArchiveDescription: '历史归档',
  allMembersLabel: '全体',
  primaryGroupLabel: '内部群',
  guestGroupLabel: '访客群',
  albumLabel: '共享画册',
  diaryArchiveDir: 'archive',
  downtimePanelFile: 'bridges.json',
  chatStationA: 'relay-a',
  chatStationAKeyEnv: 'CHAT_RELAY_A_KEY',
  chatStationAUrlEnv: 'CHAT_RELAY_A_URL',
  chatStationB: 'relay-b',
  chatStationBKeyEnv: 'CHAT_RELAY_B_KEY',
  chatStationBUrlEnv: 'CHAT_RELAY_B_URL',
  chatStationC: 'relay-c',
  chatStationCKeyEnv: 'CHAT_RELAY_C_KEY',
  chatStationCUrlEnv: 'CHAT_RELAY_C_URL',
  chatStationCFoldModelField: 'relayCFoldModel',
  chatStationCModelField: 'relayCModel',
  ledgerExperienceLabel: 'Agent自己的经历：',
  ledgerThoughtLabel: 'Agent的念头：',
  toolTempFilePrefix: '.agent-write-',
  statusSessionHeader: 'agent-status-card',
  statusWorkerSource: 'agent-status-worker',
  acpClientName: 'agent-bridge',
  agentDisplay: "Agent",
  ownerDisplay: "Owner",
  familyDisplay: "Family",
  coordTokenDir: ".companion-project",
});

function runtimeName(key) {
  if (!Object.hasOwn(defaults, key)) throw new RangeError(`未知部署名称：${key}`);
  const identity = installedDeployProfile()?.runtimeIdentity;
  if (key === 'diaryArchiveDir') {
    return identity?.diaryArchiveDir || identity?.legacyDiaryArchive || defaults.diaryArchiveDir;
  }
  return identity?.[key] ?? defaults[key];
}

function agentCommand(action) {
  return `${runtimeName('commandPrefix')}_${action}`;
}

function agentCommandPattern(tail) {
  return new RegExp(`^/${RegExp.escape(runtimeName('commandPrefix'))}_${tail}`, 'i');
}

module.exports = { runtimeName, agentCommand, agentCommandPattern };
