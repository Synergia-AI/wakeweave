// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// response-contract.js —— ResponseContract 接口：一种「模型这一轮必须交什么形状的输出」的合约，由拥有它的模块注册进 core。
//
// core/turn 自己带着两种内置合约（私聊自然语言 dm_natural_text_v1、群回复 tg_group_replies_v1，见 response-contracts.js）；
// 别的模块的合约（现在只有心跳的 heartbeat_actions_v1）经 core/turn/response-contract-registry.js 注册进来，
// core 只按 id 查到合约对象、调它的方法，不再 require 心跳。
//
// ResponseContract 形状：
//   id                          → string，请求上下文里 responseContract 的取值（跨进程的线协议名，不能改）
//   diagnose(raw, options)      → { valid: boolean, code: string, … }（valid=false 时 code 说为什么；可以多带字段，如 detail、actions）
//   repairPrompt(options, diagnosis) → string：失约时追加给模型的纠正提示（options 是这一轮的请求上下文）
// 自主回合合约（AutonomousRoundContract）在此之上多两样，core/turn 在自主回合（心跳）里用：
//   outputPrompt()              → string：每一轮贴在系统提示里的输出合同
//   roundMetadata(text, context, runtime) → object：这一轮定稿写进历史的元数据（text 不合约时抛错）

const RESPONSE_CONTRACT_METHODS = Object.freeze(['diagnose', 'repairPrompt']);
const AUTONOMOUS_ROUND_CONTRACT_METHODS = Object.freeze([...RESPONSE_CONTRACT_METHODS, 'outputPrompt', 'roundMetadata']);

function checkMethods(contract, methods, label) {
  if (!contract || typeof contract !== 'object') throw new TypeError(`${label} 必须是对象`);
  if (typeof contract.id !== 'string' || !contract.id.trim()) throw new TypeError(`${label} 缺 id`);
  const missing = methods.filter((name) => typeof contract[name] !== 'function');
  if (missing.length) throw new TypeError(`${label} ${contract.id} 缺方法：${missing.join('、')}`);
  return contract;
}

/** 缺 id 或方法就抛 TypeError，齐了原样返回。 */
function assertResponseContract(contract) {
  return checkMethods(contract, RESPONSE_CONTRACT_METHODS, 'ResponseContract');
}

/** 自主回合合约：在 ResponseContract 之上还要 outputPrompt、roundMetadata。 */
function assertAutonomousRoundContract(contract) {
  return checkMethods(contract, AUTONOMOUS_ROUND_CONTRACT_METHODS, 'AutonomousRoundContract');
}

module.exports = {
  RESPONSE_CONTRACT_METHODS, AUTONOMOUS_ROUND_CONTRACT_METHODS, assertResponseContract, assertAutonomousRoundContract,
};
