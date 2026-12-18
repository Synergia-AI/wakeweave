#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 入口薄壳：systemd/launchd 和运维习惯按这个原路径启动；实现在 apps/engine/agent-engine.js，这里不写任何业务。
try {
  const entry = require('./apps/engine/agent-engine.js');
  module.exports = entry;
  if (require.main === module) entry.startEngine();
} catch (error) {
  if (require.main !== module) throw error;
  require('./apps/shared/startup-error.cjs').reportStartupError('引擎', error);
}
