// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');

class DeploymentConfigError extends Error {
  constructor(field, reason, position) {
    super(`config.json 的 ${field} ${reason}，请修复后重试。`);
    this.field = field;
    this.position = position;
  }
}

// 解析器的异常可能包含配置原文。只传递位置和预先定义的字段名。
function parseDeploymentJson(source, { requireOwner = false } = {}) {
  let config;
  try {
    config = JSON.parse(source);
  } catch (error) {
    const offset = /at position (\d+)/u.exec(error.message)?.[1];
    const position = offset !== undefined ? Number(offset)
      : /end of JSON/u.test(error.message) ? String(source).length : undefined;
    throw new DeploymentConfigError('JSON', position === undefined ? '格式错误' : `格式错误（位置 ${position}）`, position);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new DeploymentConfigError('JSON', '顶层应为对象');
  }
  for (const key of ['privateUserIds', 'familyGroupIds', 'noReplyGroupIds', 'rateLimitedGroupIds', 'humanFirstWakeGroupIds']) {
    if (Object.hasOwn(config, key) && !Array.isArray(config[key])) {
      throw new DeploymentConfigError(key, '应为数组');
    }
  }
  if (requireOwner && !config.privateUserIds?.length) {
    throw new DeploymentConfigError('privateUserIds', '需填写至少一个主人编号');
  }
  if (config.allowedGroups != null && (typeof config.allowedGroups !== 'object' || Array.isArray(config.allowedGroups))) {
    throw new DeploymentConfigError('allowedGroups', '应为对象');
  }
  return config;
}

function readDeploymentJson(file, options) {
  try {
    return parseDeploymentJson(fs.readFileSync(file, 'utf8'), options);
  } catch (error) {
    if (error.code === 'ENOENT') throw new DeploymentConfigError('文件', '缺失，请在部署根创建');
    throw error;
  }
}

module.exports = { DeploymentConfigError, parseDeploymentJson, readDeploymentJson };
