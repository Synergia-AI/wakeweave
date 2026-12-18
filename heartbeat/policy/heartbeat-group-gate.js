// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 群开关的实时判定：配置里的群总开关、已知群，加上桥运行时写的动态群文件（.dynamic-groups.json），算出某个群现在开没开。
// 心跳策略、延期发布、桥的送达复核都按它决定能不能往群里发；原来写在 heartbeat/controller/heartbeat-runtime.js 里，
// 发布模块为此依赖控制器。正文原样搬来，heartbeat-runtime.js 照旧导出它。

const fs = require('node:fs');

function effectiveGroupGate(config, dynamicFile) {
  if (config.groupsEnabled === false) return () => false;
  return chatId => {
    let dynamic = {};
    try { dynamic = JSON.parse(fs.readFileSync(dynamicFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') return false; }
    const live = dynamic[String(chatId)];
    if (live?.enabled === false) return false;
    const known = config.allowedGroups?.[String(chatId)];
    return known ? known.enabled !== false || !!live : !!live;
  };
}

module.exports = { effectiveGroupGate };
