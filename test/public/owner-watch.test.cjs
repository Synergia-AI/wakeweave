// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const contract = require('../../contracts/interop/owner-watch/cases.json');
const { fragment } = require('../fixtures/memory-context.cjs');

const contextHeader = 'x-hub-effective-context';
const registeredCases = contract.cases.filter(item => Object.hasOwn(item, 'tool_args'));

test('可选穿戴查询按契约验证场景和响应', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-watch-contract-'));
  try {
    Object.assign(process.env, {
      AGENT_DEPLOY_ROOT: root,
      AGENT_DEPLOY_PROFILE: 'example',
      AGENT_PERSONA_PACK: 'example',
    });
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(fragment), { mode: 0o600 });
    require('../../apps/shared/install-agent-deploy-profile.js');
    require('../../apps/shared/install-agent-persona-pack.js');
    const { memoryHubBase } = require('../../core/config/memory-backend.js');
    const { registerBridgeTools } = require('../../tools/bridge-tool-registration.js');
    const { GROUP_CONTEXT_UNCONFIRMED } = require('../../memory/recall/memory-context.js');

    const base = memoryHubBase(fragment);
    const { toolsByName } = registerBridgeTools({ hubBase: base, toolPolicy: {}, searchCodeCwd: [] }, {
      readFileRoots: [root], agentWorkspaceRoots: [], diaryDir: root, log: () => {},
    });
    const tool = toolsByName.get('hub_watch');
    assert.ok(tool);
    assert.deepEqual(tool.definition.function.parameters.properties.kind.enum,
      ['trend', 'nights', 'day', 'samples', 'metrics', 'events']);

    let active;
    let calls = 0;
    let overrideConfirmation;
    t.mock.method(globalThis, 'fetch', async (address, options) => {
      calls++;
      const url = new URL(address);
      assert.equal(address.split('?')[0], base + contract.path);
      assert.equal(url.pathname, contract.path);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, `Bearer ${fragment.memoryHubServiceToken}`);
      assert.equal(options.headers['X-Hub-Context'], active.context);
      const query = Object.fromEntries(url.searchParams);
      assert.deepEqual(query, active.query);
      const response = active.response;
      const headers = new Headers(response.headers);
      if (overrideConfirmation !== undefined) {
        headers.delete(contextHeader);
        for (const value of overrideConfirmation) headers.append(contextHeader, value);
      }
      return new Response(response.body, { status: response.status, headers });
    });

    for (active of registeredCases) {
      const reply = await tool.execute(active.tool_args, { hubContext: active.context });
      const { status, body } = active.response;
      const expected = status === 200 ? { result: body }
        : status === 403 ? { error: GROUP_CONTEXT_UNCONFIRMED }
          : { result: `没查到：${JSON.parse(body).error.message}` };
      assert.deepEqual(reply, expected, active.name);
    }

    active = registeredCases.find(item => item.name === 'trend-utc8');
    for (overrideConfirmation of [[], ['dm'], [active.context, active.context]]) {
      assert.deepEqual(await tool.execute(active.tool_args, { hubContext: active.context }),
        { error: GROUP_CONTEXT_UNCONFIRMED });
    }
    assert.equal(calls, registeredCases.length + 3);
  } finally {
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
});
