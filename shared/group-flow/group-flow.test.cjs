// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('shared flow parser reports the 20-turn clamp', () => {
  const modulePath = path.resolve(__dirname, 'group-flow.cjs');
  const script = `
    const assert = require('node:assert/strict');
    const flow = require(${JSON.stringify(modulePath)});
    assert.deepEqual(flow.parseFlowCommand('/flow 20'), { action: 'set', limit: 20, asked: 20, clamped: false });
    assert.deepEqual(flow.parseFlowCommand('/flow 99999'), { action: 'set', limit: 20, asked: 99999, clamped: true });
    const result = flow.applyFlowCommand('-1001', flow.parseFlowCommand('/flow 99999'), { now: 1000, ttlMs: 5000 });
    assert.equal(result.limit, 20);
    assert.equal(result.maxLimit, 20);
    assert.equal(flow.flowLimitFor('-1001', 2000), 20);
    assert.equal(flow.flowLimitFor('-1001', 7000), null);
    console.log(flow.FLOW_FILE);
  `;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'group-flow-test-'));
  const { spawnSync } = require('node:child_process');
  const run = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const statePath = run.stdout.trim();
  assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
  fs.rmSync(home, { recursive: true, force: true });
});
