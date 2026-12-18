// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 桥的各入口共用这一处心跳依赖，旧装配入口也供路径探针调用。
module.exports = require('../../heartbeat/controller/bridge-heartbeat.js');
