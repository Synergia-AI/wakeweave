// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 将真实消息按冲击表换算成九维命中。只做确定性的字面匹配和发送者、定向回应的结构判断，不调用模型或推断情绪。
// 用户和角色可通过数据表调整命中词，无需修改匹配逻辑。
const fs = require('node:fs');
const { BASELINES } = require('../core/heartbeat-core');
const { resourcePath } = require('../../core/config/deploy-root.js');

const DEFAULT_TABLE = resourcePath('heartbeat-impulse-table.json');
const FROM = new Set(['owner', 'any', 'self']);
const WHEN = new Set(['addressed', 'dm']);

function validDelta(value) {
  return Number.isFinite(value) && value !== 0 && value >= -.1 && value <= .1;
}
function strings(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(term => typeof term !== 'string' || !term)) throw new Error(`impulse_table_${name}_invalid`);
  return value;
}
function validateImpulseTable(table) {
  if (!table || table.version !== 1) throw new Error('impulse_table_version_invalid');
  const { dm, group } = table.cooldownMs || {};
  if (![dm, group].every(ms => Number.isSafeInteger(ms) && ms >= 0)) throw new Error('impulse_table_cooldown_invalid');
  const caps = typeof table.hourlyCap === 'number' ? { default: table.hourlyCap } : table.hourlyCap;
  if (!caps || !Object.entries(caps).every(([drive, cap]) => (drive === 'default' || Object.hasOwn(BASELINES, drive))
      && Number.isFinite(cap) && cap > 0 && cap <= 1) || !Number.isFinite(caps.default)) throw new Error('impulse_table_cap_invalid');
  for (const entry of table.foregroundSettles || []) {
    if (!entry || !Object.hasOwn(BASELINES, entry.drive) || !Number.isFinite(entry.factor) || entry.factor <= 0 || entry.factor >= 1
        || !(entry.chats === 'groups' || entry.chats === 'any' || strings(entry.chats, 'chats').length)) throw new Error('impulse_table_settle_invalid');
  }
  const rule = (entry, kind) => {
    if (!entry || !Object.hasOwn(BASELINES, entry.drive) || !validDelta(entry.delta) || !FROM.has(entry.from)) {
      throw new Error(`impulse_table_${kind}_invalid`);
    }
  };
  for (const entry of table.keywords || []) {
    rule(entry, 'keyword');
    if (entry.when !== undefined && !WHEN.has(entry.when)) throw new Error('impulse_table_when_invalid');
    if (!strings(entry.terms, 'terms').length) throw new Error('impulse_table_terms_invalid');
    strings(entry.exclude, 'exclude');
  }
  for (const entry of table.structural || []) {
    rule(entry, 'structural');
    if (!WHEN.has(entry.when)) throw new Error('impulse_table_when_invalid');
  }
  const release = table.release;
  if (release) {
    if (!Object.hasOwn(BASELINES, release.drive) || !Number.isFinite(release.factor) || release.factor < 0 || release.factor > 1
        || !Number.isSafeInteger(release.refractoryMs) || release.refractoryMs < 0
        || !strings(release.chats, 'chats').length
        || !(strings(release.terms, 'terms').length || typeof release.pattern === 'string')) throw new Error('impulse_table_release_invalid');
    strings(release.exclude, 'exclude'); strings(release.blockedBefore, 'blockedBefore');
    if (release.pattern !== undefined) new RegExp(release.pattern, 'gu');
    if (release.blockedWindow !== undefined && !(Number.isSafeInteger(release.blockedWindow) && release.blockedWindow >= 0)) {
      throw new Error('impulse_table_release_invalid');
    }
  }
  return table;
}
function loadImpulseTable(file = DEFAULT_TABLE) {
  return validateImpulseTable(JSON.parse(fs.readFileSync(file, 'utf8')));
}

// Remove excluded compounds first so 「注射」 never counts as 「射」.
function contains(text, terms, exclude = []) {
  let haystack = text;
  for (const word of exclude) haystack = haystack.split(word).join('\u0000');
  const lower = haystack.toLowerCase();
  return terms.find(term => lower.includes(term.toLowerCase())) ?? null;
}

// message: { text, isOwner, isGroup, addressed, isSelf }
// 角色的消息可以推动自己的九维。isSelf 只看 from=self 的词，
// 别人的词表不拿来套他的嘴；from=self 的词也不会被别人的消息触发。
function matchImpulse(table, message) {
  const text = String(message.text || '');
  const allowed = from => message.isSelf === true ? from === 'self'
    : from === 'any' || (from === 'owner' && message.isOwner === true);
  const hits = [];
  // when=addressed 要求定向消息，即私聊、回复、提及或正文点名。用户的命中不受这个条件限制。
  const toHim = message.isGroup === false || message.addressed === true || message.isOwner === true;
  for (const entry of table.keywords || []) {
    if (!allowed(entry.from)) continue;
    if (entry.when === 'addressed' && !toHim) continue;
    if (entry.when === 'dm' && message.isGroup !== false) continue;
    const term = contains(text, entry.terms, entry.exclude);
    if (term !== null) hits.push({ drive: entry.drive, delta: entry.delta, rule: `kw:${term}` });
  }
  for (const entry of table.structural || []) {
    if (!allowed(entry.from)) continue;
    if (entry.when === 'addressed' && message.addressed === true) hits.push({ drive: entry.drive, delta: entry.delta, rule: 'addressed' });
    if (entry.when === 'dm' && message.isGroup === false) hits.push({ drive: entry.drive, delta: entry.delta, rule: 'dm' });
  }
  return hits;
}

// 获准亲密聊天内，角色的已确认消息只有明确表示释放完成才触发降低。意图、否定和假设不算，
// 有想、要、快、让、准、不、别、求、忍……（想射、求射、不准射、快射了）都不算。
function matchRelease(table, { chatRef, text }) {
  const release = table.release;
  if (!release || !release.chats.includes(chatRef)) return null;
  let haystack = String(text || '');
  for (const word of release.exclude || []) haystack = haystack.split(word).join('\u0000');
  const done = { drive: release.drive, factor: release.factor, refractoryMs: release.refractoryMs };
  if (typeof release.pattern === 'string') {
    const window = release.blockedWindow ?? 6, blocked = release.blockedBefore || [];
    for (const match of haystack.matchAll(new RegExp(release.pattern, 'gu'))) {
      const before = haystack.slice(Math.max(0, match.index - window), match.index);
      if (!blocked.some(word => before.includes(word))) return { ...done, term: match[0] };
    }
    return null;
  }
  const term = contains(haystack, release.terms, []);
  return term === null ? null : { ...done, term };
}

// 普通的已确认回复会令驱动轻微收敛。
function matchSettles(table, { chatRef }) {
  return (table.foregroundSettles || []).filter(entry => entry.chats === 'any'
    || (entry.chats === 'groups' && chatRef !== 'owner_dm')
    || (Array.isArray(entry.chats) && entry.chats.includes(chatRef)));
}

module.exports = { DEFAULT_TABLE, loadImpulseTable, validateImpulseTable, matchImpulse, matchRelease, matchSettles };
