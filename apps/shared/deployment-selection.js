// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('../../core/config/deployment-environment.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { codeRoot } = require('../../core/config/deploy-root.js');

const root = codeRoot();
const local = 'deploy/local/selection.json';
const selections = {
  persona: { variable: 'AGENT_PERSONA_PACK', key: 'personaPack', directory: 'persona', entry: 'index.js' },
  profile: { variable: 'AGENT_DEPLOY_PROFILE', key: 'deployProfile', directory: 'deploy/profiles', entry: 'index.cjs' },
};

class SelectionError extends Error {
  constructor(message, code = 'SELECTION_INVALID') {
    super(message);
    this.code = code;
  }
}

function selectionFile(env = process.env) {
  const configured = env.AGENT_DEPLOY_SELECTION_FILE;
  if (!configured) return path.join(root, local);
  if (!path.isAbsolute(configured)) throw new SelectionError('AGENT_DEPLOY_SELECTION_FILE 需要绝对路径。');
  return configured;
}

function readLocal(env) {
  const file = selectionFile(env);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new SelectionError(`无法读取部署选择文件 ${file}，请检查读权限和 AGENT_DEPLOY_SELECTION_FILE。`);
  }
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // 解析异常可能包含文件原文。与非对象统一提示修复方法。
  }
  throw new SelectionError(`请修复部署选择文件 ${file}，需要有效的 JSON 对象。`
    + '请核对 AGENT_DEPLOY_SELECTION_FILE，示例见 deploy/selection.example.json。', 'SELECTION_JSON');
}

function resolveDeploymentSelection(kind, env = process.env) {
  const { variable, key, directory, entry } = selections[kind];
  const override = environmentValue(variable, env);
  const selected = override ?? readLocal(env)[key];
  const hint = override == null
    ? `请设置环境变量或填写 ${selectionFile(env)}，示例见 deploy/selection.example.json`
    : `请核对环境变量 ${variable}。`;
  if (selected === undefined) throw new SelectionError(`缺少部署选择 ${variable}。${hint}`);
  if (typeof selected !== 'string' || !selected || selected.includes('\0')) {
    throw new SelectionError(`部署选择 ${variable} 必须是包名或绝对路径。${hint}`);
  }
  const absolute = path.isAbsolute(selected);
  if (!absolute && !/^[\w-]+(?:\.[\w-]+)*$/.test(selected)) {
    throw new SelectionError(`部署选择 ${variable} 必须是包名或绝对路径。${hint}`);
  }

  const base = absolute ? selected : path.join(root, directory, selected);
  // 绝对路径可直接指向模块入口。附属制品以实际入口的目录为准。
  const candidates = [path.join(base, entry)];
  if (absolute && /\.(?:cjs|js)$/.test(base)) candidates.push(base);
  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  throw new SelectionError(`找不到 ${variable} 选择的入口模块。${hint}`);
}

module.exports = { SelectionError, resolveDeploymentSelection, selectionFile };
