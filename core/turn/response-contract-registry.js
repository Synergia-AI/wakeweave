// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// response-contract-registry.js —— 回复合约注册表。
// 别的模块把自己的合约（core/contracts/response-contract.js 的形状）登记在这里，core/turn 按 id 查。
// 现在只有心跳登记：heartbeat/round/heartbeat-contract.js 一加载就登记自己的 heartbeat_actions_v1（同时是自主回合合约），
// 引擎装配点（apps/engine/composition/turn-ports-composition.js）也显式加载它，保证引擎一起来就认得这个合约。
// 内置的两种合约不经这里（见 response-contracts.js）。注册表是进程内的一份；同一个 id 只能登记同一个对象（重复登记同一个对象是空操作）。

const { assertResponseContract, assertAutonomousRoundContract } = require('../contracts/response-contract.js');

const registered = new Map();
const listeners = [];
let autonomous = null;

function registerResponseContract(contract) {
  assertResponseContract(contract);
  const existing = registered.get(contract.id);
  if (existing === contract) return contract;
  if (existing) throw new Error(`response contract ${contract.id} 已经登记过另一个实现`);
  registered.set(contract.id, contract);
  for (const listener of listeners) listener(contract.id);
  return contract;
}

/** 自主回合（心跳）用的合约：登记成普通合约，同时记成「自主回合合约」。只能有一个。 */
function registerAutonomousRoundContract(contract) {
  assertAutonomousRoundContract(contract);
  if (autonomous && autonomous !== contract) throw new Error(`自主回合合约已经是 ${autonomous.id}，不能再登记 ${contract.id}`);
  registerResponseContract(contract);
  autonomous = contract;
  return contract;
}

function registeredResponseContract(id) {
  return registered.get(id) || null;
}

/** 自主回合合约；没登记就抛（自主回合只会由心跳发起，心跳加载时已经登记）。 */
function autonomousRoundContract() {
  if (!autonomous) throw new Error('没有登记自主回合合约（心跳的 heartbeat-contract.js 没加载）');
  return autonomous;
}

/** response-contracts.js 用它把登记进来的 id 并进 RESPONSE_CONTRACTS（已经登记过的立刻补一遍）。 */
function onResponseContractRegistered(listener) {
  listeners.push(listener);
  for (const id of registered.keys()) listener(id);
}

module.exports = {
  registerResponseContract, registerAutonomousRoundContract, registeredResponseContract, autonomousRoundContract,
  onResponseContractRegistered,
};
