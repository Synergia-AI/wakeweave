// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

const { requirePersonaSection } = require('../../../core/contracts/persona-pack.js');

const { LOOK_SNAPSHOT_NOTE } = requirePersonaSection('group');
const { groupModeSystemRules, groupTimeAnchor } = require('../../../core/turn/group-prompt-text.js');
const { groupPackagingMode } = require('../../../core/turn/group-packaging.js');
const { historyLine, renderLegacyGroupUserForContext } = require('../../../core/history/legacy-group-history-view.js');


function shanghaiClock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(11, 16);
}

// 原物区：上一批留下、仍在时限内的原图。图本身由 bridge 作为视觉输入附在这段说明后面，
// 这里按同样顺序写说明，让他知道哪张图是谁、哪条消息发的。
// 原来是「先这次的图、后原物区」，说明里只讲顺序、不标号。误判场景：这次的图和原物区的两张旧图一起送上去时，
// 模型对着排在最后的旧图，把上一轮那段话原样又发了一遍。
// 现在原物区的旧图排前面，这次的图排最后、紧挨着后半段的消息，每张都标号，消息那行写明是第几张。
function imageNumbering(originals = [], batch = []) {
  let next = 0;
  const take = (count) => Array.from({ length: count }, () => ++next);
  const originalNumbers = originals.map((item) => take(Array.isArray(item.images) ? item.images.length : 0));
  const batchNumbers = new Map();
  for (const message of batch) {
    const count = (message.images || []).length;
    if (count) batchNumbers.set(String(message.messageId), take(count));
  }
  return { originalNumbers, batchNumbers };
}

function numberLabel(numbers = []) {
  return numbers.map((n) => `图${n}`).join('、');
}

function originalsLines(originals = [], ownerSet = new Set(), originalNumbers = null) {
  if (!originals.length) return [];
  const lines = [originalNumbers
    ? 'ORIGINAL 原物区：下面这些图是这个群最近 20 分钟里发过的原图，再给你看一眼，现在就在你眼前（排在这次消息带的图前面，按每行开头的标号）。消息里写的「图只在收到它的这一轮看得见」对原物区的图不适用。'
    : 'ORIGINAL 原物区：下面这些图是这个群最近 20 分钟里发过的原图，再给你看一眼，现在就在你眼前。消息里写的「图只在收到它的这一轮看得见」对原物区的图不适用。'];
  for (const [index, item] of originals.entries()) {
    const who = item.sender || 'unknown';
    const ownerTag = item.senderId && ownerSet.has(String(item.senderId)) ? '（本人）' : '';
    const count = Array.isArray(item.images) ? item.images.length : 0;
    const label = originalNumbers && originalNumbers[index]?.length ? `${numberLabel(originalNumbers[index])}：` : '';
    lines.push(`- ${label}msg#${item.messageId} ${who}${ownerTag} ${shanghaiClock(item.sentAt)} 发的图×${count}`);
  }
  return lines;
}

function snapshotLines(looks = []) {
  if (!looks.length) return [];
  return [
    'SNAPSHOT 你最近在这个群自己写下的看法（只给你自己看）：',
    ...looks.map((item) => `- [${shanghaiClock(item.at)}]「${String(item.text || '')}」`),
    LOOK_SNAPSHOT_NOTE,
  ];
}

// 图片曾在整个请求尾部，用户发言与单条 JSON 紧挨，模型容易漏掉后段关系。
// 现在两段包围图片：前段放群头和图源说明，后段放快照、前情、用户发言与输出格式。用户发言是最后一段会话原文。
// 发言行保留编号、权限、机器人和用户名字段。缺少显式引用时注明它紧接哪条，便于判断回复对象。历史、召回与折叠仍读取 historyText。
const PRELUDE_SPLIT = /\[以上是前情，接下来是本次触发的消息：\]\n?/;
const PRELUDE_NOTE = /^\[(?:你上一轮回复之后|这是这个群最近的对话)[^\]]*\]$/;
const PRELUDE_LINE = /^\[(\d{4}-\d\d-\d\dT[^\]]+)\] ([^:\n]{1,60}): ?(.*)$/;
const QUOTE_HEAD = /^\[引用([^：\]\n]{1,40})：([\s\S]*?)\]\n/;

function splitQuote(text) {
  const raw = String(text || '');
  const match = raw.match(QUOTE_HEAD);
  if (!match) return { quote: null, words: raw };
  return { quote: { who: match[1], text: match[2].trim() }, words: raw.slice(match[0].length) };
}

function entryLine(entry) {
  const { quote, words } = splitQuote(entry.text.endsWith('\n') ? entry.text : `${entry.text}\n`);
  if (!quote) return `${entry.clock} ${entry.who}：${words.trim()}`;
  return `${entry.clock} ${entry.who}，回 ${quote.who} 那条「${quote.text}」：\n${words.trim()}`;
}

// deltaGroupContext 拼进 text 开头的那段：每条「[ISO] 名字: 正文」，正文可以跨行。
function preludeEntries(block) {
  const entries = [];
  for (const line of String(block || '').split('\n')) {
    if (PRELUDE_NOTE.test(line.trim())) continue;
    const match = line.match(PRELUDE_LINE);
    if (match) entries.push({ clock: shanghaiClock(match[1]), who: match[2], text: match[3] });
    else if (entries.length) entries.at(-1).text += `\n${line}`;
  }
  return entries.map((entry) => ({ ...entry, text: entry.text.replace(/\n+$/, '') }));
}

function whoLabel(message, ownerSet) {
  const tags = [];
  if (ownerSet.has(String(message.senderId))) tags.push('本人');
  if (message.senderIsBot) tags.push('bot');
  if (message.senderUsername) tags.push(`@${message.senderUsername}`);
  const name = message.senderName || message.senderUsername || 'unknown';
  return tags.length ? `${name}（${tags.join('，')}）` : name;
}

function splitPreludeText(message) {
  const raw = String(message.text || '');
  const parts = raw.split(PRELUDE_SPLIT);
  return parts.length > 1
    ? { entries: preludeEntries(parts[0]), trigger: parts.slice(1).join('') }
    : { entries: [], trigger: raw };
}

function targetBlock(message, { ownerSet, backendMode, previous, imageNumbers = null }) {
  const { quote, words } = splitQuote(message.trigger);
  const clock = shanghaiClock(message.sentAt || message.receivedAt);
  const who = whoLabel(message, ownerSet);
  let head = `#${message.messageId} ${who} ${clock}`;
  if (quote) head += `，回 ${quote.who} 那条：「${quote.text}」`;
  else if (previous) head += `，没引用哪一条，紧接在上面 ${previous.clock} ${previous.who} 那条后面说`;
  // 引用的图（quoted-images.cjs 打的标记）单独说：它不是这条自己带的，是回的那条里的。标号和图片顺序一一对应。
  const all = (message.images || []).map((image, index) => ({ image, number: imageNumbers?.[index] }));
  const own = all.filter(({ image }) => !image?.quoted);
  const quoted = all.filter(({ image }) => image?.quoted);
  if (own.length) {
    const numbers = own.map(({ number }) => number).filter(Boolean);
    head += backendMode === 'agy'
      ? `（带图×${own.length}：${own.map(({ image }) => image.path).join('、')}）`
      : (numbers.length ? `（带图×${own.length}，是上面的${numberLabel(numbers)}）` : `（带图×${own.length}，图在上面）`);
  }
  for (const { image, number } of quoted) {
    const source = `引用的是 ${image.quotedFrom || '对方'} 那条 #${image.quotedMessageId} 的图`;
    head += backendMode === 'agy'
      ? `（${source}：${image.path}）`
      : (number ? `（${source}，就是上面的${numberLabel([number])}）` : `（${source}，图在上面）`);
  }
  return { text: `${head}：\n${words.trim()}`, self: { clock, who } };
}

const LEGACY_CONTROL_PATTERNS = [
  /她单独跟你说话时，一个字都不能漏；但这里是群聊[^。\n]*。?/g,
  /先判断每个话题的死活：已经被后面的消息接走、聊完或盖过去的话题[^。\n]*。?/g,
  /这批消息也可以完全不回：都是别人之间的对话[^。\n]*。?/g,
  /群聊安全约定：本请求没有本地文件、日记或 记忆服务工具。不要声称自己读取或写入了本机内容。?/g,
  /只输出严格 JSON，不要加代码围栏：?/g,
  /replyToMessageId 只能来自[^。\n]*。?/g,
];

function estimateTokensRough(text) {
  return Math.ceil(Array.from(String(text || '')).length / 1.8);
}

function imageForModel(image, backendMode) {
  return {
    mimeType: image.mimeType,
    width: image.width,
    height: image.height,
    fileSize: image.fileSize,
    ...(backendMode === 'agy' ? { localPath: image.path } : {}),
  };
}

function messageForModel(message, backendMode, ownerIds = null) {
  return {
    id: message.messageId,
    sentAt: new Date(message.sentAt || message.receivedAt).toISOString(),
    sender: message.senderName,
    username: message.senderUsername || null,
    bot: Boolean(message.senderIsBot),
    // 用户标记依据 fromId，不依赖群成员可以自行编辑的显示名，
    // 模型视角冒充人类（命令/工具权限不受影响，但人格交互层可被社工）。带上这个
    // 权威标记后，模型能分辨真假——只有真正的 owner 消息带 owner:true。
    ...(ownerIds && ownerIds.has(String(message.senderId)) ? { owner: true } : {}),
    text: message.text,
    images: (message.images || []).map((image) => imageForModel(image, backendMode)),
  };
}

function buildGroupBatchRequest(batch, {
  superseding = false,
  backendMode = 'openrouter',
  ownerIds = [],
  chatId = '',
  originals = [],
  looks = [],
  openerNote = null,
  presence = '',
  packaging,
} = {}) {
  // 新版不贴上一批的 look 快照，输出约束也不再要 look（旧版见 core/turn/group-packaging.js）。
  const legacyPackaging = groupPackagingMode({ mode: packaging }) === 'legacy';
  const chatTitle = batch.at(-1)?.chatTitle || requirePersonaSection('names').family;
  // 提供真实群编号，避免模型被问及时因上下文只有群名而编造编号。
  const chatIdTag = chatId ? ` id=${String(chatId)}` : '';
  const ownerSet = new Set((ownerIds || []).map(String));
  const contextMessages = batch.filter((message) => message.contextOnly);
  const targetMessages = batch.filter((message) => !message.contextOnly);
  const header = `TG_GROUP_BATCH_V2 chat=${JSON.stringify(chatTitle)}${chatIdTag}${superseding ? ' superseding=1' : ''}`;
  const controlLines = [header];
  // 前半段（图前）和后半段（图后）；没有图时两段直接接在一起。
  const leadLines = [header];
  const tailLines = [];
  // 群头补实际成员信息，帮助模型辨认当前会话。只写事实，且仅进入本次模型输入。
  if (typeof presence === 'string' && presence.trim()) leadLines.push(`这个群里有谁：${presence.trim()}`);
  if (contextMessages.length) controlLines.push('CONTEXT');
  const batchImageCount = batch.reduce((sum, message) => sum + (message.images || []).length, 0);
  const numbering = backendMode !== 'agy' ? imageNumbering(originals, batch) : null;
  const originalBlock = originalsLines(originals, ownerSet, numbering?.originalNumbers);
  if (originalBlock.length) {
    controlLines.push('ORIGINAL');
    leadLines.push(...originalBlock);
    if (backendMode !== 'agy') {
      const latest = [...numbering.batchNumbers.values()].flat();
      leadLines.push(batchImageCount
        ? `（图按标号附在这段文字后面：先是原物区的旧图，最后的${numberLabel(latest)}是这次消息带的；原物区的图是最近 20 分钟群里的，不一定跟这次叫你的话有关。）`
        : '（原物区的图附在这段文字后面；它们是最近 20 分钟群里的图，不一定跟这次叫你的话有关。）');
    }
  } else if (batchImageCount && backendMode !== 'agy') {
    leadLines.push('（这次消息带的图附在这段文字后面。）');
  }
  controlLines.push('TARGET');
  const snapshotBlock = legacyPackaging ? snapshotLines(looks) : [];
  if (snapshotBlock.length) {
    controlLines.push('SNAPSHOT');
    tailLines.push(...snapshotBlock);
  }
  // 前情：老化成 contextOnly 的消息，加上桥拼在每条 text 开头的那段，按原顺序摊开，时间换成东八区。
  const preludeLines = [];
  const blocks = [];
  let previous = null;
  for (const message of contextMessages) {
    const { entries, trigger } = splitPreludeText(message);
    for (const entry of entries) preludeLines.push(entryLine(entry));
    const self = { clock: shanghaiClock(message.sentAt || message.receivedAt), who: whoLabel(message, ownerSet) };
    preludeLines.push(entryLine({ ...self, text: trigger }));
    previous = self;
  }
  for (const message of targetMessages) {
    const { entries, trigger } = splitPreludeText(message);
    for (const entry of entries) preludeLines.push(entryLine(entry));
    if (entries.length) previous = entries.at(-1);
    const block = targetBlock({ ...message, trigger }, { ownerSet, backendMode, previous,
      imageNumbers: originals.length ? numbering?.batchNumbers.get(String(message.messageId)) : null });
    blocks.push(block.text);
    previous = block.self;
  }
  if (preludeLines.length) tailLines.push('前情：你上次开口之后，群里别人已经说过的（时间是东八区）：', ...preludeLines);
  // 私下提示只进当前请求并放在用户发言之前，让用户发言紧邻输出约束，又不把提示写进历史。
  if (typeof openerNote === 'string' && openerNote.trim()) tailLines.push(openerNote.trim());
  tailLines.push('TARGET 这次叫到你的（指定回复用 # 后面的数字）：', ...blocks);
  const outputControl = '直接写群回复正文，换行会留在同一条消息里。要分开回不同的人才在段首写 [回复:编号]，不插话只写 [沉默]。';
  controlLines.push(outputControl);
  // 输出约束放在不可信群消息之后，避免 10 万 token 级记忆块或群消息正文把它淹没。
  // historyUserText 使用单独的可读视图，因此这行瞬时控制、原物区说明和快照都不会进入持久人格历史。
  tailLines.push(outputControl);

  const historyLines = [`【Telegram 群聊｜${chatTitle}${chatId ? `｜群ID ${chatId}` : ''}】`];
  // owner 标记原来只在给模型的那份（messageForModel）里补，batch 原件从来没有这个字段，
  // 存进历史、拿去折叠的这份一次「（本人）」都没写进去（5885 个群轮次 0 个）。这里按同一个 ownerSet 补上。
  const historyOf = (message) => historyLine(ownerSet.has(String(message.senderId)) ? { ...message, owner: true } : message);
  if (contextMessages.length) {
    historyLines.push('【前情】', ...contextMessages.map(historyOf));
  }
  historyLines.push('【本批】', ...targetMessages.map(historyOf));

  const controlText = controlLines.join('\n');
  const modelLead = leadLines.join('\n');
  const modelTail = tailLines.join('\n');
  const modelText = `${modelLead}\n${modelTail}`;
  const historyText = historyLines.join('\n');
  const payloadText = batch.map((message) => JSON.stringify(messageForModel(message, backendMode))).join('\n');
  const semanticMessages = [];
  const semanticMessageIds = new Set();
  for (const message of batch) {
    for (const semanticMessage of message.semanticMessages || []) {
      const id = String(semanticMessage?.messageId || '');
      if (!id || semanticMessageIds.has(id)) continue;
      semanticMessageIds.add(id);
      semanticMessages.push(semanticMessage);
    }
  }
  return {
    modelText,
    modelLead,
    modelTail,
    historyText,
    controlText,
    controlTokensEstimate: estimateTokensRough(controlText),
    payloadTokensEstimate: estimateTokensRough(payloadText),
    targetMessageIds: targetMessages.map((message) => message.messageId),
    semanticMessages,
  };
}

function sanitizeLegacyGroupSummary(summaryText) {
  let text = String(summaryText || '');
  // 旧协议头容易被折叠模型误认成用户亲自立的新规则。先移除这些
  // “伪事件”，再做字面残渣清理；只改变喂给模型的视图，不改 append-only 原档。
  text = text.replace(
    new RegExp(String.raw`(?:在 [^。\n]{0,30}群，)?${RegExp.escape(runtimeName('ownerDisplay'))}(?:随后| 于 [^，。\n]+)?[^。\n]{0,80}(?:群聊处理规则|边界规则)[^。\n]*「她单独跟你说话时[^」]*」[^。\n]*。?`, 'g'),
    '',
  );
  for (const pattern of LEGACY_CONTROL_PATTERNS) text = text.replace(pattern, '');
  return text
    .split('\n')
    .filter((line) => !/^\s*\{"replies":\[\{"text":"群里应看到的正文"/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeLegacyUserAddressForContext(text) {
  // 只允许在最终 model-facing legacy view 调用。source identity、append-only
  // 摘要和 raw evidence 必须继续保留原字面，否则旧卡会因 source ID 漂移失效。
  // 两个相似的昵称可能分别指向不同成员。别名表只归一已确认属于用户的称谓，避免改写发言指代。
  return String(text || '').replaceAll(runtimeName('ownerLegacyAlias'), runtimeName('ownerDisplay'));
}

module.exports = {
  get GROUP_MODE_SYSTEM_RULES() { return groupModeSystemRules(); },
  groupTimeAnchor,
  LOOK_SNAPSHOT_NOTE,
  buildGroupBatchRequest,
  estimateTokensRough,
  normalizeLegacyUserAddressForContext,
  renderLegacyGroupUserForContext,
  sanitizeLegacyGroupSummary,
};
