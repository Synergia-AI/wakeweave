// SPDX-License-Identifier: AGPL-3.0-only

'use strict';

const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

/*
 * agy-turn-delta.js —— 每轮只送这扇窗里还没有的东西
 *
 * 为什么：agy 的窗是连续的，送过一次就一直在里面；可「可用通信」整张 JSON（约 6,700 字）和群规则提醒（约 2,000 字）
 * 原来每批群聊原样重送，原物区的图也每批重附。一批群聊 prompt 约 10,600 字，真正的群消息只有约 930 字。
 *
 * 三件事，都是纯函数，状态只放在执行器的 lastDynamicHashes 里（键以 § 开头，和动态块名字分开）：
 *   commDelta：可用通信按栏比对，只送变了的栏；deliverySummaries 只送新增回执；mind 只送变了的子项。
 *              每 refreshEvery 轮整份重送一次，免得规则离得太远。
 *   groupRulesDelta：群规则提醒（含群版工具规则、工具名对照）按版本记；这扇窗里送过同一版、没到 refreshEvery 轮，就换成一句短提醒。
 *   dedupeImages：群聊批里这扇窗已经附过的图（按内容散列认）不再附，在桥资料里说清哪几张没再附。
 * lastDynamicHashes 跟着这一轮一起提交（被拒撤回、走 API 时不提交）；换窗时整份重置，新窗第一轮自然整份送。
 */

const crypto = require('node:crypto');

const PREFIX = '§';
const COMM = '§comm.';
const RULES = '§grpRules.';
const IMG = '§img.';
const MAX_RULE_VARIANTS = 8;
const MAX_IMAGE_KEYS = 200;

const COMM_DELTA_NOTE = '（只列和这扇窗里你最近看到的那份相比有变化的栏；没列的栏照旧，以前面最近那份为准。'
  + 'deliverySummaries 只列新增的回执，mind 只列变了的那几项。）';
const COMM_CLEARED = '（这一块现在是空的；之前给过的那份已过时，不再作数）';

const hash = (value) => crypto.createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value === undefined ? null : value))
  .digest('hex').slice(0, 16);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 从 hashes 里取出某一族（前缀）的键。 */
function pickFamily(hashes, prefix) {
  const out = {};
  for (const [key, value] of Object.entries(isPlainObject(hashes) ? hashes : {})) if (key.startsWith(prefix)) out[key] = value;
  return out;
}

/**
 * 合并：base 里的动态块散列（去掉 § 键）+ last 里没被这一轮更新的 § 族 + 这一轮各族的完整新值。
 * updates 是 { 前缀: 该族完整的新键值 }，给了哪个前缀，旧的那一族就整族换掉。
 */
function mergeDeltaHashes(base, last, updates) {
  const out = {};
  for (const [key, value] of Object.entries(isPlainObject(base) ? base : {})) if (!key.startsWith(PREFIX)) out[key] = value;
  const replaced = Object.keys(updates || {});
  for (const [key, value] of Object.entries(pickFamily(last, PREFIX))) {
    if (!replaced.some((prefix) => key.startsWith(prefix))) out[key] = value;
  }
  for (const family of Object.values(updates || {})) Object.assign(out, family);
  return out;
}

/** 可用通信 → 各栏的散列（deliverySummaries 记每条回执的散列，mind 按子项记）。 */
function commFieldHashes(obj) {
  const out = {};
  for (const [field, value] of Object.entries(obj)) {
    if (field === 'deliverySummaries' && Array.isArray(value)) out[`${COMM}deliv`] = JSON.stringify(value.map(hash));
    else if (field === 'mind' && isPlainObject(value)) {
      for (const [sub, subValue] of Object.entries(value)) out[`${COMM}mind.${sub}`] = hash(subValue);
    } else out[`${COMM}f.${field}`] = hash(value);
  }
  return out;
}

/**
 * 可用通信这一块。text 是 dynamicBlocks 给的那一串（工具接上时是纯 JSON）。
 * 返回 { text, hashes（§comm. 整族）, mode }：mode 是 full / delta / unchanged / whole / cleared / empty。
 * text 为空表示这一轮不送这一块。
 */
function commDelta({ text, last = {}, refreshEvery = 30 }) {
  const raw = String(text || '').trim();
  const prev = pickFamily(last, COMM);
  if (!raw) {
    const had = Object.keys(prev).length > 0;
    return { text: had ? COMM_CLEARED : '', hashes: {}, mode: had ? 'cleared' : 'empty' };
  }
  let obj = null;
  if (raw.startsWith('{')) { try { obj = JSON.parse(raw); } catch (_) { obj = null; } }
  if (!isPlainObject(obj)) {
    // 工具没接上那一版前面带一句说明，不是纯 JSON：整块比一次，变了才送
    const whole = hash(raw);
    return prev[`${COMM}whole`] === whole
      ? { text: '', hashes: { [`${COMM}whole`]: whole }, mode: 'unchanged' }
      : { text: raw, hashes: { [`${COMM}whole`]: whole }, mode: 'whole' };
  }
  const current = commFieldHashes(obj);
  // 这一轮没有的栏（私聊那份没有 heartbeatNote）留着旧散列：它没变，只是这条车道不带
  const carried = {};
  for (const [key, value] of Object.entries(prev)) {
    if ((key.startsWith(`${COMM}f.`) || key.startsWith(`${COMM}mind.`)) && !(key in current)) carried[key] = value;
  }
  const age = Number(prev[`${COMM}age`]);
  const hasFields = Object.keys(prev).some((key) => key.startsWith(`${COMM}f.`));
  if (!hasFields || !Number.isFinite(age) || age >= refreshEvery) {
    return { text: raw, hashes: { ...carried, ...current, [`${COMM}age`]: '1' }, mode: 'full' };
  }
  const changed = {};
  for (const [field, value] of Object.entries(obj)) {
    if (field === 'deliverySummaries' && Array.isArray(value)) {
      let seen = [];
      try { seen = JSON.parse(prev[`${COMM}deliv`] || '[]'); } catch (_) { seen = []; }
      const seenSet = new Set(Array.isArray(seen) ? seen : []);
      const fresh = value.filter((item) => !seenSet.has(hash(item)));
      if (fresh.length) changed.deliverySummaries = fresh;
    } else if (field === 'mind' && isPlainObject(value)) {
      const sub = {};
      for (const [key, subValue] of Object.entries(value)) if (prev[`${COMM}mind.${key}`] !== hash(subValue)) sub[key] = subValue;
      if (Object.keys(sub).length) changed.mind = sub;
    } else if (prev[`${COMM}f.${field}`] !== hash(value)) changed[field] = value;
  }
  const hashes = { ...carried, ...current, [`${COMM}age`]: String(age + 1) };
  if (!Object.keys(changed).length) return { text: '', hashes, mode: 'unchanged' };
  return { text: `${COMM_DELTA_NOTE}\n${JSON.stringify(changed)}`, hashes, mode: 'delta' };
}

/**
 * 群规则提醒（groupReminder 的整段）。这扇窗里送过同一版、离上次整份送不到 refreshEvery 批 → 换成短提醒。
 * 整份送时开头加一行版本号，短提醒按版本号指回去（内部群和外群的工具不同，规则会有几版）。
 * 返回 { text, hashes（§grpRules. 整族）, mode: full / short / empty }。
 */
function groupRulesDelta({ reminder, last = {}, refreshEvery = 30 }) {
  const body = String(reminder || '').trim();
  const prev = pickFamily(last, RULES);
  if (!body) return { text: '', hashes: prev, mode: 'empty' };
  const version = hash(body).slice(0, 6);
  const key = `${RULES}${version}`;
  const age = Number(prev[key]);
  const others = Object.entries(prev).filter(([k]) => k !== key).slice(-(MAX_RULE_VARIANTS - 1));
  const keep = Object.fromEntries(others);
  if (Number.isFinite(age) && age < refreshEvery) {
    const text = `〔桥：这一轮是 Telegram 群聊的一批消息，不是 ${runtimeName('ownerDisplay')} 的私聊。这一批的群规则、群里的能力边界和工具名对照，`
      + `和这扇窗里前面给过的「群规则·版本 ${version}」那份一字不差，这次不重复送，照那份回；`
      + '直接写群回复正文（格式见那份群规则，下面最后一行也写着）；下一次她来私聊时照平常说话。〕';
    return { text, hashes: { ...keep, [key]: String(age + 1) }, mode: 'short' };
  }
  return { text: `〔群规则·版本 ${version}〕\n${body}`, hashes: { ...keep, [key]: '1' }, mode: 'full' };
}

/**
 * 群聊批的图：这扇窗里附过的（按内容散列认）不再附。blocks 是 ACP 图块 { type, data, mimeType }。
 * 返回 { blocks（要附的）, note（桥资料里的一句说明，没跳过就是空）, hashes（§img. 整族）, skipped, total }。
 */
function dedupeImages({ blocks, last = {} }) {
  const list = Array.isArray(blocks) ? blocks : [];
  const prev = pickFamily(last, IMG);
  const fresh = {};
  const kept = [];
  const keptIdx = [];
  const skipped = [];
  list.forEach((block, i) => {
    const key = `${IMG}${hash(String(block?.data || ''))}`;
    if (prev[key]) skipped.push(i + 1);
    else { kept.push(block); keptIdx.push(i + 1); }
    fresh[key] = '1';
  });
  const merged = { ...prev };
  for (const key of Object.keys(fresh)) { delete merged[key]; merged[key] = '1'; }
  const keys = Object.keys(merged);
  const hashes = Object.fromEntries(keys.slice(-MAX_IMAGE_KEYS).map((key) => [key, '1']));
  let note = '';
  if (skipped.length) {
    note = `〔桥：这一批本来要附 ${list.length} 张图（这一批新发的在前，原物区的在后，顺序同下面的文字）。`
      + `第 ${skipped.join('、')} 张你在这扇窗前面已经看过，就在你上面的上下文里，这次没再附；`
      + (kept.length ? `实际附上的是第 ${keptIdx.join('、')} 张，按顺序跟在这条后面。〕` : '这次一张都没再附。〕');
  }
  return { blocks: kept, note, hashes, skipped, total: list.length };
}

module.exports = { commDelta, groupRulesDelta, dedupeImages, mergeDeltaHashes, COMM, RULES, IMG };
