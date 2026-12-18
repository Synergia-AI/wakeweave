// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const path = require('node:path');
const { createMemoryService } = require('../../../memory/recall/memory-service.js');
const { readJson } = require('./files.cjs');

function createMemoryBackendStatus({ root, fetchImpl = globalThis.fetch }) {
  return async function status() {
    try {
      return await createMemoryService(readJson(path.join(root, 'config.json')), { fetchImpl }).health();
    } catch {
      return { backend: 'unknown', connection: 'invalid_config' };
    }
  };
}

module.exports = { createMemoryBackendStatus };
