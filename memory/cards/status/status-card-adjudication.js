// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { VALID_FIELDS, VALID_ACTIONS, VALID_CONTEXTS,
  VALID_SLEEP_TYPES, MAX_PROPOSALS_PER_MESSAGE } = require('./status-card-limits');
const { normalizeSaidAt, statusEvidenceClauses, hasBodySelfEvidence,
  statedLabel, hasMealEvidence } = require('./status-card-evidence');
const { isSaidNow } = require('./status-card-time');

// ── 确定性裁决门：默认拒绝，任何不符直接给出拒绝理由 ────────────────────────
// 形状学 eggshell 的 resolve_selection：键集必须精确、枚举必须命中、quote 必须逐字在原文。
function adjudicateStatusProposal(proposal, rawText, { now = Date.now(), validAts = null } = {}) {
  const reject = (reason) => ({ accepted: false, reason });
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return reject('proposal_not_object');
  }
  const keys = Object.keys(proposal).sort().join(',');
  if (keys !== 'action,context,field,quote,saidAt,subject,value') return reject(`schema_keys_mismatch:${keys}`);
  if (proposal.field === 'none') return reject('no_status_fact');
  // 仅接收用户描述自己的状态，避免把对别人说的话记作用户事实，
  if (proposal.subject !== 'self') return reject(`subject_gate:${proposal.subject}`);
  if (!VALID_FIELDS.has(proposal.field)) return reject(`field_invalid:${proposal.field}`);
  if (!VALID_ACTIONS.has(proposal.action)) return reject(`action_invalid:${proposal.action}`);
  if (!VALID_CONTEXTS.has(proposal.context)) return reject(`context_invalid:${proposal.context}`);
  // 语境门：非「现实」一律不进卡。in_scene 与 uncertain 都丢，只是 log 里分开记。
  if (proposal.context !== 'reality') return reject(`context_gate:${proposal.context}`);
  const quote = String(proposal.quote || '');
  if (!quote.trim()) return reject('quote_empty');
  if (!String(rawText || '').includes(quote)) return reject('quote_not_verbatim');
  // saidAt 必须属于本批消息的时间戳集合（eggshell date_options 精神：
  // 模型只能指认真实出现过的时刻，不能发明）。输入里时间戳包在方括号内，模型时不时
  // 模型可能连时间戳的括号一并抄入。忽略这些括号和外围空白，仍不匹配才拒绝为未知时间。
  const saidAt = normalizeSaidAt(proposal.saidAt);
  if (validAts && !validAts.has(saidAt)) return reject(`saidat_not_in_batch:${proposal.saidAt}`);
  const value = proposal.value;
  if (!value || typeof value !== 'object') return reject('value_not_object');
  const evidence = statusEvidenceClauses(String(rawText), quote);
  if (!evidence.length) return reject('context_unproven');
  if (proposal.field === 'sleep') {
    if (proposal.action !== 'add') return reject('sleep_only_add');
    if (isSaidNow(value.when) && evidence.every(c =>
      /(?:[零一二两三四五六七八九十\d]+点(?:左右|多|半)?|\d{1,2}:\d{2})(?:才|就)?(?:入?睡|醒)(?:的|了)/u.test(c))) {
      return reject('explicit_sleep_time_not_now');
    }
    if (!VALID_SLEEP_TYPES.has(value.type)) return reject(`sleep_type_invalid:${value.type}`);
    if (value.type === 'active_after_sleep') return reject('sleep_derived_only');
    const negated = value.type === 'fell_asleep'
      ? /(?:没(?:有)?|未(?:曾)?|不(?:能|想)?|无法)(?:能|再|去)?(?:入睡|睡着|睡觉|睡)|睡不着|失眠|睡醒|(?:明天|以后|计划|打算).{0,12}睡/u
      : /没(?:有)?醒|还未醒|醒不来/u;
    const supports = value.type === 'fell_asleep' ? /入睡|睡|眯|晚安/u : /醒|起床|起来|起了/u;
    if (!evidence.some(c => !negated.test(c) && supports.test(c))) return reject('sleep_value_unsupported');

  }
  if (proposal.field === 'body') {
    if (proposal.action === 'clear') {
      // 撤销只认在案 id；原因（可选）与 quote 同权：必须逐字在原文里
      if (!/^sym-\d+$/.test(String(value.id || ''))) return reject(`clear_id_invalid:${value.id}`);
      if (value.because != null && !String(rawText || '').includes(String(value.because))) {
        return reject('because_not_verbatim');
      }
    } else if (!String(value.symptom || '').trim()) return reject('symptom_empty');
    if (!hasBodySelfEvidence(String(rawText || ''), quote, value.symptom)) return reject('subject_unproven:body');
    if (proposal.action === 'add' && !evidence.some(c => statedLabel(c, value.symptom, 'body'))) return reject('symptom_value_unsupported');
  }
  if (proposal.field === 'activity') {
    if (proposal.action !== 'add') return reject('activity_only_add');
    if (!String(value.doing || '').trim()) return reject('doing_empty');
    if (!evidence.some(c => statedLabel(c, value.doing, 'activity'))) return reject('activity_value_unsupported');
  }
  if (proposal.field === 'meal') {
    if (proposal.action !== 'add') return reject('meal_only_add');
    if (!String(value.food || '').trim()) return reject('food_empty');
    // 评价味道或表达想吃不等于实际进食，缺少明确消费证据时不入卡。
    if (!evidence.some((clause) => hasMealEvidence(clause, value.food, String(rawText)))) return reject('meal_taste_only');
  }
  return { accepted: true, saidAt, at: new Date(now).toISOString() };
}

// 洞3：一条消息的整批提案。合同=数组；超上限整批拒（默认拒绝精神，不悄悄截断）；
// 每项独立裁决、互不连坐。
// 上限只数现实语境提案。场景或不确定提案本来就要丢弃，不能占用现实事实的名额，但总量
// 仍留一道 3 倍宽门防无限刷。
function adjudicateStatusProposals(proposals, rawText, { now = Date.now(), messageCount = 1, validAts = null, sources = null } = {}) {
  if (!Array.isArray(proposals)) {
    return { batchRejected: 'proposals_not_array', verdicts: [] };
  }
  // 合批时上限随消息数放宽（每条至多 3 项 reality），封顶 9——超了仍整批拒，不悄悄截断
  const limit = Math.min(9, MAX_PROPOSALS_PER_MESSAGE * Math.max(1, messageCount));
  const realityCount = proposals.filter((p) => p?.context === 'reality').length;
  if (realityCount > limit) {
    return { batchRejected: `proposals_over_limit:${realityCount}`, verdicts: [] };
  }
  if (proposals.length > limit * 3) {
    return { batchRejected: `proposals_flood:${proposals.length}`, verdicts: [] };
  }
  const verdicts = proposals.map((p) => {
      if (!sources) return { proposal: p, ...adjudicateStatusProposal(p, rawText, { now, validAts }) };
      const candidates = sources.filter((m) => String(m.at) === normalizeSaidAt(p?.saidAt)
        && String(p?.quote || '').trim() && String(m.text).includes(String(p.quote)));
      const unique = new Map(candidates.map((m) => [JSON.stringify([m.at, m.chatId ?? null, m.text]), m]));
      if (unique.size !== 1) return { proposal: p, accepted: false, reason: unique.size ? 'source_ambiguous' : 'source_not_found' };
      const origin = unique.values().next().value;
      return { proposal: p, origin, ...adjudicateStatusProposal(p, origin.text, { now, validAts }) };
    });
  if (sources) {
    const counts = new Map();
    for (const v of verdicts) {
      if (v.origin && v.proposal.context === 'reality') counts.set(v.origin, (counts.get(v.origin) || 0) + 1);
    }
    for (const v of verdicts) {
      const count = counts.get(v.origin) || 0;
      if (count > MAX_PROPOSALS_PER_MESSAGE) Object.assign(v, { accepted: false, reason: `source_proposals_over_limit:${count}` });
    }
  }
  return { batchRejected: null, verdicts };
}

module.exports = { adjudicateStatusProposal, adjudicateStatusProposals };
