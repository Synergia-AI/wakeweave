// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createEngineHeartbeat, heartbeatRpc } = require('../../heartbeat/controller/engine-heartbeat.js');

// 保留路径探针和引擎装配用的旧工厂名。
module.exports = { createHeartbeatLink: createEngineHeartbeat, heartbeatRpc };
