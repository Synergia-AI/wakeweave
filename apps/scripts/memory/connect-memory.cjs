// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const { deployPath } = require('../../../core/config/deploy-root.js');
const { createConfigJsonStore } = require('../../../core/config/config-json-store.js');
const { normalizeMemoryHubBase, normalizeMemoryHubServiceToken, normalizeService } = require('../../../core/config/memory-backend.js');

function importConnection(fragment, store) {
  if (!fragment || typeof fragment !== 'object' || Array.isArray(fragment)) {
    throw new Error('记忆服务配置片段须为 JSON 对象。');
  }
  const keys = Object.keys(fragment);
  if (keys.length === 1 && Object.hasOwn(fragment, 'memoryService')) {
    const service = normalizeService(fragment.memoryService);
    return store.update(config => {
      config.memoryService = service;
      delete config.memoryHub;
      delete config.memoryHubBase;
      delete config.memoryHubServiceToken;
      delete config.memoryHubRecallAdapter;
    }, { fileMode: service.token ? 0o600 : undefined });
  }
  if (keys.length === 1 && fragment.memoryHub === false) {
    return store.update(config => {
      delete config.memoryService;
      config.memoryHub = false;
      delete config.memoryHubRecallAdapter;
      delete config.memoryHubServiceToken;
    });
  }
  if (keys.some(key => key !== 'memoryHubBase' && key !== 'memoryHubServiceToken')) {
    throw new Error('接入片段须包含 memoryHubBase，可附上 memoryHubServiceToken。');
  }
  if (typeof fragment.memoryHubBase !== 'string') throw new Error('接入片段缺少 memoryHubBase。');
  const base = normalizeMemoryHubBase(fragment.memoryHubBase);
  const token = Object.hasOwn(fragment, 'memoryHubServiceToken')
    ? normalizeMemoryHubServiceToken(fragment.memoryHubServiceToken) : null;
  const result = store.update(config => {
    if (!token && (config.memoryService?.token || config.memoryHubServiceToken?.trim())) {
      return { unchanged: true };
    }
    delete config.memoryService;
    if (!token || token !== config.memoryHubServiceToken) delete config.memoryHubRecallAdapter;
    config.memoryHubBase = base;
    config.memoryHub = true;
    if (token) config.memoryHubServiceToken = token;
    else delete config.memoryHubServiceToken;
  }, { fileMode: token ? 0o600 : undefined });
  if (result?.unchanged) return { needsPairing: true, applied: false };
  return { needsPairing: !token };
}

if (require.main === module) {
  try {
    const fragment = JSON.parse(fs.readFileSync(0, 'utf8'));
    const result = importConnection(fragment, createConfigJsonStore(deployPath('config.json')));
    if (result?.applied === false) {
      console.error('未应用旧版接入片段，已保留现有配对。请提供完整配置。');
      console.error('Legacy fragment not applied. The existing pairing was kept. Supply the complete configuration.');
      process.exitCode = 2;
    } else if (result?.needsPairing) {
      console.error('旧版接入片段缺少机器凭据。请核对服务的鉴权要求。');
      console.error('The legacy fragment has no machine credential. Check the authentication requirements of your service.');
    }
    if (result?.applied !== false) {
      console.log('已更新记忆后端设置。请按部署方式重启引擎。');
      console.log('Memory backend settings updated. Restart the engine using your normal deployment procedure.');
    }
  } catch {
    console.error('无法更新记忆配置。请检查标准输入中的接入片段与部署根 config.json 的读写权限。');
    console.error('Could not update memory settings. Check the fragment on standard input and read/write permissions for config.json in the deployment directory.');
    process.exitCode = 1;
  }
}

module.exports = { importConnection };
