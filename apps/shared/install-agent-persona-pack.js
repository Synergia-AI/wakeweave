// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { installPersonaPack, installedPersonaPack } = require('../../core/contracts/persona-pack.js');
const { resolveDeploymentSelection } = require('./deployment-selection.js');

if (!installedPersonaPack()) {
  const selected = require(resolveDeploymentSelection('persona'));
  if (!Object.hasOwn(selected ?? {}, 'personaPack')) {
    throw new TypeError('AGENT_PERSONA_PACK 选择的入口必须导出 personaPack');
  }
  installPersonaPack(selected.personaPack);
}
module.exports = installedPersonaPack();
