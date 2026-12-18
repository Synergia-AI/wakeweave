// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { installDeployProfile, installedDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { resolveDeploymentSelection } = require('./deployment-selection.js');

// 顶层调用者已经显式装档时，沿用其选择。
if (!installedDeployProfile()) {
  const selected = require(resolveDeploymentSelection('profile'));
  if (!Object.hasOwn(selected ?? {}, 'deployProfile')) {
    throw new TypeError('AGENT_DEPLOY_PROFILE 选择的入口必须导出 deployProfile');
  }
  installDeployProfile(selected.deployProfile);
}
module.exports = installedDeployProfile();
