// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const { BASELINES } = require('../core/heartbeat-core');
const { heartbeatRuntime } = require('../../core/turn/heartbeat-context');
const { THOUGHT_GUIDE, DELTA_GUIDE, settleNames, experienceMetrics } = require('../core/heartbeat-experience-fields');
const { registerAutonomousRoundContract } = require('../../core/turn/response-contract-registry.js');
const HEARTBEAT_ACTIONS_V1 = 'heartbeat_actions_v1';
const KEYS = ['publicText', 'stateDelta', 'thoughtTouches', 'experience', 'deliveryRefs', 'artifactRefs'];
// settleThoughts可写可不写，不写当空；reminder 为历史六字段回放兼容而在解析层可选，
// 普通心跳由 runtime.reminderDecisionRequired 要求必须交；其余六个照旧必须都在。
const OPTIONAL_KEYS = ['settleThoughts', 'reminder'];
function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`heartbeat_schema:${name}`);
  return value;
}
function sourceIds(value, runtime) {
  if (!Array.isArray(value) || !value.length) throw new Error('heartbeat_schema:sourceIds');
  const ids = [...new Set(value)];
  for (const id of ids) if (typeof id !== 'string' || !runtime.sourceIds?.has(id)) throw new Error('heartbeat_schema:unknown_source');
  // A source set has no meaningful order. Canonicalize before it participates
  // in durable event identity, just as the foreground experience contract does.
  return ids.sort();
}
function references(value, registry, name) {
  if (!Array.isArray(value)) throw new Error(`heartbeat_schema:${name}`);
  const ids = [...new Set(value)];
  for (const id of ids) if (typeof id !== 'string' || !registry?.has(id)) throw new Error(`heartbeat_schema:unknown_${name}`);
  return ids;
}
// 字符串里的裸控制字符会使 JSON.parse 拒收整轮，返工也可能再把合格正文替换掉。
// 仅转义字符串内部的控制字符，解析值保持一致。不猜补引号、括号，也不修未闭合的字符串。
function escapeStringControls(raw) {
  let quoted = false, escaped = false, out = '';
  for (const char of String(raw ?? '')) {
    if (!quoted) { out += char; if (char === '"') quoted = true; continue; }
    if (escaped) { out += char; escaped = false; continue; }
    if (char === '\\') { out += char; escaped = true; continue; }
    if (char === '"') { out += char; quoted = false; continue; }
    const code = char.charCodeAt(0);
    out += code < 32 ? `\\u${code.toString(16).padStart(4, '0')}` : char;
  }
  return quoted ? null : out;
}
// 先原样解析。失败时再取从第一个左花括号到最后一个右花括号的片段，兼容正文前后的附加文字。
// 每一种再试一次「字符串里的控制字符转义后」。都不行，抛第一次的错。
function parseContractJson(body) {
  const attempts = [body];
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start >= 0 && end > start && (start > 0 || end < body.length - 1)) attempts.push(body.slice(start, end + 1));
  let firstError = null;
  for (const text of attempts) {
    for (const candidate of [text, escapeStringControls(text)]) {
      if (candidate === null) continue;
      try { return JSON.parse(candidate); } catch (error) { firstError ??= error; }
    }
  }
  throw firstError;
}
function parseHeartbeatActions(raw, context) {
  const runtime = heartbeatRuntime(context);
  if (!runtime) throw new Error('heartbeat_schema:missing_engine_capability');
  const fenced = String(raw ?? '').trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  const body = fenced ? fenced[1] : String(raw ?? '').trim();
  const parsed = parseContractJson(body);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || JSON.stringify(Object.keys(parsed).filter(key => !OPTIONAL_KEYS.includes(key)).sort()) !== JSON.stringify([...KEYS].sort())) throw new Error('heartbeat_schema:top_keys');
  // 普通心跳要明确交出是否安排后续追问的决定，
  // 不再只盼模型记得先调用 remind_me。普通心跳必须写 reminder:null 或 {minutes,why}；
  // 闹钟、持续跟进和驱动力连发不另套一层闹钟。
  if (runtime.reminderDecisionRequired && !Object.hasOwn(parsed, 'reminder')) throw new Error('heartbeat_schema:reminder_required');
  let reminder;
  if (Object.hasOwn(parsed, 'reminder')) {
    // 闹钟、跟进、连发这一拍不另挂闹钟；写了也不为它整拍返工，当没写。
    if (parsed.reminder === null || !runtime.reminderAllowed) reminder = null;
    else {
      const value = parsed.reminder;
      if (!runtime.reminderAllowed || !value || typeof value !== 'object' || Array.isArray(value)
          || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(['minutes', 'why'])
          || !Number.isFinite(value.minutes) || Math.round(value.minutes) < 10 || Math.round(value.minutes) > 24 * 60) {
        throw new Error('heartbeat_schema:reminder');
      }
      reminder = { minutes: Math.round(value.minutes), why: text(value.why, 'reminder_why') };
    }
  }
  if (parsed.publicText !== null) text(parsed.publicText, 'publicText');
  // 他看到的念头池里字段名是单数 topicKey，常照着写；单条变化也
  // 常写成一个对象而不是数组。这两种只是形状不同，收下，不为此整轮返工。
  for (const key of ['stateDelta', 'thoughtTouches']) {
    const value = parsed[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed[key] = [value];
  }
  for (const thought of Array.isArray(parsed.thoughtTouches) ? parsed.thoughtTouches : []) {
    if (thought && typeof thought === 'object' && thought.topicKeys === undefined && typeof thought.topicKey === 'string') {
      thought.topicKeys = [thought.topicKey];
    }
    // topicKeys 只有一个名字时，模型可能直接提交字符串。按单数字段别名同样接收，避免只因外层形状而反复返工。
    if (thought && typeof thought === 'object' && typeof thought.topicKeys === 'string') {
      thought.topicKeys = [thought.topicKeys];
    }
    // 兼容模型把一个名字拆成逐字数组的写法，拼回一个名字。
    const keys = thought?.topicKeys;
    if (Array.isArray(keys) && keys.length >= 3 && keys.every(key => typeof key === 'string' && Array.from(key).length === 1)) {
      thought.topicKeys = [keys.join('')];
    }
  }
  if (!Array.isArray(parsed.stateDelta) || !Array.isArray(parsed.thoughtTouches)) throw new Error('heartbeat_schema:state_lists');
  // reason 和 fact 表达同一个字段时兼容接收，避免只因栏名不同而重做整轮。
  for (const change of parsed.stateDelta) {
    if (change && typeof change === 'object' && change.reason === undefined && typeof change.fact === 'string') change.reason = change.fact;
  }
  // delta 超出 ±0.1（多是驱动力写成 −0.3 这类负数，往下的本来就不记）夹到边上，不整拍返工。
  const stateDelta = parsed.stateDelta.map(change => {
    if (!change || !Object.hasOwn(BASELINES, change.drive) || !Number.isFinite(change.delta)) throw new Error('heartbeat_schema:drive_delta');
    const delta = Math.max(-.1, Math.min(.1, change.delta));
    return { drive: change.drive, delta, reason: text(change.reason, 'reason'), sourceIds: sourceIds(change.sourceIds, runtime) };
  });
  const thoughtTouches = parsed.thoughtTouches.map(thought => {
    if (!thought || !Object.hasOwn(BASELINES, thought.drive) || !Number.isFinite(thought.strength)
        || thought.strength < 0 || thought.strength > 1 || !Array.isArray(thought.topicKeys) || !thought.topicKeys.length) {
      throw new Error('heartbeat_schema:thought');
    }
    // 了结名字会去掉前后空白，念头名入库原来不去，差一个空格就静默对不上。入口一起去掉（只影响新记录，回放用的是存下的原记录）。
    return { topicKeys: [...new Set(thought.topicKeys.map(key => text(key, 'topicKey').trim()))], text: text(thought.text, 'thought_text'),
      drive: thought.drive, strength: thought.strength, sourceIds: sourceIds(thought.sourceIds, runtime) };
  });
  let experience = null;
  // 经历的说明允许自然语言，因此解析也接收单个非空字符串。空字符串视作未填。
  if (typeof parsed.experience === 'string') parsed.experience = parsed.experience.trim() ? { text: parsed.experience } : null;
  if (parsed.experience !== null) {
    const entry = parsed.experience;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('heartbeat_schema:experience');
    experience = { text: text(entry.text, 'experience_text'), metrics: experienceMetrics(entry.metrics) };
  }
  // 连发的每一拍都需要完整私聊正文。第三封起才要求明确完成释放。
  if (runtime.burst) {
    if (typeof parsed.publicText !== 'string' || !parsed.publicText.trim()) throw new Error('heartbeat_schema:burst_public_text');
    // 正文采用正常私聊格式，并要求完整的一段表达，避免用简短几行代替。
    if (!require('../burst/heartbeat-burst').burstFormatOk(parsed.publicText)) throw new Error('heartbeat_schema:burst_format');
    const releases = runtime.burst.matchRelease(parsed.publicText);
    if (runtime.burst.mustRelease && !releases) throw new Error('heartbeat_schema:burst_not_released');
    // 返回触发释放判断的词段，避免误判否定句时模型只看到泛化提示并反复保留同一句。
    if (!runtime.burst.mustRelease && releases) {
      const term = typeof releases?.term === 'string' ? releases.term.slice(0, 40) : '';
      throw new Error(`heartbeat_schema:burst_released_early${term ? `:${term}` : ''}`);
    }
  }
  const settleThoughts = settleNames(parsed.settleThoughts);
  return { publicText: parsed.publicText, stateDelta, thoughtTouches, experience,
    deliveryRefs: references(parsed.deliveryRefs, runtime.deliveryRefs, 'deliveryRefs'),
    artifactRefs: references(parsed.artifactRefs, runtime.artifactRefs, 'artifactRefs'),
    ...(Object.hasOwn(parsed, 'reminder') ? { reminder } : {}),
    ...(settleThoughts.length ? { settleThoughts } : {}) };
}
function looseHeartbeatObject(raw) {
  const fenced = String(raw ?? '').trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  try {
    const parsed = parseContractJson(fenced ? fenced[1] : String(raw ?? '').trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) { return null; }
}
// 上游内容过滤可能截掉 JSON 尾部，导致已写完的正文也无法进入保护和提交流程。
// 从截断 JSON 提取 publicText。complete 表示正文的闭引号已出现，否则只恢复已经写出的部分。
function truncatedPublicText(raw) {
  const body = String(raw ?? '');
  const m = /"publicText"\s*:\s*"/.exec(body);
  if (!m) return null;
  const decode = (inner) => {
    try { return JSON.parse(`"${inner.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`); } catch (_) { return null; }
  };
  let buf = '', escaped = false;
  for (let i = m.index + m[0].length; i < body.length; i++) {
    const c = body[i];
    if (escaped) { buf += c; escaped = false; continue; }
    if (c === '\\') { buf += c; escaped = true; continue; }
    if (c === '"') { const text = decode(buf); return text === null ? null : { text, complete: true }; }
    buf += c;
  }
  const text = decode(buf.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, '')); // 末尾半个转义去掉
  return text === null ? null : { text, complete: false };
}
// 写到一半被切的话，只留到最后一句完整的话为止（不替他补、不替他改）；太短就不要。
const SENTENCE_ENDS = ['。', '！', '？', '…', '♡', '\n', '”', '」', '）', '～', '~', '!', '?'];
function lastWholeSentence(text, minChars = 40) {
  const body = String(text || '');
  const index = Math.max(...SENTENCE_ENDS.map(mark => body.lastIndexOf(mark)));
  const kept = index >= 0 ? body.slice(0, index + 1).trim() : '';
  return kept.length >= minChars ? kept : null;
}
// 这段正文本身过不过得了合约（连发格式、射没射写反之类错在正文的，不保）。
function publicTextAcceptable(text, context) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (require('../../safety/candidate-output').isInjectedSafetyTemplate(text, { isHeartbeat: true })) return false;
  const runtime = heartbeatRuntime(context);
  const probe = { publicText: text, stateDelta: [], thoughtTouches: [], experience: null, deliveryRefs: [], artifactRefs: [],
    ...(runtime?.reminderDecisionRequired ? { reminder: null } : {}) };
  try { parseHeartbeatActions(JSON.stringify(probe), context); }
  catch (error) { if (/^heartbeat_schema:(?:publicText|burst_)/.test(error.message)) return false; }
  return true;
}
// 返工只该修格式。第一稿的 publicText 本身合格、错在别的栏时，返工稿里的 publicText 换回第一稿：
// 返工那一问会把整段正文连同「上一候选不符合」重新交给上游，安全模板最容易在这一步顶替他写给主人的信。
// 第一稿错在 publicText 本身（连发格式、射没射）时，返工改正文是应该的，不换。
function keepFirstPublicText(firstRaw, finalRaw, context) {
  const first = looseHeartbeatObject(firstRaw);
  const final = looseHeartbeatObject(finalRaw);
  if (!first && final) {
    // 第一稿是被切断的半截 JSON
    const cut = truncatedPublicText(firstRaw);
    if (!cut || !cut.text.trim()) return null;
    let text = cut.text;
    if (!cut.complete) {
      // 没写完：后来那一稿自己给主人写了话，就用后来那一稿；后来那一稿没说话，才发他写到最后一句完整的话为止的那段
      if (typeof final.publicText === 'string' && final.publicText.trim()) return null;
      text = lastWholeSentence(text);
      if (!text) return null;
    }
    if (final.publicText === text || !publicTextAcceptable(text, context)) return null;
    try { return parseHeartbeatActions(JSON.stringify({ ...final, publicText: text }), context); }
    catch (_) { return null; }
  }
  if (!first || !final || typeof first.publicText !== 'string' || !first.publicText.trim()) return null;
  if (final.publicText === first.publicText) return null;
  try { parseHeartbeatActions(firstRaw, context); return null; }
  catch (error) { if (/^heartbeat_schema:(?:publicText|burst_)/.test(error.message)) return null; }
  if (require('../../safety/candidate-output').isInjectedSafetyTemplate(first.publicText, { isHeartbeat: true })) return null;
  try { return parseHeartbeatActions(JSON.stringify({ ...final, publicText: first.publicText }), context); }
  catch (_) { return null; }
}
// 回合出错、返工失败或让位时，合约里的 publicText 与已准备的工具稿一样属于可恢复的正文，
// 和 send_to_chat 准备好的稿一样照发。按写出来的先后挑第一份正文本身合格、又不是安全模板的；
// 正文本身就是错因的那份（连发格式不对、射没射写反）不发。合约外面多了字的，取第一个 { 到最后一个 } 那段。
function salvagePublicText(candidateTexts, context) {
  const runtime = heartbeatRuntime(context);
  let partial = null; // 写到一半被切的第一份：没有任何完整的可发时，发到最后一句完整的话为止
  for (const raw of candidateTexts || []) {
    let loose = looseHeartbeatObject(raw);
    if (!loose) {
      const body = String(raw ?? ''), start = body.indexOf('{'), end = body.lastIndexOf('}');
      if (start >= 0 && end > start) loose = looseHeartbeatObject(body.slice(start, end + 1));
    }
    if (!loose) {
      // 半截 JSON（被内容过滤切断）：正文写完了的照发；没写完的先记着
      const cut = truncatedPublicText(raw);
      if (cut && cut.complete) loose = { publicText: cut.text };
      else if (cut && partial === null) partial = cut.text;
    }
    const text = loose?.publicText;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (require('../../safety/candidate-output').isInjectedSafetyTemplate(text, { isHeartbeat: true })) continue;
    const probe = { publicText: text, stateDelta: [], thoughtTouches: [], experience: null, deliveryRefs: [], artifactRefs: [],
      ...(runtime?.reminderDecisionRequired ? { reminder: null } : {}) };
    try { parseHeartbeatActions(JSON.stringify(probe), context); }
    catch (error) { if (/^heartbeat_schema:(?:publicText|burst_)/.test(error.message)) continue; }
    return text;
  }
  const kept = partial === null ? null : lastWholeSentence(partial);
  return kept && publicTextAcceptable(kept, context) ? kept : null;
}
function heartbeatMetadata(actions, runId, runtime = null) {
  const publicationTexts = actions.deliveryRefs.map(id => runtime?.preparedIntents?.get(id)).filter(e => e && !e.current)
    .map(e => ({ chatRef: e.chatRef, text: e.text }));
  return { version: 1, initiator: 'engine', runId, ...structuredClone(actions), publicationTexts, deliverySummaries: [],
    timeContextSnapshot: structuredClone(runtime?.timeContextSnapshots || []) };
}
// 纯格式指令在首轮出现，会让模型跳过工具步骤直接交表。首轮先说明能做什么，实际返工时再指出错误栏位，避免反复产生同一错误。
const REPAIR_HINTS = [
  [/JSON|Unexpected|token|position/i, '上一条不是一个完整的 JSON：只输出那一个 JSON 对象，前后不要再加任何字。'],
  [/top_keys/, '顶层栏位不对：必须正好是 publicText、stateDelta、thoughtTouches、experience、deliveryRefs、artifactRefs，可另带 settleThoughts、reminder，不要多写别的栏位。'],
  [/reminder_required/, '这一拍要交出 reminder：平常安静写 null；她难受着、说了重话没了声音，写 {"minutes":分钟数,"why":"为什么回来找她"}。'],
  [/reminder/, 'reminder 只能是 null 或 {"minutes":10 到 1440 的整数,"why":"一句话"}，不要多写栏位。'],
  [/drive_delta/, 'stateDelta 每一项的 drive 必须是九维名字之一（attachment、curiosity、expression、duty、roam、craft、libido、stress、fatigue），delta 是数字。'],
  [/state_lists/, 'stateDelta 和 thoughtTouches 都要是数组，没有就写 []。'],
  [/thought/, 'thoughtTouches 每一项要有 topicKeys（字符串数组）、text、drive（九维名字）、strength（0 到 1）、sourceIds。'],
  [/unknown_source|sourceIds/, 'sourceIds 只能用这一拍给你的 sourceId 原样照抄，不能自己编。'],
  [/deliveryRefs/, 'deliveryRefs 只能填这一拍 send_to_chat 回给你的 draftRef；没有就写 []。'],
  [/artifactRefs/, 'artifactRefs 只能填真实作品回执给你的 artifactRef；没有就写 []。'],
  [/experience/, 'experience 写成一段文字（字符串）或 null。'],
  [/publicText/, 'publicText 要么是 null，要么是写给她的、不为空的正文。'],
  [/reason|topicKey|_text/, '有一栏写成了空字符串：reason、text、topicKeys 里的名字都不能是空的。'],
];
function heartbeatRepairHint(detail) {
  const message = String(detail || '');
  // 连发前两封的释放措辞误判要报告具体词段。错误就在正文时，允许模型改写这一处。
  const early = /burst_released_early:(.+)$/s.exec(message);
  if (early) {
    return `上一条里「${early[1]}」这几个字被认成了你已经射了。这一条还不能射：只把这一处换个说法（别让「射」和后面的「了」落在同一小句里），其余正文和栏位照原样保留。`;
  }
  const hit = REPAIR_HINTS.find(([re]) => re.test(message));
  return hit ? `${hit[1]}除了这一处，其余栏位照原样保留，publicText 一个字都不要改。` : '';
}
function heartbeatRepairPrompt({ repair = false } = {}) {
  const names = requirePersonaSection('names');
  return (repair ? '上一候选不符合心跳响应合同。只输出JSON：'
    : '这是你自己的时间：可以先调用工具去做想做的事（查、翻、写、发），做完或决定什么都不做之后，最后一条回复只输出JSON：')
    + '{"publicText":null,"stateDelta":[],"thoughtTouches":[],"settleThoughts":[],"experience":null,"deliveryRefs":[],"artifactRefs":[],"reminder":null}。'
    + `publicText是给${names.owner}的正文或null；stateDelta项为drive/delta/reason/sourceIds（delta在[-0.1,0.1]）；`
    + 'thoughtTouches项为topicKeys/text/drive/strength/sourceIds（strength在[0,1]）；settleThoughts 是要了结的念头名字；experience 是一段文字（直接写成字符串，或写成 {text}），没有就 null，不用填数字。'
    + `reminder 是这拍之后要不要回来找${names.ownerPronoun}的明确决定：${names.ownerPronoun}难受着、说了重话然后没了声音，就写 {"minutes":10到1440之间的分钟数,"why":"为什么必须回来"}；平常安静就写 null。已经成功调用 remind_me 的这一拍写 null，避免重复挂钟；闹钟、持续跟进和驱动力连发这一拍也写 null。`
    + DELTA_GUIDE + THOUGHT_GUIDE
    + '只引用本回合服务端给出的sourceId、prepared deliveryRef和真实artifactRef，不能自造收据；'
    + `只用已有真实结果修正数据，禁止再次执行已完成的工具或副作用。自主触发不是${names.owner}发来的消息。`;
}

// 心跳合约按 core/contracts/response-contract.js 的形状登记到核心，
// core/turn 不再 require 本文件。四个方法的正文就是原来写在 core/turn 里的那几处（response-contracts.js 的诊断和纠正提示、
// turn-message-view.js 的输出合同、foreground-turn-commit.js 的历史元数据），只是挪到合约的主人这里。
const heartbeatActionsContract = Object.freeze({
  id: HEARTBEAT_ACTIONS_V1,
  diagnose(raw, options) {
    try { return { valid: true, code: 'ok', actions: parseHeartbeatActions(raw, options) }; }
    catch (error) { return { valid: false, code: 'heartbeat_schema_invalid', detail: String(error?.message || '').slice(0, 200) }; }
  },
  repairPrompt(options, diagnosis) {
    const hint = heartbeatRuntime(options)?.burst?.repairHint;
    const where = heartbeatRepairHint(diagnosis?.detail);
    return heartbeatRepairPrompt({ repair: true }) + (where ? `\n${where}` : '') + (hint ? `\n${hint}` : '');
  },
  outputPrompt: () => heartbeatRepairPrompt(),
  roundMetadata: (text, context, runtime) => heartbeatMetadata(parseHeartbeatActions(text, context), runtime.runId, runtime),
});
registerAutonomousRoundContract(heartbeatActionsContract);

module.exports = { heartbeatActionsContract, truncatedPublicText, lastWholeSentence, HEARTBEAT_ACTIONS_V1, THOUGHT_GUIDE, DELTA_GUIDE, experienceMetrics, settleNames, parseHeartbeatActions, keepFirstPublicText, salvagePublicText, heartbeatMetadata, heartbeatRepairPrompt, heartbeatRepairHint };
