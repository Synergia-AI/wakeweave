// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { memorySettings, settingsForBase } = require('../../core/config/memory-backend.js');
const { createHttpService } = require('./hub-memory-transport.js');

const HUB_BASE_DEFAULT = memorySettings({}).baseUrl ?? null;
const unavailable = async () => ({ status: 0, data: null, reason: 'not_configured' });
const none = Object.freeze({
  type: 'none', base: null,
  health: async () => ({ backend: 'local', connection: null }),
  search: async () => ({ status: 200, data: { items: [], total: 0 } }),
  remember: async () => ({ writeOutcome: 'not_configured', result: '未配置记忆服务' }),
  get: unavailable,
  watch: unavailable,
  receipt: unavailable,
});

function createMemoryService(config, { profile, fetchImpl } = {}) {
  const settings = memorySettings(config, profile);
  return settings.type === 'none' ? none : createHttpService(settings, fetchImpl, profile?.runtimeIdentity);
}

// 保留直接传 base 的老调用者。引擎从入口拿到完整实例，不再按轮次读配置。
function serviceForBase(base = HUB_BASE_DEFAULT) {
  return base ? createHttpService(settingsForBase(base)) : none;
}

module.exports = { createMemoryService, serviceForBase, HUB_BASE_DEFAULT };
