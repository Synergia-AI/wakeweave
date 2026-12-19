// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
// 角色桥接入跨机协调层。四处替换：/flow 配置与回执、群限速、迁群 journal、停机控制 transport。
// 协调层不可达时拒绝群流写入、回执和受限群发送，避免不同主机各自使用一份额度。
const fs = require('node:fs');
const path = require('node:path');
// 使用协调层原有入口名，由部署根模块选择实现所在的目录。
const { sharedPath } = require('../../core/config/deploy-root.js');

function coordConfigured() {
  if (environmentValue('PROJECT_COORD_URL') || process.env.COORD_URL) return true;
  const explicitTokenFile = environmentValue('PROJECT_COORD_TOKEN_FILE') || process.env.COORD_TOKEN_FILE;
  if (explicitTokenFile) return fs.existsSync(explicitTokenFile);
  try {
    const { DEFAULT_TOKEN_FILE } = require(sharedPath('coord', 'client.cjs'));
    return Boolean(DEFAULT_TOKEN_FILE && fs.existsSync(DEFAULT_TOKEN_FILE));
  } catch (_) {
    return false;
  }
}

function createLocalCoordWiring({ bridgeDir, host }) {
  const { createFlowStore } = require(sharedPath('group-flow.cjs'));
  const { createFlowAcknowledgements } = require(sharedPath('group-flow-ack.cjs'));
  const { createMigrationStore } = require(sharedPath('group-migration.cjs'));
  const { sendWithFamilyGroupRateLimit, FAMILY_GROUP_ID } = require(sharedPath('telegram-group-rate-limit.cjs'));
  const baseFlow = createFlowStore({ flowFile: path.join(bridgeDir, '.local-group-flow.json') });
  const flow = { ...baseFlow, start: () => {}, stop: () => {}, refresh: async () => baseFlow.readFlow() };
  const flowAcknowledgements = createFlowAcknowledgements({ store: baseFlow });
  const migrations = createMigrationStore({ logFile: path.join(bridgeDir, '.local-group-migrations.jsonl') });
  const rateStateDir = path.join(bridgeDir, '.local-group-rate-limit');
  const sendWithGroupRateLimit = (chatId, send, options = {}) => {
    const limited = new Set((options.rateLimitedGroupIds || [FAMILY_GROUP_ID]).map(String));
    if (!limited.has(String(chatId))) {
      if (typeof options.shouldSend === 'function' && !options.shouldSend()) return Promise.resolve({ skipped: true });
      return send();
    }
    return sendWithFamilyGroupRateLimit(chatId, send, { ...options, stateDir: options.stateDir || rateStateDir });
  };
  const client = { host, mode: 'local', health: async () => ({ schema: 'local', flowRevision: 0 }) };
  return { mode: 'local', client, flow, flowAcknowledgements, migrations, controlTransport: null, sendWithGroupRateLimit };
}

function createAgentCoordWiring({ bridgeDir, log = () => {}, host = environmentValue('PROJECT_COORD_HOST') || (process.platform === 'darwin' ? 'mac' : 'server'),
  actorId = () => `${runtimeName('agentKey')}:${process.pid}`, rateLimitUnavailable = 'fail', client = null } = {}) {
  if (!bridgeDir) throw new Error('createAgentCoordWiring needs bridgeDir');
  if (!client && !coordConfigured()) {
    return createLocalCoordWiring({ bridgeDir, host });
  }
  const { createCoordClient } = require(sharedPath('coord', 'client.cjs'));
  const { createCoordFlow, createCoordFlowAcknowledgements } = require(sharedPath('coord', 'flow.cjs'));
  const { createCoordMigrationStore } = require(sharedPath('coord', 'migration.cjs'));
  const { createCoordControlTransport } = require(sharedPath('coord', 'control.cjs'));
  const coordRateLimit = require(sharedPath('coord', 'rate-limit.cjs'));
  const activeClient = client || createCoordClient({ principal: runtimeName('agentKey'), host });
  const flow = createCoordFlow({ client: activeClient, cacheFile: path.join(bridgeDir, '.coord-flow-cache.json'), log });
  const flowAcknowledgements = createCoordFlowAcknowledgements({ client: activeClient, flow, log });
  const migrations = createCoordMigrationStore({ client: activeClient,
    receiptDir: path.join(bridgeDir, '.coord-flow-cache.json.sent', 'migration'), actorId: `${runtimeName('agentKey')}:${activeClient.host}:${process.pid}`, log });
  const controlTransport = createCoordControlTransport({ client: activeClient });
  const sendWithGroupRateLimit = (chatId, send, options = {}) => coordRateLimit.sendWithGroupRateLimit(chatId, send, { ...options, client: activeClient, actorId: actorId(), onUnavailable: rateLimitUnavailable });
  return { mode: 'coord', client: activeClient, flow, flowAcknowledgements, migrations, controlTransport, sendWithGroupRateLimit };
}

module.exports = { createAgentCoordWiring, coordConfigured };
