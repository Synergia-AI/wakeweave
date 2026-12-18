// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('公开示例运行本地与 Hub 双召回契约', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-example-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 维护总闸会预装维护档案，独立进程从公开示例重新装配。
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', path.join(__dirname, 'local-hub-recall.contract-fixture.cjs'),
  ], {
    encoding: 'utf8',
    env: { HOME: root, TMPDIR: root, OPENSSL_CONF: '/dev/null', AGENT_DEPLOY_ROOT: root,
      AGENT_DEPLOY_PROFILE: 'example', AGENT_PERSONA_PACK: 'example' },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
