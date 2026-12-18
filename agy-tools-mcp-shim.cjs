#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 入口薄壳：systemd/launchd 和运维习惯按这个原路径启动；实现在 providers/agy/tools/agy-tools-mcp-shim.cjs，这里不写任何业务。
const entry = require('./providers/agy/tools/agy-tools-mcp-shim.cjs');
if (require.main === module) entry.runShim();
module.exports = entry;
