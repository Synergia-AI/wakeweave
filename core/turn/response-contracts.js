// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../contracts/persona-pack.js');
const { registeredResponseContract, onResponseContractRegistered } = require('./response-contract-registry.js');
const { groupDraft } = require('./group-draft.js');

const TG_GROUP_REPLIES_V1 = 'tg_group_replies_v1';
// 私聊使用自然语言契约，避免模型把群聊的空回复 JSON 原样交给用户。
// 群聊提示曾允许用空 replies 沉默，但校验一度要求至少一条回复，模型就把学到的协议形状误用到私聊。
// 本契约：私聊输出整体是群聊协议形状（只含 replies 键的 JSON 对象）即违约，
// 纠正为自然语言。只拦"整个输出就是一个 replies 对象"，绝不误伤正文里包含
// JSON 代码的正常技术回答。
const DM_NATURAL_TEXT_V1 = 'dm_natural_text_v1';
// 内置两种；别的模块的合约（心跳 heartbeat_actions_v1）登记进 response-contract-registry.js 时并进来。
const RESPONSE_CONTRACTS = new Set([TG_GROUP_REPLIES_V1, DM_NATURAL_TEXT_V1]);
onResponseContractRegistered((id) => RESPONSE_CONTRACTS.add(id));
// 群回复顶层多一个只给他自己看的 look（草稿），可选。桥只发 replies，
// 发群、记忆、折叠视图都不读 look。保留旧版长度常量供兼容探针使用。
// 群聊可随正文提交 heartbeat 感受字段。由前台通信单独丢弃形状不合格的字段，避免整条群回复因此重写。私聊沿用工具路径。
const GROUP_TOP_LEVEL_KEYS = new Set(['look', 'replies', 'react', 'heartbeat']);
const LOOK_MAX_CHARS = 600;
// 沉默轮在他历史里显示成这一句（openrouter-client 的 renderAssistantForContext）。
// 他照着历史把它抄进了 replies，桥原样发进了群；这句是桥的占位，不是他要说的话。
const SILENT_ROUND_TEXT = '（我看了这批群聊消息，这次选择没有插话。）';
const bareSentence = (text) => String(text || '').replace(/[（）()\s]/g, '');

function dropSilentRoundText(replies) {
  const kept = replies.filter((reply) => bareSentence(reply?.text) !== bareSentence(SILENT_ROUND_TEXT));
  if (replies._react) kept._react = replies._react;
  return kept;
}

// 353/354 次群契约重考的唯一原因是模型把合法 JSON 裹进 markdown
// 代码围栏（not_bare_json_object），每次重考重发全量上下文，群聊成本近乎翻倍。
// 只剥"整段输出就是一个围栏块"的外壳；正文夹代码块的输出不受影响，剥出的
// 内容仍走原有全部校验。验收与发送解析共用此入口，放行的必然解析得出。
function stripCodeFence(text) {
  const match = text.match(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/);
  return match ? match[1].trim() : text;
}

// 判断文本是否"整体就是一个群聊协议形状的 JSON 对象"（只含 replies 键）。
// DM 契约用它做违约判定，群契约的结构检查也从这里起步。
function parseRepliesShape(raw) {
  try {
    const text = stripCodeFence(String(raw || '').trim());
    if (!text.startsWith('{') || !text.endsWith('}')) return null;
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!Object.keys(parsed).every(k => GROUP_TOP_LEVEL_KEYS.has(k))) return null;
    if (!parsed.replies) return null;
    if (!Array.isArray(parsed.replies)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function isInternalToolProtocolShape(raw) {
  const text = stripCodeFence(String(raw || '').trim());
  if (!text.startsWith('{') || !text.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(text);
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && ['completed_tool_calls', 'completed_tool_result', 'completed_tool_exchange'].includes(parsed.kind));
  } catch (_) {
    return false;
  }
}

function diagnoseResponseContract(contract, raw, options = {}) {
  if (!contract) return { valid: true, code: 'none' };
  if (!RESPONSE_CONTRACTS.has(contract)) return { valid: false, code: 'unknown_contract' };
  const registered = registeredResponseContract(contract);
  if (registered) return registered.diagnose(raw, options);

  // 私聊契约：输出整体是群聊协议形状 = 违约；其他任何自然语言（哪怕正文里
  // 夹着 JSON 代码块）都合法。空输出也算违约——私聊不存在沉默。
  if (contract === DM_NATURAL_TEXT_V1) {
    const text = String(raw || '').trim();
    if (!text) return { valid: false, code: 'empty' };
    if (isInternalToolProtocolShape(text)) return { valid: false, code: 'dm_internal_tool_protocol' };
    if (parseRepliesShape(text) !== null) {
      return { valid: false, code: 'dm_group_json_shape' };
    }
    return { valid: true, code: 'ok' };
  }

  if (!String(raw || '').trim()) return { valid: false, code: 'empty' };
  const draft = groupDraft(raw, options.allowedReplyToMessageIds);
  return draft ? { valid: true, code: 'ok', replyCount: draft.replies.length }
    : { valid: false, code: 'invalid_group_draft' };
}

function isValidResponseContract(contract, raw, options = {}) {
  return diagnoseResponseContract(contract, raw, options).valid;
}

function responseContractRepairPrompt(contract, options = {}, diagnosis = null) {
  const registered = registeredResponseContract(contract);
  if (registered) return registered.repairPrompt(options, diagnosis);
  if (contract === DM_NATURAL_TEXT_V1) {
    return [
      '上一条输出不是对用户这句话的回应（群聊 replies JSON，或桥接层 completed_tool 数据），不能发送给用户。',
      '私聊没有任何输出协议，也不存在"沉默"选项——用户发来的每句话都需要你真实的回应。',
      `请以 ${requirePersonaSection('names').agent} 本人的身份，用自然语言直接重新回应用户刚才那条消息；只使用工具结果里的事实，不要输出任何 JSON、代码围栏或内部协议，不要解释刚才发生了什么。`,
    ].join('\n');
  }
  if (contract !== TG_GROUP_REPLIES_V1) throw new Error(`未知 response contract: ${contract}`);
  return [
    '上一稿没有可发送的群正文。请直接写回复正文，换行会留在同一条消息里。可以只写 [沉默]。',
    '默认回最新一条，指定目标可在段首写 [回复:编号]，整体回应写 [全群]。',
    requirePersonaSection('group').groupRepairVoice(requirePersonaSection('names')),
  ].join('\n');
}

module.exports = {
  GROUP_TOP_LEVEL_KEYS,
  LOOK_MAX_CHARS,
  SILENT_ROUND_TEXT,
  dropSilentRoundText,
  RESPONSE_CONTRACTS,
  TG_GROUP_REPLIES_V1,
  DM_NATURAL_TEXT_V1,
  diagnoseResponseContract,
  isValidResponseContract,
  responseContractRepairPrompt,
  parseRepliesShape,
  isInternalToolProtocolShape,
};
