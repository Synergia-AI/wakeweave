// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { deployPath, deployRoot } = require('./deploy-root.js');
const { installedDeployProfile } = require('../contracts/deploy-profile.js');

function normalizeMemoryHubBase(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('记忆服务地址须为不含凭据、查询参数或片段的 HTTP(S) URL。');
  }
  return url.href.replace(/\/+$/u, '');
}

function normalizeMemoryHubServiceToken(value) {
  if (typeof value !== 'string' || value.length !== 64 || /[^0-9a-f]/u.test(value)) {
    throw new Error('旧配置凭据须为 64 位小写十六进制值。');
  }
  return value;
}

function normalizeService(value) {
  if (value?.type === 'none' && Object.keys(value).length === 1) return { type: 'none' };
  if (value?.type !== 'http' || Object.keys(value).some(key => !['type', 'baseUrl', 'token'].includes(key))) {
    throw new Error('memoryService 须选择 none 或 http。');
  }
  const service = { type: 'http', baseUrl: normalizeMemoryHubBase(value.baseUrl) };
  if (Object.hasOwn(value, 'token')) {
    if (typeof value.token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/u.test(value.token)) {
      throw new Error('记忆服务 Bearer 凭据格式无效。');
    }
    service.token = value.token;
  }
  return service;
}

function memorySettings(config, profile = installedDeployProfile()) {
  if (Object.hasOwn(config, 'memoryService')) return normalizeService(config.memoryService);
  if (config.memoryHub === false) return { type: 'none' };
  // 部署档案可显式选择已有内网协议。公开档案没有缺省服务地址或身份。
  if (profile?.memoryService?.type === 'http') {
    return { ...profile.memoryService, baseUrl: config.memoryHubBase || profile.memoryService.baseUrl };
  }
  if (!config.memoryHubBase) return { type: 'none' };
  const settings = { type: 'http', baseUrl: normalizeMemoryHubBase(config.memoryHubBase) };
  // 仅显式旧配置沿用已登记的身份和回执标识。
  settings.principal = profile?.runtimeIdentity?.agentKey ?? profile?.tetherMemory?.hubPrincipal ?? 'engine';
  if (Object.hasOwn(config, 'memoryHubServiceToken')) {
    settings.token = normalizeMemoryHubServiceToken(config.memoryHubServiceToken);
    if (config.memoryHubRecallAdapter === 'agent_bridge') settings.adapter = 'agent_bridge';
  }
  return settings;
}

function memoryHubBase(config, profile) {
  return memorySettings(config, profile).baseUrl ?? null;
}

function memoryHubPrincipal() {
  return installedDeployProfile()?.memoryService?.principal;
}

function settingsForBase(base) {
  if (!base) return { type: 'none' };
  const profile = installedDeployProfile();
  if (profile?.memoryService?.type === 'http') return memorySettings({ memoryHubBase: base });
  let bytes;
  try {
    bytes = fs.readFileSync(deployPath('config.json'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const settings = memorySettings(bytes ? JSON.parse(bytes) : {});
  return settings.baseUrl === base ? settings : normalizeService({ type: 'http', baseUrl: base });
}

function tetherMemoryPaths(config, root = deployRoot()) {
  const profile = installedDeployProfile();
  if (profile?.memoryService?.type !== 'none' && !profile?.tetherMemory) return {};
  const memory = path.resolve(root, config.storage?.root || '.', 'memory');
  return {
    memoryCardDir: config.memoryCardDir || path.join(memory, 'cards'),
    memoryFoldLogDir: config.memoryFoldLogDir || path.join(memory, 'folds'),
    semanticMemoryDir: config.semanticMemoryDir || path.join(memory, 'semantic'),
  };
}

module.exports = { normalizeMemoryHubBase, normalizeMemoryHubServiceToken, normalizeService, memorySettings,
  memoryHubBase, memoryHubPrincipal, settingsForBase, tetherMemoryPaths };
