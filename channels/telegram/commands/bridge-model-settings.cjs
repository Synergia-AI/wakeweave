// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { createConfigJsonStore } = require('../../../core/config/config-json-store.js');
const { applyPresetToConfig, persistModelSettings } = require('../../../core/config/model-settings.js');

function createModelSettingsFile(configPath, MODEL_PRESETS) {
  const store = createConfigJsonStore(configPath);

  function persistPresetToConfig(stationKey, target, modelName) {
    try {
      const { unchanged } = store.update((config) => ({
        unchanged: !applyPresetToConfig(config, stationKey, target, modelName),
      }), { newline: true });
      if (!unchanged && MODEL_PRESETS[stationKey]) {
        MODEL_PRESETS[stationKey][target === 'group' ? 'group' : 'main'] = modelName;
      }
    } catch (error) {
      console.error(`写回 modelPresets 失败（不影响本次切换，仅影响下次一键换站）：${diagnosticError(error)}`);
    }
  }

  function persistModelToConfig(target, model) {
    try {
      persistModelSettings(store, target, model);
    } catch (error) {
      console.error(`[model-cmd] config.json 持久化失败（内存态已生效，重启前记得手动改）：${diagnosticError(error)}`);
    }
  }
  return { persistPresetToConfig, persistModelToConfig };
}

module.exports = { createModelSettingsFile };
