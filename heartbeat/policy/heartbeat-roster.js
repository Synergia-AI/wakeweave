// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { resourcePath } = require('../../core/config/deploy-root.js');
const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');

const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

const roster = require(resourcePath('heartbeat-roster.json'));

const { family, ...hostRegistry } = requireDeploySection('heartbeatGroups');
module.exports = { ...roster, hostRegistry: { ...hostRegistry, [runtimeName('familyGroupRef')]: family } };
