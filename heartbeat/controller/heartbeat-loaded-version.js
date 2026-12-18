// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { createHash, randomUUID } = require('node:crypto');

function implementationShape(value) {
  if (typeof value === 'function') return { kind: 'function', body: Function.prototype.toString.call(value) };
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
    .map(key => [key, implementationShape(value[key])]));
  return value;
}

// Measure the implementation objects in this process, not files on disk or a
// Git HEAD that could have changed without reloading this running instance.
function captureLoadedHeartbeatVersion({ implementations, clock = Date.now }) {
  const body = JSON.stringify(implementationShape(implementations));
  return { schemaVersion: 1, instanceId: randomUUID(), processId: process.pid, initializedAt: clock(),
    nodeVersion: process.version, deploymentCommit: null,
    implementationFingerprint: { algorithm: 'sha256', scope: 'supplied_loaded_function_bodies_and_core_exports',
      value: createHash('sha256').update(body).digest('hex'),
      limitation: '不证明全部闭包依赖、磁盘文件或Git提交；生产加载需另外核对部署hash与进程。' } };
}

module.exports = { captureLoadedHeartbeatVersion };
