// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { deployRoot } = require('../../../core/config/deploy-root.js');
const { installedDeployProfile } = require('../../../core/contracts/deploy-profile.js');

function allowsLibraryBackground() {
  return installedDeployProfile()?.stationLibrary?.background === true;
}

function libraryProviders({ root = deployRoot(), config, backgroundOnly = false, baseModel, baseFoldModel, unavailableLibrary }) {
  if (backgroundOnly && !allowsLibraryBackground()) return [];
  if (!fs.existsSync(path.join(root, 'stations.json'))) return [];
  const { createStationStore } = require('./store.js');
  const { catalog, keys } = createStationStore(root).read();
  return catalog.stations
    .filter(({ id, verification }) => {
      const reason = !Object.hasOwn(keys, id) || !keys[id] ? '缺少凭据'
        : verification?.ok !== true ? '未发布通过的验证' : null;
      if (reason) unavailableLibrary?.set(id, reason);
      return reason === null;
    })
    .map(({ id, label, baseUrl, models }) => {
      const preset = Object.hasOwn(config.modelPresets || {}, id) ? config.modelPresets[id] : null;
      const model = preset?.main || models[0] || config.model || baseModel;
      return {
        name: id, stationKey: id, stationLabel: preset?.label || label,
        apiKey: keys[id], url: baseUrl + '/chat/completions', model, foldModel: preset?.fold || model || baseFoldModel,
      };
    });
}

module.exports = { allowsLibraryBackground, libraryProviders };
