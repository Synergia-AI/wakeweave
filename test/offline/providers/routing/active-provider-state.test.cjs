// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
require('../../../../apps/shared/install-agent-deploy-profile.js');
require('../../../../apps/shared/install-agent-persona-pack.js');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { ReferenceClient } = require('./active-provider-reference.cjs');
const clientFile = require.resolve('../../../../apps/engine/composition/openrouter-client.js');
const { OpenRouterClient } = require('../../../../apps/engine/composition/openrouter-client.js');

function fixture(Type) {
  const c = Object.create(Type.prototype);
  const a = { name: 'alpha', model: 'a' };
  const b = { name: 'beta', model: 'b' };
  Object.assign(c, {
    providers: [a, b, { ...b, model: 'b2' }], providerRegistry: new Map([['alpha', a], ['beta', b]]),
    model: 'a', groupModel: 'group', providerStickyMs: 50,
    activeProviderIndex: 0, activeProviderStickyUntil: 0, events: [],
    log(line) { this.events.push([line, this.activeProviderIndex, this.activeProviderStickyUntil]); },
  });
  Object.defineProperty(c, 'groupRouteHealth', { value: {
    resetCooldowns() { c.events.push(['重置群冷却', c.groupModel, c.activeProviderIndex]); },
  } });
  return c;
}

const cases = {
  '粘到备选、禁用过滤、重新命中延长到期时间'(c, tick) {
    const first = c._providerOrder();
    c._markActiveProvider(1);
    tick(49);
    const before = c._providerOrder({ disabledProviderNames: [' ALPHA '] });
    c._markActiveProvider(2);
    tick(1);
    return [first, before, c._providerOrder({ disabledProviderNames: new Set(['alpha']) })];
  },
  '到期当刻只记一次日志，日志发生在清零之前'(c, tick) {
    c._markActiveProvider(1);
    tick(49);
    const sticky = c._providerOrder();
    tick(1);
    return [sticky, c._providerOrder(), c._providerOrder()];
  },
  '回到首选立即清除期限'(c) {
    c._markActiveProvider(2);
    c._markActiveProvider(0);
    return c._providerOrder();
  },
  '跨站解析保留注册表对象及带空格的模型名'(c) {
    const hit = c._resolveCrossStation(' BETA : [推理] v2 ');
    return [hit.model, hit.provider === c.providerRegistry.get('beta'),
      c._resolveCrossStation('other:m'), c._resolveCrossStation('alpha:  ')];
  },
  '主链重排只替换首个匹配站，同时归零粘滞'(c) {
    c._markActiveProvider(2);
    const previous = c.providers;
    const receipt = c.setModel('main', 'beta:new');
    return [receipt, c.providers !== previous, c.providers[1] === previous[0],
      c.providers[2] === previous[2], c._providerOrder()];
  },
  '注册但未在主链的站插在头部'(c) {
    c.providerRegistry.set('gamma', { name: 'gamma', model: 'g' });
    c._markActiveProvider(1);
    return c.setModel('main', 'gamma:new');
  },
  '普通模型仅改链头，群模型清空只重置群冷却'(c) {
    const previous = c.providers;
    c._markActiveProvider(1);
    return [c.setModel('main', 'other:literal'), c.setModel('group', '   '),
      previous === c.providers, c._providerOrder()];
  },
  '空主模型报错且保留状态'(c) {
    c._markActiveProvider(2);
    assert.throws(() => c.setModel('main', ''), { message: '主模型不能为空' });
    return c._providerOrder();
  },
};

for (const [name, run] of Object.entries(cases)) {
  test(name, t => {
    let now;
    t.mock.method(Date, 'now', () => now);
    function trace(Type) {
      now = 1000;
      const c = fixture(Type);
      const result = run(c, ms => { now += ms; });
      return { result, events: c.events, chain: c.providers, main: c.model, group: c.groupModel,
        index: c.activeProviderIndex, until: c.activeProviderStickyUntil };
    }
    assert.deepEqual(trace(OpenRouterClient), trace(ReferenceClient));
  });
}

function checkOwnership(source) {
  assert.doesNotMatch(source, /(?:\.\s*(?:activeProviderIndex|activeProviderStickyUntil)\b|\[\s*['"](?:activeProviderIndex|activeProviderStickyUntil)['"]\s*\])\s*(?:=(?!=)|[+\-*/?&|]=|\+\+|--)/u,
    '客户端不得绕过活动站状态实例写序号或有效期');
}

test('客户端与装配的活动站写入必须通过状态模块', () => {
  const assemblyFile = require.resolve('../../../../apps/engine/composition/openrouter-runtime-assembly.js');
  for (const file of [clientFile, assemblyFile]) checkOwnership(fs.readFileSync(file, 'utf8'));
});

test('把客户端的委托改成直写活动序号，静态检查必须失败', () => {
  const source = fs.readFileSync(clientFile, 'utf8');
  const mutant = source.replace('return activeProviderStateFor(this).markActive(index);', 'this.activeProviderIndex = index;');
  assert.notEqual(mutant, source);
  assert.throws(() => checkOwnership(mutant), /不得绕过活动站/u);
});
