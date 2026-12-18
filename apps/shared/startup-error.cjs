// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { SelectionError } = require('./deployment-selection.js');
const { deployRoot } = require('../../core/config/deploy-root.js');
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { DeploymentConfigError } = require('../../core/config/deployment-json.cjs');

function reportStartupError(label, error) {
  const root = deployRoot();
  if (error instanceof SelectionError) {
    console.error(`${label}启动失败，${error.message}`);
  } else if (error instanceof DeploymentConfigError) {
    console.error(`${label}启动失败，部署目录 ${root} 的 ${error.message}`);
  } else if (error.code === runtimeName('instanceLockError')) {
    console.error(`${label}启动失败，部署目录 ${root} 已有实例持锁。请先确认原实例状态，停止旧实例后重试，不要删除锁文件。`);
  } else if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
    console.error(`${label}启动失败（${error.code}），请检查部署目录 ${root} 及相关文件的读写权限和运行用户。`);
  } else {
    throw error;
  }
  process.exitCode = 1;
}

module.exports = { reportStartupError };
