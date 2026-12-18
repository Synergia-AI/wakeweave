// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
// 角色桥接入跨机协调层。四处替换：/flow 配置与回执、群限速、迁群 journal、停机控制 transport。
// 协调层不可达时拒绝群流写入、回执和受限群发送，避免不同主机各自使用一份额度。
const path = require('node:path');
// 使用协调层原有入口名，由部署根模块选择实现所在的目录。
const { sharedPath } = require('../../core/config/deploy-root.js');
const { createCoordClient } = require(sharedPath('coord', 'client.cjs'));
const { createCoordFlow, createCoordFlowAcknowledgements } = require(sharedPath('coord', 'flow.cjs'));
const { createCoordMigrationStore } = require(sharedPath('coord', 'migration.cjs'));
const { createCoordControlTransport } = require(sharedPath('coord', 'control.cjs'));
const coordRateLimit = require(sharedPath('coord', 'rate-limit.cjs'));

function createAgentCoordWiring({ bridgeDir, log = () => {}, host = environmentValue('PROJECT_COORD_HOST') || (process.platform === 'darwin' ? 'mac' : 'server'),
  actorId = () => `${runtimeName('agentKey')}:${process.pid}`, rateLimitUnavailable = 'fail', client = createCoordClient({ principal: runtimeName('agentKey'), host }) } = {}) {
  if (!bridgeDir) throw new Error('createAgentCoordWiring needs bridgeDir');
  const flow = createCoordFlow({ client, cacheFile: path.join(bridgeDir, '.coord-flow-cache.json'), log });
  const flowAcknowledgements = createCoordFlowAcknowledgements({ client, flow, log });
  const migrations = createCoordMigrationStore({ client,
    receiptDir: path.join(bridgeDir, '.coord-flow-cache.json.sent', 'migration'), actorId: `${runtimeName('agentKey')}:${client.host}:${process.pid}`, log });
  const controlTransport = createCoordControlTransport({ client });
  const sendWithGroupRateLimit = (chatId, send, options = {}) => coordRateLimit.sendWithGroupRateLimit(chatId, send, { ...options, client, actorId: actorId(), onUnavailable: rateLimitUnavailable });
  return { client, flow, flowAcknowledgements, migrations, controlTransport, sendWithGroupRateLimit };
}

module.exports = { createAgentCoordWiring };
