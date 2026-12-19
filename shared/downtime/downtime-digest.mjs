// SPDX-License-Identifier: AGPL-3.0-only
// 停机补读（catch-up digest）生成器
//
// 直接标为 done 的消息也可能从未进入会话，补读要按时间窗口核对全量归档。
// 完整性合同：
//   1. eligible source set = 时间窗口 ∩ 内部群/访客群 ∩ message 类更新 ∩ 有正文或媒体；
//   2. 每个 digest item 携带唯一来源键 update_id:chat_id:message_id；
//   3. 校验来源集合完全相等且无重复，不只是 count 相等；
//   4. manifest 记 eligibleSourceCount / digestItemCount / sourceIdsSha256 / digestSha256 与各类排除数；
//   5. 归档里任何无法解析的行一律 fail-closed，不许静默跳过。
// 另加两条默认拒绝：窗口起止必须带明确时区偏移；
// 窗口内出现台账里没有的群，整份拒绝生成，不许默认归类。
//
// 这只是「生成 + 校验」层，不碰任何桥的运行时、队列或 session。
// JSONL 归档适配器：readRawUpdateArchive（读取桥写出的全量原始更新）。
// readSessionDurableInbox（~/.claude/channels/telegram/durable-inbox，按 session 分目录，必须跨目录扫）。

import identity from '../../core/contracts/runtime-identity.cjs';
import fs from 'node:fs';
import { readFileLines } from '../../core/durable/file-lines.js';

const { runtimeName } = identity;
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './downtime-digest-verification.mjs';

export { sha256, verifyDigest, crossCheck } from './downtime-digest-verification.mjs';

export const SCHEMA = `${runtimeName('projectNamespace')}.downtime-digest/1`;
export const CATEGORIES = Object.freeze({ home: runtimeName('primaryGroupLabel'), lounge: runtimeName('guestGroupLabel'), external: '外群' });
export const PACKAGED_CATEGORIES = Object.freeze(['home', 'lounge']);
export const DISPOSITION = Object.freeze({
  included: 'downtime_digest_included',
  external: 'downtime_external_discarded',
});
export const CHARS_PER_TOKEN = 1.33; // 实测均值（上游估算高估 3 倍），只做预算参考
export const DEFAULT_SCOPE_FILE = fileURLToPath(new URL('./downtime-catchup-scope.json', import.meta.url));

const CST_OFFSET_SECONDS = 8 * 3600;
const EXCLUSION_REASONS = ['nonMessage', 'undated', 'outsideWindow', 'private', 'external', 'unclassified', 'empty', 'duplicate'];

export class DigestError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DigestError';
    Object.assign(this, details);
  }
}
export class MalformedLineError extends DigestError {
  constructor(message, details) { super(message, details); this.name = 'MalformedLineError'; }
}
export class DigestScopeError extends DigestError {
  constructor(message, details) { super(message, details); this.name = 'DigestScopeError'; }
}

// ---------- 时间 ----------

export function parseWindow({ start, end }) {
  const parse = (label, value) => {
    if (typeof value !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
      throw new DigestError(`${label} 必须带明确时区偏移（如 2026-09-04T21:47+08:00），收到：${value}`);
    }
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) throw new DigestError(`${label} 无法解析：${value}`);
    return Math.floor(ms / 1000);
  };
  const startSec = parse('start', start);
  const endSec = parse('end', end);
  if (endSec <= startSec) throw new DigestError(`end 必须晚于 start（start=${start} end=${end}）`);
  const seconds = endSec - startSec;
  return {
    start, end, startSec, endSec,
    startCst: formatCst(startSec, { withYear: true }),
    endCst: formatCst(endSec, { withYear: true }),
    durationHours: Math.round((seconds / 3600) * 10) / 10,
    durationLabel: `${Math.floor(seconds / 3600)} 小时 ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')} 分`,
  };
}

const pad2 = n => String(n).padStart(2, '0');
const cstParts = sec => {
  const d = new Date((sec + CST_OFFSET_SECONDS) * 1000);
  return { y: d.getUTCFullYear(), M: pad2(d.getUTCMonth() + 1), D: pad2(d.getUTCDate()), h: pad2(d.getUTCHours()), m: pad2(d.getUTCMinutes()), s: pad2(d.getUTCSeconds()) };
};
// 东八区没有夏令时，纯算术换算，不依赖机器时区
export function formatCst(sec, { withYear = false } = {}) {
  const p = cstParts(sec);
  const md = `${p.M}-${p.D} ${p.h}:${p.m}`;
  return withYear ? `${p.y}-${md}` : md;
}
export function compactCst(sec) {
  const p = cstParts(sec);
  return `${p.y}${p.M}${p.D}T${p.h}${p.m}`;
}
export function isoCst(ms = Date.now()) {
  const p = cstParts(Math.floor(ms / 1000));
  return `${p.y}-${p.M}-${p.D}T${p.h}:${p.m}:${p.s}+08:00`;
}

// ---------- 群分类台账 ----------

export function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || !scope.chats || typeof scope.chats !== 'object') {
    throw new DigestError('scope 缺少 chats');
  }
  for (const [id, entry] of Object.entries(scope.chats)) {
    if (!/^-?\d+$/.test(id)) throw new DigestError(`scope chat id 非法：${id}`);
    if (!entry || typeof entry.title !== 'string' || !entry.title) throw new DigestError(`scope chat ${id} 缺少 title`);
    if (!(entry.category in CATEGORIES)) throw new DigestError(`scope chat ${id} 的 category 非法：${entry.category}`);
  }
  for (const [oldId, newId] of Object.entries(scope.aliases ?? {})) {
    if (!(newId in scope.chats)) throw new DigestError(`scope alias ${oldId} 指向未登记的 chat ${newId}`);
  }
  if (scope.owner !== undefined) {
    if (!scope.owner || typeof scope.owner.id !== 'number' || typeof scope.owner.marker !== 'string' || !scope.owner.marker) {
      throw new DigestError('scope.owner 需要数字 id 与非空 marker');
    }
  }
  return scope;
}

export function isOwner(message, scope) {
  return Boolean(scope.owner) && Boolean(message.from) && message.from.id === scope.owner.id;
}

export function loadScope(file = DEFAULT_SCOPE_FILE) {
  const raw = fs.readFileSync(file, 'utf8');
  const scope = validateScope(JSON.parse(raw));
  return { ...scope, file, sha256: sha256(raw) };
}

export function resolveChatId(chatId, scope) {
  let id = String(chatId);
  const aliases = scope.aliases ?? {};
  const seen = new Set();
  while (aliases[id] && !seen.has(id)) { seen.add(id); id = aliases[id]; }
  return id;
}

// ---------- 单条 update 的分类与渲染 ----------

const MEDIA_MARKERS = [
  ['photo', '照片'], ['sticker', '贴纸'], ['voice', '语音'], ['video_note', '视频消息'], ['video', '视频'],
  ['animation', '动图'], ['document', '文件'], ['audio', '音频'], ['poll', '投票'], ['location', '位置'], ['contact', '联系人'],
];

// 有正文给正文；纯媒体给〔类型〕标记（贴纸带 emoji、文件带文件名、投票带问题）；
// 服务消息（进群/置顶/迁群…）返回 null，由调用方归入 empty。
export function renderContent(message) {
  if (typeof message.text === 'string' && message.text.length > 0) return message.text;
  const caption = typeof message.caption === 'string' && message.caption.length > 0 ? message.caption : null;
  for (const [key, label] of MEDIA_MARKERS) {
    if (!(key in message)) continue;
    let marker = `〔${label}`;
    if (key === 'sticker' && message.sticker?.emoji) marker += ` ${message.sticker.emoji}`;
    if (key === 'document' && message.document?.file_name) marker += ` ${message.document.file_name}`;
    if (key === 'poll' && message.poll?.question) marker += ` ${message.poll.question}`;
    marker += '〕';
    return caption === null ? marker : `${marker}${caption}`;
  }
  return caption;
}

export function senderName(message) {
  const from = message.from;
  if (from) {
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
    if (name) return name;
    if (from.username) return `@${from.username}`;
  }
  if (message.sender_chat?.title) return message.sender_chat.title;
  return 'unknown';
}

export function isHuman(message) {
  return Boolean(message.from) && !message.from.is_bot;
}

const DATED_CONTAINERS = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'business_message',
  'edited_business_message', 'message_reaction', 'my_chat_member', 'chat_member', 'chat_join_request'];

// 给非 message 更新也找一个时间戳，好让它们按窗口计数；找不到就 undated
export function updateTimestamp(update, archivedAt = null) {
  for (const key of DATED_CONTAINERS) {
    const box = update?.[key];
    if (box && typeof box.date === 'number') return box.date;
  }
  if (typeof update?.callback_query?.message?.date === 'number') return update.callback_query.message.date;
  if (archivedAt) {
    const ms = Date.parse(archivedAt);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

export function classifyUpdate(update, scope) {
  const message = update?.message;
  if (!message || typeof message !== 'object') return { kind: 'excluded', reason: 'nonMessage' };
  const chat = message.chat ?? {};
  if (chat.type === 'private') return { kind: 'excluded', reason: 'private' };
  const chatId = resolveChatId(chat.id, scope);
  const entry = scope.chats[chatId];
  if (!entry) return { kind: 'excluded', reason: 'unclassified', chatId, title: chat.title ?? '(无标题)' };
  if (entry.category === 'external') return { kind: 'excluded', reason: 'external', chatId };
  const content = renderContent(message);
  if (content === null) return { kind: 'excluded', reason: 'empty', chatId };
  return { kind: 'item', chatId, category: entry.category, chatTitle: entry.title, message, content };
}

// ---------- 生成 ----------

const unwrap = entry => (entry && typeof entry === 'object' && entry.update && typeof entry.update === 'object') ? entry.update : entry;

// 与既有编号合同完全相同；生成失败后的桥可定位稍后人工补生成的原窗口主包。
export function digestIdFor(bridge, window) {
  const win = parseWindow(window);
  return `${bridge}-${compactCst(win.startSec)}-${compactCst(win.endSec)}`;
}

export function buildDigest({ updates, window, scope, persona, bridge, source = {}, supplementOf = null }) {
  if (!persona || !bridge) throw new DigestError('buildDigest 需要 persona 与 bridge');
  validateScope(scope);
  const win = parseWindow(window);
  const excluded = Object.fromEntries(EXCLUSION_REASONS.map(r => [r, 0]));
  const unclassified = new Map();
  const seenMessage = new Set();
  const items = [];
  let scanned = 0;

  for (const entry of updates) {
    scanned++;
    const update = unwrap(entry);
    if (!update || typeof update !== 'object' || typeof update.update_id !== 'number') {
      throw new MalformedLineError(`第 ${scanned} 条输入不是合法 update（缺 update_id）`, { index: scanned });
    }
    const message = update.message;
    if (message && typeof message === 'object' && typeof message.date !== 'number') {
      throw new MalformedLineError(`update ${update.update_id} 的 message.date 缺失或非数字`, { updateId: update.update_id });
    }
    const ts = updateTimestamp(update, entry?.archivedAt ?? null);
    if (ts === null) { excluded.undated++; continue; }
    if (ts < win.startSec || ts >= win.endSec) { excluded.outsideWindow++; continue; }

    const c = classifyUpdate(update, scope);
    if (c.kind === 'excluded') {
      excluded[c.reason]++;
      if (c.reason === 'unclassified') unclassified.set(c.chatId, c.title);
      continue;
    }
    const messageKey = `${c.chatId}:${message.message_id}`;
    if (seenMessage.has(messageKey)) { excluded.duplicate++; continue; }
    seenMessage.add(messageKey);
    const owner = isOwner(message, scope);
    items.push({
      sourceKey: `${update.update_id}:${c.chatId}:${message.message_id}`,
      updateId: update.update_id,
      chatId: c.chatId,
      messageId: message.message_id,
      date: message.date,
      cst: formatCst(message.date, { withYear: true }),
      sender: senderName(message),
      senderId: message.from?.id ?? null,
      isHuman: isHuman(message),
      isOwner: owner,
      category: c.category,
      chatTitle: c.chatTitle,
      content: c.content,
      disposition: DISPOSITION.included,
    });
  }

  if (unclassified.size > 0) {
    throw new DigestScopeError(
      `窗口内有 ${unclassified.size} 个未分类群，拒绝生成（fail-closed）：`
      + [...unclassified].map(([id, title]) => `${id}（${title}）`).join('、')
      + `。请先把它们登记进 ${path.basename(scope.file ?? DEFAULT_SCOPE_FILE)}`,
      { unclassified: [...unclassified] },
    );
  }

  items.sort((a, b) => a.date - b.date || a.messageId - b.messageId || a.updateId - b.updateId);

  // 章节顺序：台账里的内部群顺序在前，访客群在后；窗口内零条的群不出现
  const chatOrder = Object.keys(scope.chats).filter(id => PACKAGED_CATEGORIES.includes(scope.chats[id].category));
  chatOrder.sort((a, b) => PACKAGED_CATEGORIES.indexOf(scope.chats[a].category) - PACKAGED_CATEGORIES.indexOf(scope.chats[b].category));
  const byChat = new Map(chatOrder.map(id => [id, []]));
  for (const item of items) byChat.get(item.chatId).push(item);

  const baseDigestId = digestIdFor(bridge, window);
  if (supplementOf !== null && supplementOf !== baseDigestId) throw new DigestError('补包必须属于同一桥、同一窗口的主包');
  const digestId = supplementOf
    ? `${baseDigestId}-extra-${sha256(items.map(item => item.sourceKey).sort().join('\n')).slice(0, 16)}`
    : baseDigestId;
  const homeCount = items.filter(i => i.category === 'home').length;
  const loungeCount = items.length - homeCount;
  const ownerCount = items.filter(i => i.isOwner).length;
  const marker = scope.owner?.marker ?? '';
  const ownerLabel = scope.owner?.label ?? runtimeName('ownerDisplay');

  const lines = [
    `【桥自动打包的停机补读 · 不是 ${runtimeName('ownerDisplay')} 手打】`,
    `digest-id: ${digestId}`,
    ...(supplementOf ? [`本份是 ${supplementOf} 的追加材料，只含此前尚未入包的消息；原主包未覆盖。`] : []),
    `这是 ${persona} 停机期间 ${win.startCst} → ${win.endCst} 东八区（停机 ${win.durationLabel}）${CATEGORIES.home}与${CATEGORIES.lounge}的原文流水，`
      + `共 ${items.length} 条（${CATEGORIES.home} ${homeCount} 条 + ${CATEGORIES.lounge} ${loungeCount} 条）`
      + (scope.owner ? `，其中 ${ownerLabel} 本人 ${ownerCount} 条（行首标 ${marker}）。` : '。'),
    '每条保留原发送者与时间，正文原样未改；本段说明与各群标题由桥生成。',
    `外群 ${excluded.external} 条按 ${runtimeName('ownerDisplay')} 指示弃掉不读，未包含；私聊不在此包内，由桥逐条恢复。`,
    `不用在群里回。读完在私聊跟 ${runtimeName('ownerDisplay')} 说说感想就行。`,
  ];
  const chats = [];
  for (const [chatId, list] of byChat) {
    if (list.length === 0) continue;
    const entry = scope.chats[chatId];
    const humanCount = list.filter(i => i.isHuman).length;
    const chatOwnerCount = list.filter(i => i.isOwner).length;
    chats.push({ chatId, title: entry.title, category: entry.category, count: list.length, humanCount, ownerCount: chatOwnerCount,
      first: formatCst(list[0].date, { withYear: true }), last: formatCst(list[list.length - 1].date, { withYear: true }) });
    lines.push('', `【${entry.title}】${list.length} 条（人类 ${humanCount} 条${scope.owner ? `，${ownerLabel} ${chatOwnerCount} 条` : ''}）  ${formatCst(list[0].date)} → ${formatCst(list[list.length - 1].date)} 东八区`, '─'.repeat(62));
    for (const item of list) lines.push(`${formatCst(item.date)}  ${item.isOwner ? marker : ''}${item.sender}：${item.content}`);
  }
  const text = lines.join('\n') + '\n';
  const sourceKeys = items.map(i => i.sourceKey).sort();
  const codePoints = [...text].length;

  const manifest = {
    schema: SCHEMA,
    digestId,
    digestIdRule: supplementOf ? '<主包ID>-extra-<新增来源集合sha256前16位>' : '<bridge>-<start 东八区 yyyymmddThhmm>-<end 东八区 yyyymmddThhmm>，同一桥同一窗口恒定',
    ...(supplementOf ? { supplementOf } : {}),
    persona,
    bridge,
    generatedAt: isoCst(),
    window: { start: win.start, end: win.end, startCst: win.startCst, endCst: win.endCst, durationHours: win.durationHours, durationLabel: win.durationLabel },
    source: { ...source },
    scope: { file: scope.file ? path.basename(scope.file) : null, version: scope.version ?? null, sha256: scope.sha256 ?? null },
    scannedUpdates: scanned,
    eligibleSourceCount: items.length,
    digestItemCount: items.length,
    ownerMessages: ownerCount,
    owner: scope.owner ? { id: scope.owner.id, label: ownerLabel, marker } : null,
    sourceIdsSha256: sha256(sourceKeys.join('\n')),
    sourceIdsHashInput: 'sha256(排序后的 sourceKey 以 \\n 连接)，sourceKey = update_id:chat_id:message_id',
    digestSha256: sha256(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    codePoints,
    estimatedTokens: Math.ceil(codePoints / CHARS_PER_TOKEN),
    tokenEstimator: `ceil(codePoints / ${CHARS_PER_TOKEN})，实测均值，仅供上下文预算参考`,
    chats,
    excluded,
    disposition: { ...DISPOSITION },
    envelope: 'bridge-generated-catchup',
    status: 'unread',
    readHistory: [],
  };
  return { digestId, text, items, manifest };
}

// ---------- 归档适配器 ----------

// 一座桥的全量归档，每行 {"archivedAt","updateId","update":{...}}。
// 任何一行解析不了、缺 update/update_id、或末行没有换行结束，整个读取失败。
export function readRawUpdateArchive(filePath, { kind = `${runtimeName('peerAKey')}-raw-jsonl`, stream = false } = {}) {
  const source = { kind, paths: [filePath], linesRead: 0 };
  function* entries() {
    for (const { raw, terminated } of readFileLines(filePath)) {
      const lineNo = ++source.linesRead;
      const line = raw.toString('utf8');
      if (!terminated) {
        throw new MalformedLineError(`${filePath} 末行未以换行结束（${line.length} 字符），拒绝读取（fail-closed；桥可能正在写，稍后重试）`, { file: filePath, line: lineNo });
      }
      let obj;
      try { obj = JSON.parse(line); } catch (error) {
        throw new MalformedLineError(`${filePath} 第 ${lineNo} 行 JSON 解析失败：${error.message}`, { file: filePath, line: lineNo });
      }
      if (!obj || typeof obj !== 'object' || !obj.update || typeof obj.update !== 'object' || typeof obj.update.update_id !== 'number') {
        throw new MalformedLineError(`${filePath} 第 ${lineNo} 行缺少 update / update_id`, { file: filePath, line: lineNo });
      }
      yield { update: obj.update, archivedAt: typeof obj.archivedAt === 'string' ? obj.archivedAt : null, line: lineNo };
    }
  }
  // 补读生成器消费一次迭代器后才封存来源统计。独立调用仍返回完整数组。
  if (stream) return { updates: entries(), get linesRead() { return source.linesRead; }, source };
  return { updates: Array.from(entries()), linesRead: source.linesRead, source };
}

// 分目录的 durable-inbox：<root>/<sha256(session)>/{pending,done}/<sha256(key)>.json，
// 记录形如 {key, payload:<update>, createdAt(ms), status, ...}。存储按 session 分目录且从不删除，
// 换 session（/new、/refine）会换目录，所以必须跨全部 session 目录扫描。
export function readSessionDurableInbox(root) {
  if (!fs.existsSync(root)) throw new DigestError(`durable-inbox 根目录不存在：${root}`);
  const sessions = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
  const records = [];
  let filesRead = 0;
  for (const session of sessions) {
    for (const sub of ['pending', 'done']) {
      const dir = path.join(root, session, sub);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
        const file = path.join(dir, name);
        filesRead++;
        let record;
        try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
          throw new MalformedLineError(`${file} 解析失败：${error.message}`, { file });
        }
        if (!record || typeof record !== 'object' || !record.payload || typeof record.payload !== 'object'
          || typeof record.payload.update_id !== 'number' || typeof record.createdAt !== 'number') {
          throw new MalformedLineError(`${file} 缺少 payload.update_id / createdAt`, { file });
        }
        records.push({ update: record.payload, archivedAt: new Date(record.createdAt).toISOString(), createdAt: record.createdAt,
          status: record.status ?? null, session, sub, file });
      }
    }
  }
  records.sort((a, b) => a.createdAt - b.createdAt || a.update.update_id - b.update.update_id);
  // complete() 是先写 done 再删 pending，搬运瞬间同一 update 两边都在；按 update_id 去重保留先出现的
  const seen = new Set();
  const updates = [];
  let duplicateRecords = 0;
  for (const record of records) {
    if (seen.has(record.update.update_id)) { duplicateRecords++; continue; }
    seen.add(record.update.update_id);
    updates.push(record);
  }
  return { updates, filesRead, sessions, duplicateRecords,
    source: { kind: `${runtimeName('peerBKey')}-durable-inbox`, paths: [root], sessions, filesRead, duplicateRecords } };
}

// ---------- 落盘 ----------

function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function digestFilePaths(outDir, digestId) {
  const base = path.join(outDir, digestId);
  return { text: `${base}.txt`, items: `${base}.items.jsonl`, manifest: `${base}.manifest.json` };
}

// 幂等：同 digestId 且 hash 完全一致 → 不写（保住 manifest 里已有的已读状态）；
// 内容不同 → 拒绝覆盖，除非显式 force。
export function writeDigestFiles(result, outDir, { force = false } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const files = digestFilePaths(outDir, result.digestId);
  if (fs.existsSync(files.manifest)) {
    const existing = JSON.parse(fs.readFileSync(files.manifest, 'utf8'));
    if (existing.digestSha256 === result.manifest.digestSha256 && existing.sourceIdsSha256 === result.manifest.sourceIdsSha256) {
      return { written: false, reason: 'identical', files, existing };
    }
    if (!force) {
      throw new DigestError(`${files.manifest} 已存在且内容不同（既有 ${String(existing.digestSha256).slice(0, 12)} / 新 ${result.manifest.digestSha256.slice(0, 12)}），拒绝覆盖；确认后加 --force`, { files });
    }
  }
  const manifest = { ...result.manifest, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, path.basename(v)])) };
  atomicWrite(files.text, result.text);
  atomicWrite(files.items, result.items.length ? result.items.map(i => JSON.stringify(i)).join('\n') + '\n' : '');
  atomicWrite(files.manifest, JSON.stringify(manifest, null, 2) + '\n');
  return { written: true, files };
}

export function loadDigestFiles(manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const dir = path.dirname(manifestPath);
  const files = digestFilePaths(dir, manifest.digestId);
  const text = fs.readFileSync(files.text, 'utf8');
  const itemsRaw = fs.readFileSync(files.items, 'utf8');
  // 旧生成器把零条 items 写成单独一个换行，兼容此已存在的空包表示。
  const itemParts = itemsRaw === '\n' ? [''] : itemsRaw.split('\n');
  if (itemParts.pop().length > 0) throw new MalformedLineError(`${files.items} 末行未以换行结束`, { file: files.items });
  const items = itemParts.map((line, idx) => {
    try { return JSON.parse(line); } catch (error) {
      throw new MalformedLineError(`${files.items} 第 ${idx + 1} 行解析失败：${error.message}`, { file: files.items, line: idx + 1 });
    }
  });
  return { text, items, manifest, files };
}
