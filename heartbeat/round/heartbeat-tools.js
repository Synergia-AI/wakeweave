// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { heartbeatBoundary } = require('../../core/turn/heartbeat-context');
const { captureArtifact } = require('./heartbeat-artifacts');

function definition(name, description, properties, required, execute) {
  return { definition: { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } }, execute };
}
function within(file, roots) {
  return roots.some(root => file === root || file.startsWith(`${root}${path.sep}`));
}

// 参数结构单独摆出来，heartbeatToolSchemas() 和下面的构造用同一份（行为不变）。
const WRITE_DESCRIPTION = '自主写作：在允许目录内新建作品或追加既有作品；不会覆盖旧正文。成功返回真实artifactRef。';
const writeProperties = () => ({
  path: { type: 'string' }, content: { type: 'string' }, mode: { type: 'string', enum: ['create', 'append'] },
});
const DIARY_DESCRIPTION = '自主日记新建，不覆盖同名旧日记；重名时换新标题，需补写可用write_file追加。';
const diaryProperties = () => ({ date: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' } });

function buildHeartbeatWriteTool({ roots, runtime, store, clock = Date.now }) {
  if (!Array.isArray(roots) || !roots.length || !runtime || !store) throw new Error('Missing autonomous writing assets');
  const canonicalRoots = roots.map(root => fs.realpathSync(root));
  return definition('write_file', WRITE_DESCRIPTION, writeProperties(), ['path', 'content', 'mode'], async ({ path: raw, content, mode }, context) => {
    heartbeatBoundary(context);
    if (!path.isAbsolute(String(raw)) || typeof content !== 'string' || !['create', 'append'].includes(mode)) throw new Error('Invalid autonomous write');
    const file = path.resolve(raw);
    const parent = fs.realpathSync(path.dirname(file));
    if (!within(parent, canonicalRoots)) throw new Error('自主作品路径不在获批目录');
    const target = path.join(parent, path.basename(file));
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    const flags = fs.constants.O_WRONLY | noFollow | (mode === 'create'
      ? fs.constants.O_CREAT | fs.constants.O_EXCL : fs.constants.O_APPEND);
    const effectId = `artifact:${runtime.runId}:${crypto.createHash('sha256').update(JSON.stringify({ target, content, mode })).digest('hex')}`;
    const prior = store.get(`${effectId}:result`);
    if (prior) {
      runtime.artifactRefs.add(effectId);
      runtime.artifactManifests.set(effectId, prior.payload.manifest);
      runtime.sourceIds.add(effectId);
      runtime.recordArtifactCompletion?.(effectId);
      return { ok: true, artifactRef: effectId, path: target, replayed: true };
    }
    if (store.get(`${effectId}:attempt`)) throw new Error('作品写入结果不明，不能自动再次追加');
    // The attempt is durable before mutation. A crash after append but before
    // its receipt cannot trigger another append of the same content.
    store.append('artifact_attempt', { effectId, runId: runtime.runId, path: target, mode },
      { id: `${effectId}:attempt`, at: clock() });
    // 0600 会清空目录默认 ACL 的组权限掩码，导致同步进程读不到日记。0660 允许同组读取，其他用户仍不可见。
    const fd = fs.openSync(target, flags, 0o660);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('作品路径不是普通文件');
      const data = Buffer.from(content);
      let offset = 0;
      while (offset < data.length) {
        const count = fs.writeSync(fd, data, offset, data.length - offset);
        if (count <= 0) throw new Error('作品写入未完成');
        offset += count;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const dir = fs.openSync(parent, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    const manifest = captureArtifact({ store, artifactRef: effectId, file: target, mode, runId: runtime.runId });
    store.append('artifact_result', { effectId, status: 'acked', manifest }, { id: `${effectId}:result`, at: clock() });
    runtime.artifactRefs.add(effectId); runtime.artifactManifests.set(effectId, manifest);
    runtime.sourceIds.add(effectId);
    runtime.recordArtifactCompletion?.(effectId);
    return { ok: true, artifactRef: effectId, path: target, mode, bytes: manifest.bytes, sha256: manifest.sha256 };
  });
}

// 同一份私密附件随不同目标的信投递会扩大可见范围。因此同一作品每拍只自动挂一次，日记默认只允许私聊和指定的日记群。
// 正文照常投递，需要补附件时由角色用 confirmRef 再提交。
const DIARY_ATTACH_CHATS = new Set(['owner_dm', 'group4']);

// 群聊回合顺手往用户私聊捎话时，同一段话可能随相邻群批连续发出，甚至与正在进行的私聊重叠。只对这条跨聊私信做下列检查：
//   · 十分钟内人类私聊里已经有一条几乎一样的话（相似度 ≥ 0.45），这条先扣下；
//   · 他五分钟内刚在私聊里回过人类，人类正在私聊跟他说话，这条也先扣下，话留到私聊那边说。
// 扣下不丢：正文留在工具账里，他拿 confirmRef 原样再调一次就照发。心跳自己写的信、私聊里的回复、群回复都不管，
// 阈值按离线样本中的重复信和新意图区分，兼容只有少量字词变化的重复内容。
const OWNER_DM_REPEAT_WINDOW_MS = 10 * 60 * 1000;
const OWNER_DM_REPEAT_SIMILARITY = 0.45;
const OWNER_DM_LIVE_WINDOW_MS = 5 * 60 * 1000;

// 去掉标点、空格、表情和换行再比较，避免细微排版差异掩盖重复。
function dmTextSimilarity(a, b) {
  const grams = value => {
    const s = (String(value || '').match(/[\p{L}\p{N}]/gu) || []).join('').toLowerCase();
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    if (s.length === 1) out.add(s);
    return out;
  };
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const g of A) if (B.has(g)) shared++;
  return 2 * shared / (A.size + B.size);
}

const communicationProperties = source => ({ target: { type: 'string', description: '目标chatRef或登记群名；私聊用owner_dm' },
  text: { type: 'string' }, artifactRefs: { type: 'array', items: { type: 'string' }, description: source === 'heartbeat'
    ? '真实作品回执的artifactRef；不接受文件路径。只在真想把这份作品发到这里时才填：同一份作品一次心跳只挂一个地方，日记默认只挂私聊或指定的日记群（group4）'
    : '真实作品回执的artifactRef；不接受文件路径' },
  intentRef: { type: 'string', description: '冲突返回的候选引用，或附件、私聊被扣下时返回的confirmRef；明确选择这份正文和附件，不能自己编造' },
  intentId: { type: 'string', description: '确需同目标另一份消息时显式指定独立ID' }, reason: { type: 'string' } });
const SEND_DESCRIPTION = '准备一条跨聊天消息，当前入口回复送达后再由桥发送；prepared不代表已发送。';
const DELIVERY_DESCRIPTION = '心跳通信兼容入口，与send_to_chat共用同一份出站计划，不立即发送。';

function buildCommunicationTools({ publication, policy, turnId, source, currentChatRef, runtime, attachmentPolicy = null }) {
  const properties = communicationProperties(source);
  const candidateRef = intent => `draft:${crypto.createHash('sha256').update(JSON.stringify(intent)).digest('hex')}`;
  const confirmRefOf = (ref, chatRef, draft) => `attach-ok:${crypto.createHash('sha256').update(JSON.stringify({ turnId, ref, chatRef, ...draft })).digest('hex').slice(0, 24)}`;
  const chatLabel = chatRef => chatRef === 'owner_dm' ? '私聊'
    : policy.roster.targetCatalog.find(t => t.chatRef === chatRef)?.displayName ?? chatRef;
  const dmConfirmRefOf = (chatRef, text) => `dm-ok:${crypto.createHash('sha256').update(JSON.stringify({ turnId, chatRef, text })).digest('hex').slice(0, 24)}`;
  // 群里的回合往人类私聊捎话前看一眼私聊最近十分钟：同一句刚说过，或人类正在私聊跟他说话，就先扣下。
  const ownerDmGate = (chatRef, current, text) => {
    // 只检查群回合的跨聊投递。私聊回合用 intentId 发给用户的信属于当前对话。
    if (source !== 'foreground' || currentChatRef === 'owner_dm' || chatRef !== 'owner_dm' || current
        || typeof publication.state !== 'function') return null;
    const now = typeof publication.clock === 'function' ? publication.clock() : Date.now();
    const recent = publication.state(state => [...state.effects.values()]
      .filter(e => e.chatRef === 'owner_dm' && e.turnId !== turnId && Number.isFinite(e.committedAt)
        && now - e.committedAt <= OWNER_DM_REPEAT_WINDOW_MS
        && e.status !== 'failed' && !String(e.status || '').startsWith('held_'))
      .map(e => ({ text: e.text, current: e.current, source: e.source, at: e.committedAt })));
    let repeat = null;
    for (const e of recent) {
      const score = dmTextSimilarity(text, e.text);
      if (score >= OWNER_DM_REPEAT_SIMILARITY && (!repeat || score > repeat.score)) repeat = { ...e, score };
    }
    if (repeat) return { reason: 'repeat', at: repeat.at, text: repeat.text, now };
    const live = recent.filter(e => e.source === 'foreground' && e.current && now - e.at <= OWNER_DM_LIVE_WINDOW_MS)
      .sort((a, b) => b.at - a.at)[0];
    return live ? { reason: 'live', at: live.at, now } : null;
  };
  const isDiary = ref => {
    if (!attachmentPolicy?.diaryDir) return false;
    const manifest = runtime.artifactManifests?.get(ref) ?? attachmentPolicy.manifestOf?.(ref) ?? null;
    const file = typeof manifest?.path === 'string' ? path.resolve(manifest.path) : null;
    if (!file) return false;
    // Diary writes record the realpath'd location; compare against both spellings of the root.
    let real = path.resolve(attachmentPolicy.diaryDir);
    try { real = fs.realpathSync(real); } catch {}
    return within(file, [path.resolve(attachmentPolicy.diaryDir), real]);
  };
  // Returns the refs that may ride along to chatRef now, plus the ones held back with why.
  const sortAttachments = (artifactRefs, chatRef, confirmed, draft) => {
    if (source !== 'heartbeat' || !artifactRefs.length) return { allowed: artifactRefs, held: [] };
    if (!runtime.attachmentTargets) runtime.attachmentTargets = new Map();
    const allowed = [], held = [];
    for (const ref of artifactRefs) {
      const confirmRef = confirmRefOf(ref, chatRef, draft);
      if (confirmed.has(confirmRef)) { allowed.push(ref); continue; }
      const already = runtime.attachmentTargets.get(ref);
      if (already !== undefined && already !== chatRef) {
        held.push({ artifactRef: ref, confirmRef, why: `这份作品这次心跳已经挂在「${chatLabel(already)}」了` });
      } else if (!DIARY_ATTACH_CHATS.has(chatRef) && isDiary(ref)) {
        held.push({ artifactRef: ref, confirmRef, why: '这是日记，默认只挂私聊或指定的日记群（group4）' });
      } else allowed.push(ref);
    }
    return { allowed, held };
  };
  const prepare = async ({ target = 'owner_dm', text, intentId = null, reason = null, artifactRefs = [], intentRef = null }, context) => {
    const explicit = policy.roster.targetCatalog.find(t => t.chatRef === target);
    const named = (explicit || target === 'owner_dm') ? []
      : policy.roster.targetCatalog.filter(t => t.displayName === target || t.aliases?.includes(target));
    if (named.length > 1) return { gateStatus: 'blocked', error: 'heartbeat_target_ambiguous',
      resolvedChatRef: null, sent: false, candidates: named.map(t => ({ chatRef: t.chatRef, displayName: t.displayName })) };
    const chatRef = explicit?.chatRef ?? named[0]?.chatRef ?? target;
    const current = chatRef === currentChatRef && intentId === null;
    const draft = { text, intentId, artifactRefs };
    let dmConfirmed = false;
    if (typeof intentRef === 'string' && intentRef.startsWith('dm-ok:')) {
      if (!(runtime.heldDmRefs || new Set()).has(intentRef) || intentRef !== dmConfirmRefOf(chatRef, text)) {
        return { gateStatus: 'blocked', error: 'owner_dm_confirm_ref_invalid', field: 'intentRef',
          hint: 'confirmRef 要原样用这条私聊被扣下时返回的那个，target 和 text 也要和那次一样', resolvedChatRef: chatRef, sent: false };
      }
      dmConfirmed = true;
      intentRef = null;
    }
    const dmGate = dmConfirmed ? null : ownerDmGate(chatRef, current, text);
    if (dmGate) {
      const confirmRef = dmConfirmRefOf(chatRef, text);
      if (!runtime.heldDmRefs) runtime.heldDmRefs = new Set();
      runtime.heldDmRefs.add(confirmRef);
      const minutes = Math.floor((dmGate.now - dmGate.at) / 60000);
      const ago = minutes < 1 ? '刚刚' : `${minutes}分钟前`;
      const again = '确实要原样再发，就用同样的 target、text 再调一次，intentRef 填 confirmRef。';
      if (dmGate.reason === 'repeat') {
        const said = String(dmGate.text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        return { gateStatus: 'held', error: 'owner_dm_repeat', resolvedChatRef: chatRef, sent: false, confirmRef,
          similarTo: { minutesAgo: Math.max(0, minutes), text: said },
          hint: `私聊里${ago}已经有一条几乎一样的话（「${said}」），这条先扣下没发。同一句不用再说一遍；真有新的话就换成新的话。${again}` };
      }
      return { gateStatus: 'held', error: 'owner_dm_conversation_live', resolvedChatRef: chatRef, sent: false, confirmRef,
        hint: requirePersonaSection('heartbeat').activeOwnerDmHint(requirePersonaSection('names'), ago, again) };
    }
    const confirmed = new Set();
    if (typeof intentRef === 'string' && intentRef.startsWith('attach-ok:')) {
      if (!(runtime.heldAttachmentRefs || new Set()).has(intentRef)
          || !artifactRefs.some(ref => confirmRefOf(ref, chatRef, draft) === intentRef)) {
        return { gateStatus: 'blocked', error: 'attachment_confirm_ref_invalid', field: 'intentRef',
          hint: 'confirmRef 要原样用附件被扣下时返回的那个，target 和 artifactRefs 也要和那次一样', resolvedChatRef: chatRef, sent: false };
      }
      confirmed.add(intentRef);
      intentRef = null;
    }
    const { allowed, held } = sortAttachments(artifactRefs, chatRef, confirmed, draft);
    const args = { turnId, source, chatRef, text, current, intentId, reason, artifactRefs: allowed };
    try {
      const intent = publication.prepare(args);
      // A confirmed attachment re-sends the same draft with the file added back; it replaces the text-only one.
      if (confirmed.size) runtime.preparedIntents.delete(intent.effectId);
      const prior = runtime.preparedIntents.get(intent.effectId);
      if (intentRef !== null) {
        // b：选稿时他常顺手写个 reason，原来整份比对连 reason 也比，文字一字不差也被拒。
        const sameDraft = (a, b) => JSON.stringify({ ...a, reason: null }) === JSON.stringify({ ...b, reason: null });
        const conflict = runtime.publicationConflicts.find(c => c.effectId === intent.effectId
          && c.candidates.some(candidate => candidateRef(candidate) === intentRef && sameDraft(candidate, intent)));
        if (!conflict) throw new Error('publication_candidate_reference_invalid');
        runtime.publicationConflicts = runtime.publicationConflicts.filter(c => c.effectId !== intent.effectId);
      } else if (prior && JSON.stringify(prior) !== JSON.stringify(intent)) {
        const candidates = [prior, intent];
        runtime.publicationConflicts.push({ effectId: intent.effectId, candidates });
        return { gateStatus: 'blocked', error: 'publication_conflict', draftRef: intent.effectId,
          candidates: candidates.map(candidate => ({ intentRef: candidateRef(candidate), text: candidate.text,
            artifactRefs: candidate.artifactRefs || [] })) };
      }
      runtime.preparedIntents.set(intent.effectId, intent);
      runtime.deliveryRefs.add(intent.effectId);
      if (source === 'heartbeat') for (const ref of allowed) {
        if (!runtime.attachmentTargets.has(ref)) runtime.attachmentTargets.set(ref, chatRef);
      }
      if (!held.length) return { gateStatus: 'prepared', draftRef: intent.effectId, resolvedChatRef: chatRef, sent: false };
      if (!runtime.heldAttachmentRefs) runtime.heldAttachmentRefs = new Set();
      for (const h of held) runtime.heldAttachmentRefs.add(h.confirmRef);
      return { gateStatus: 'prepared', draftRef: intent.effectId, resolvedChatRef: chatRef, sent: false,
        attachmentsHeld: held,
        hint: '正文照常准备好了，只有附件没跟上。确实也要把它发到这里，就用同样的 target、text、artifactRefs 再调一次，intentRef 填对应的 confirmRef；不需要就什么都不用做。' };
    } catch (error) {
      return { gateStatus: 'blocked', error: String(error.message), resolvedChatRef: chatRef, sent: false };
    }
  };
  const execute = requireTarget => async (rawArgs, context) => {
    if (source === 'heartbeat') heartbeatBoundary(context);
    // 上游可能把空附件写成空对象，或把缺失引用写成空串。按未填处理，避免把整封信退回。真实参数错误需要指出具体栏位。
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : rawArgs;
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const ar = args.artifactRefs;
      if (ar === null || (ar && typeof ar === 'object' && !Array.isArray(ar) && Object.keys(ar).length === 0)) delete args.artifactRefs;
      for (const key of ['intentId', 'reason', 'intentRef']) if (args[key] === '') delete args[key];
    }
    const invalid = (field, hint) => ({ gateStatus: 'blocked', error: 'communication_arguments_invalid', field, hint,
      resolvedChatRef: null, sent: false });
    if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid(null, '参数要是一个对象：{target, text}');
    const unknown = Object.keys(args).find(key => !Object.hasOwn(properties, key));
    if (unknown) return invalid(unknown, `没有「${unknown}」这一格，只能用 ${Object.keys(properties).join('、')}`);
    if (typeof args.text !== 'string') return invalid('text', 'text 要填要发出去的正文（字符串）');
    if ((requireTarget && typeof args.target !== 'string') || (args.target !== undefined && typeof args.target !== 'string')) {
      return invalid('target', 'target 填目标群的 chatRef 或群名；私聊填 owner_dm');
    }
    const badString = ['intentId', 'reason', 'intentRef'].find(key => !(args[key] === undefined || args[key] === null || typeof args[key] === 'string'));
    if (badString) return invalid(badString, `${badString} 要么不填，要么填字符串`);
    if (args.artifactRefs !== undefined && (!Array.isArray(args.artifactRefs) || args.artifactRefs.some(ref => typeof ref !== 'string'))) {
      return invalid('artifactRefs', '没有附件就不填这一格；有附件填字符串列表，例如 ["artifact:..."]');
    }
    // 工具正文应是给用户看的文字。误把完整心跳记录当正文时拒绝发送并说明字段要求，避免投递内部 JSON。
    const body = args.text.trim().replace(/^```(?:json)?\s*/i, '');
    if (body.startsWith('{') && /"(?:stateDelta|thoughtTouches|publicText|deliveryRefs)"\s*:/.test(body)) {
      // 如果 JSON 的 publicText 有可用正文，提取后继续准备投递，避免格式返工把可用文字一起丢掉。
      let salvaged = null;
      try { salvaged = JSON.parse(body.replace(/```\s*$/, '')); } catch (_) { salvaged = null; }
      const spoken = typeof salvaged?.publicText === 'string' ? salvaged.publicText.trim() : '';
      if (spoken && !/"(?:stateDelta|thoughtTouches|publicText|deliveryRefs)"\s*:/.test(spoken)) {
        return prepare({ ...args, text: spoken }, context).then(result => ({ ...result,
          hint: '你把心跳记录 JSON 当正文发了，桥只取了里面 publicText 那段话；下次 text 直接填话本身' }));
      }
      return { gateStatus: 'blocked', error: 'communication_text_is_contract_json', field: 'text',
        hint: 'text 填要对人说的话本身，不要把心跳记录 JSON 当正文发出去', resolvedChatRef: null, sent: false };
    }
    return prepare(args, context);
  };
  const send = definition('send_to_chat', SEND_DESCRIPTION, properties, ['target', 'text'], execute(true));
  return source === 'heartbeat' ? [send, definition('request_heartbeat_delivery', DELIVERY_DESCRIPTION, properties, ['text'], execute(false))] : [send];
}

function buildHeartbeatDiaryTool({ diaryDir, runtime, store, clock = Date.now }) {
  const writer = buildHeartbeatWriteTool({ roots: [diaryDir], runtime, store, clock });
  return definition('write_diary', DIARY_DESCRIPTION, diaryProperties(), ['date', 'title', 'content'], async ({ date, title, content }, context) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof title !== 'string' || !title.trim()) throw new Error('Invalid diary title/date');
    const name = title.replace(/[\\/\u0000-\u001f]/g, '_');
    return writer.execute({ path: path.join(diaryDir, `${date}_${name}.md`), content, mode: 'create' }, context);
  });
}

// 心跳走 CLI：只导出心跳这几个工具的静态参数结构（不含逐拍的值、不带实现），
// 给 agy 那边登记一份固定的工具清单用。和上面每拍现建的工具是同一份定义。
function heartbeatToolSchemas() {
  const fn = (name, description, properties, required) => ({ name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } });
  return [
    fn('write_file', WRITE_DESCRIPTION, writeProperties(), ['path', 'content', 'mode']),
    fn('write_diary', DIARY_DESCRIPTION, diaryProperties(), ['date', 'title', 'content']),
    fn('send_to_chat', SEND_DESCRIPTION, communicationProperties('heartbeat'), ['target', 'text']),
    fn('request_heartbeat_delivery', DELIVERY_DESCRIPTION, communicationProperties('heartbeat'), ['text']),
  ];
}

module.exports = { buildHeartbeatWriteTool, buildHeartbeatDiaryTool, buildCommunicationTools, dmTextSimilarity, heartbeatToolSchemas,
  OWNER_DM_REPEAT_SIMILARITY, OWNER_DM_REPEAT_WINDOW_MS, OWNER_DM_LIVE_WINDOW_MS };
