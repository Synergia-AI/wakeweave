// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// tool-policy-defaults.js —— 本机工具权限规则的缺省目录和上限（作品目录、回收目录、备份目录、备份上限）。
// 从 tools/tool-policy.cjs 原样搬来：core/turn 给模型写工具规则时要说作品目录在哪，
// 原来只能去 tools/ 里拿。tool-policy.cjs 照旧导出 DEFAULTS。

const { requireDeploySection } = require('../contracts/deploy-profile.js');
const DEFAULTS = Object.freeze({
  worksDir: requireDeploySection('paths').worksDir,
  trashDir: requireDeploySection('paths').trashDir,
  backupDir: requireDeploySection('paths').backupDir,
  backupMaxBytes: 200 * 1024 * 1024,
});

module.exports = { DEFAULTS };
