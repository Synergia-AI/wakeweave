// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-window-input.js —— 开窗材料：从哪类轮里记、落盘成 .agy-window-input.json、重启后读回（从 agy-main-executor.js 拆出，行为不变）
 *
 * 状态：手上的那份材料（windowInput）、它从哪来（windowInputSource）、上次写盘内容的散列（windowInputDiskSha）都归执行器持有
 *   （心跳、群聊的资格判断和换窗都要读它，测试也直接读）。这里的函数：
 *   windowInputToKeep(input, …) → 这一轮该记下的那份（不该记返回 null）；
 *   windowInputRecord / windowInputFromRecord：材料 ↔ 能落盘的纯数据（算指纹那部分）；
 * seedRecord / restoreSeed：材料 ↔ 交接那部分；
 *   persistWindowInput(file, input, …) → { ok, digest }（digest 非空 = 这次真的写了盘）；
 *   decodeWindowInputFile(raw, …)：盘上的文字 → 材料，同时定下「够不够开窗」；fingerprintOnly(input)：换窗时问的就是它；
 *   loadWindowInputFromDisk(ex)：构造时调。它要拿读回的工具定义在执行器的清单上试算一次窗口指纹、对不上就原样退回去，
 *     所以直接收执行器实例（读写 toolCatalog、stableToolRules、windowInput*，调 _systemPromptAppend、_windowFingerprint）。
 *   rememberWindowInput(ex, input) / persistWindowInputFor(ex, input)：执行器那一侧的接线（记下、落盘、更新那三个字段）。
 *
 * 原 agy-main-executor.js 文件头里补丁的说明（第二条，原样搬过来）：
 *   开窗材料落盘（.agy-window-input.json）：重启后心跳、群聊用读回的那份算指纹、判换窗、判资格；真要开窗还是等私聊。
 *
 * 补：上面那条的「真要开窗还是等私聊」让引擎每次重启后，窗一满、一脏就只能等下一句私聊，这期间群聊、心跳全退回 API。
 *   现在落盘时把交接要用的几样（记忆卡、快照外摘要、还欠着、编译好的记忆快照里交接用得到的纯数据）一起存下（v2），
 *   读回来的那份就和在线那份一样能开窗，做出来的交接逐字节相同（test/agy-window-input-reseed.test.cjs）。
 *   存不下（有函数、BigInt、非有限数、稀疏数组……）就只落指纹那部分（v1）；读到 v1、交接那部分形状不对、
 *   或者开关 agyMain.windowInputReseedFromDisk=false，读回的仍带 DISK_WINDOW_INPUT 记号，行为和以前完全一样。
 *   工具的实现不落盘也不需要：换窗只用工具的名字和静态定义（追加里删句子、tools/list 清单、窗口指纹）；
 *   交接那几段送进去时没有开着的工具轮，agy 调工具会被桥拒（agy-tool-turn.js handleToolCall）；
 *   换窗之后每一轮能执行的工具都来自那一轮自己的 input.activeTools（turnAllowedTools），不来自开窗材料。
 */

const fs = require('node:fs');
const path = require('node:path');
const { sha256 } = require('../executor/agy-main-config.js');
const { byteLength } = require('../handoff/agy-prompt-split.js');
const { noteDiskCatalog } = require('../tools/agy-tool-catalog.js');

// 开窗材料落盘（与状态文件同目录）：重启后心跳、群聊不用等私聊就能算指纹
const WINDOW_INPUT_FILE_NAME = '.agy-window-input.json';
// v1：只有算指纹那部分；v2：再加交接那部分（seed）和整份 input 的 sha256 校验
const WINDOW_INPUT_VERSION_FINGERPRINT = 1;
const WINDOW_INPUT_VERSION = 2;
// 读回来的那份开窗材料带这个记号：只够算指纹、判换窗、判资格，不够真的开窗做交接。
// 起只有「v1 文件 / 交接那部分形状不对 / 开关关掉」读回的才带它；v2 完整读回的不带，和在线那份一样能开窗。
const DISK_WINDOW_INPUT = Symbol('agyWindowInputFromDisk');
// 编译好的记忆快照里，交接（agy-handoff.js snapshotBlocks / makeCursor / buildHandoffPackage）读到的每块字段
const SNAPSHOT_BLOCK_FIELDS = Object.freeze(['blockId', 'id', 'title', 'label', 'text', 'kind', 'periodKey']);
const SEED_TEXT_FIELDS = Object.freeze(['memoryBlock', 'uncoveredSummaryBlock', 'followupBlock']);

/** 开窗要用的材料（不含 messages、rounds 这些大件）。只从「本来就可能交给 agy」的那类轮里记；不该记就返回 null。 */
function windowInputToKeep(input, { stopped, scope, isOwner, current }) {
  const ctx = input?.context || {};
  if (stopped || input?.autonomous || ctx.source === 'heartbeat' || ctx.isGroup) return null;
  const scopeOk = (ctx.trustZone === 'dm' && scope.includes('dm') && ctx.source === 'telegram' && !ctx.senderIsBot
    && ctx.senderId && isOwner(ctx.senderId))
    || (ctx.trustZone === 'terminal' && scope.includes('terminal'));
  if (!scopeOk) return null;
  if (ctx.responseContract && ctx.responseContract !== 'dm_natural_text_v1') return null;
  const keep = {};
  for (const key of ['persona', 'bridgeToolRules', 'dmFormatRule', 'memoryBlock', 'memoryManual', 'uncoveredSummaryBlock',
    'followupBlock', 'compiledMemory', 'activeTools']) keep[key] = input[key];
  keep.context = { trustZone: ctx.trustZone };
  // 终端轮的工具规则不如私聊那版全：私聊的材料已经在手时不让终端轮盖掉
  if (ctx.trustZone === 'terminal' && current && current.context.trustZone === 'dm') return null;
  return keep;
}

// ── 开窗材料落盘：算指纹那部分 ──
// 人设、桥接工具规则、私聊格式规则、怎么用记忆、这份材料来自私聊还是终端，工具只存静态定义（名字、说明、参数结构、有没有实现）。

/** 开窗材料 → 能落盘的纯数据（函数、信号、回调一概不带）。 */
function windowInputRecord(input) {
  const str = (value) => (typeof value === 'string' ? value : null);
  const tools = [];
  for (const tool of Array.isArray(input?.activeTools) ? input.activeTools : []) {
    const fn = tool?.definition?.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name) continue;
    tools.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : null,
      executable: typeof tool.execute === 'function',
    });
  }
  return {
    persona: str(input?.persona),
    bridgeToolRules: str(input?.bridgeToolRules),
    dmFormatRule: str(input?.dmFormatRule),
    memoryManual: str(input?.memoryManual),
    trustZone: input?.context?.trustZone === 'terminal' ? 'terminal' : 'dm',
    activeTools: tools,
  };
}

/** 盘上的纯数据 → 开窗材料（形状同 _rememberWindowInput 记下的那份，工具没有 execute）。形状不对返回 null。 */
function windowInputFromRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const strOk = (value) => value === null || value === undefined || typeof value === 'string';
  if (!['persona', 'bridgeToolRules', 'dmFormatRule', 'memoryManual'].every((key) => strOk(record[key]))) return null;
  if (record.trustZone !== 'dm' && record.trustZone !== 'terminal') return null;
  if (!Array.isArray(record.activeTools)) return null;
  const activeTools = [];
  for (const t of record.activeTools) {
    if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !t.name) return null;
    const fn = { name: t.name, description: typeof t.description === 'string' ? t.description : '' };
    if (t.parameters && typeof t.parameters === 'object') fn.parameters = t.parameters;
    activeTools.push({ definition: { type: 'function', function: fn }, executable: t.executable === true });
  }
  return {
    persona: record.persona ?? undefined,
    bridgeToolRules: record.bridgeToolRules ?? undefined,
    dmFormatRule: record.dmFormatRule ?? undefined,
    memoryManual: record.memoryManual ?? undefined,
    activeTools,
    context: { trustZone: record.trustZone },
  };
}

// ── 交接那部分（seed）──
// 只存「读回后做出的交接和在线逐字节相同」所需的纯数据。存不下的一律不存（返回 ok:false 和不含内容的原因），
// 绝不悄悄丢字段：丢了读回时就会少东西却以为够开窗。

/** 能原样过一遍 JSON 的值（读回后和原来一样）：没有函数、Symbol、BigInt、undefined 数组元素、非有限数、稀疏数组、非普通对象、循环。 */
function jsonExact(value, where, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? null : `${where}: 非有限数`;
  if (typeof value !== 'object') return `${where}: ${typeof value}`;
  if (seen.has(value)) return `${where}: 循环引用`;
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return `${where}: 不是普通对象`;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value) || value[i] === undefined) return `${where}[${i}]: 空位`;
        const bad = jsonExact(value[i], `${where}[${i}]`, seen);
        if (bad) return bad;
      }
      return null;
    }
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) continue; // 对象里的 undefined 字段和没有一样（读的一方都当没有）
      const bad = jsonExact(value[key], `${where}.${key}`, seen);
      if (bad) return bad;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

/** 编译好的记忆快照 → 交接用得到的纯数据：text 和每块那几个字段（其余字段交接不读，不存）。 */
function snapshotSeed(snapshot) {
  if (!snapshot) return { ok: true, value: null }; // 交接里 `input.compiledMemory || null`：假值一律当没有
  if (typeof snapshot !== 'object' || Array.isArray(snapshot)) return { ok: false, reason: 'compiledMemory: 不是对象' };
  const out = {};
  if (snapshot.text !== undefined) {
    if (typeof snapshot.text !== 'string') return { ok: false, reason: 'compiledMemory.text: 不是字符串' };
    out.text = snapshot.text;
  }
  if (Array.isArray(snapshot.blocks)) {
    out.blocks = [];
    for (let i = 0; i < snapshot.blocks.length; i += 1) {
      // 稀疏数组：forEach 跳过空位，落盘再读回会变成 null 被数进去，所以存不下
      if (!(i in snapshot.blocks)) return { ok: false, reason: `compiledMemory.blocks[${i}]: 空位` };
      const block = snapshot.blocks[i];
      if (!block || typeof block !== 'object') { out.blocks.push(null); continue; } // 交接对非对象块只看「不是对象」
      const kept = {};
      for (const field of SNAPSHOT_BLOCK_FIELDS) {
        const value = block[field];
        if (value === undefined) continue;
        if (value !== null && typeof value === 'object') return { ok: false, reason: `compiledMemory.blocks[${i}].${field}: 对象` };
        const bad = jsonExact(value, `compiledMemory.blocks[${i}].${field}`);
        if (bad) return { ok: false, reason: bad };
        kept[field] = value;
      }
      out.blocks.push(kept);
    }
  }
  // blocks 不是数组时不存：交接对非数组一律当没有块，读回来没有这个字段也是没有块
  return { ok: true, value: out };
}

/** 开窗材料 → 交接那部分。返回 { ok, seed } 或 { ok:false, reason }（reason 只有字段路径，不含内容）。 */
function seedRecord(input) {
  // 算指纹那部分把非字符串悄悄存成 null；要逐字节重建，这几样只许是字符串或没有
  for (const key of ['persona', 'bridgeToolRules', 'dmFormatRule', 'memoryManual', ...SEED_TEXT_FIELDS]) {
    const value = input?.[key];
    if (value !== undefined && value !== null && typeof value !== 'string') return { ok: false, reason: `${key}: 不是字符串` };
  }
  for (const [i, tool] of (Array.isArray(input?.activeTools) ? input.activeTools : []).entries()) {
    const fn = tool?.definition?.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name) continue;
    if (fn.description !== undefined && fn.description !== null && typeof fn.description !== 'string') return { ok: false, reason: `activeTools[${i}].description: 不是字符串` };
    if (fn.parameters && typeof fn.parameters === 'object') {
      const bad = jsonExact(fn.parameters, `activeTools[${i}].parameters`);
      if (bad) return { ok: false, reason: bad };
    }
  }
  const snapshot = snapshotSeed(input?.compiledMemory);
  if (!snapshot.ok) return snapshot;
  const seed = {};
  for (const key of SEED_TEXT_FIELDS) seed[key] = typeof input?.[key] === 'string' ? input[key] : null;
  seed.compiledMemory = snapshot.value;
  return { ok: true, seed };
}

/** 交接那部分装回材料上。形状不对返回 false（调用方当「只够算指纹」）。 */
function restoreSeed(input, seed) {
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) return false;
  for (const key of SEED_TEXT_FIELDS) if (seed[key] !== null && typeof seed[key] !== 'string') return false;
  const cm = seed.compiledMemory;
  if (cm !== null) {
    if (!cm || typeof cm !== 'object' || Array.isArray(cm)) return false;
    if (cm.text !== undefined && typeof cm.text !== 'string') return false;
    if (cm.blocks !== undefined) {
      if (!Array.isArray(cm.blocks)) return false;
      for (const block of cm.blocks) {
        if (block === null) continue;
        if (typeof block !== 'object' || Array.isArray(block)) return false;
        if (Object.keys(block).some((k) => !SNAPSHOT_BLOCK_FIELDS.includes(k) || (block[k] !== null && typeof block[k] === 'object'))) return false;
      }
    }
  }
  for (const key of SEED_TEXT_FIELDS) input[key] = seed[key] ?? undefined;
  input.compiledMemory = cm ?? undefined;
  return true;
}

// ── 写盘、读盘 ──

// 与 agy-handoff.js saveState 同写法：临时文件 'wx' 0600 + fsync + chmod + rename + fsync 目录
function writeFileAtomic(file, payload) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (_) { /* 某些平台不允许 fsync 目录 */ }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_) { /* 没写出来就没有 */ }
    throw error;
  }
}

/** 这次没写成：盘上那份已经不是手上这份了，删掉，免得重启后拿旧的当新的用（删不掉只记日志）。 */
function dropStaleFile(file, log) {
  try {
    fs.unlinkSync(file);
    log('盘上那份旧的开窗材料已删掉：重启后当没有，等下一句私聊');
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`盘上那份旧的开窗材料删不掉（${diagnosticError(error)}），重启后可能读到旧的`);
  }
}

/**
 * 写 .agy-window-input.json（0600，原子写）。交接那部分存得下写 v2，存不下只写算指纹那部分（v1）。
 * 内容没变不重写；写不进去只记日志，并把盘上那份旧的删掉。返回 { ok, digest }（digest 非空 = 这次真的写了盘）。
 */
function persistWindowInput(file, input, { now, lastSha, log }) {
  let payload;
  let digest;
  try {
    const record = windowInputRecord(input);
    const seeded = seedRecord(input);
    let version = WINDOW_INPUT_VERSION_FINGERPRINT;
    if (seeded.ok) {
      record.seed = seeded.seed;
      version = WINDOW_INPUT_VERSION;
    } else {
      log(`开窗材料里交接要用的部分存不下（${seeded.reason}），这次只落指纹那部分：重启后要开窗还得等私聊`);
    }
    const body = JSON.stringify(record);
    digest = sha256(`${version}\n${body}`);
    if (digest === lastSha) return { ok: true, digest: null };
    const savedAt = JSON.stringify(new Date(now()).toISOString());
    payload = version === WINDOW_INPUT_VERSION
      ? `{"v":${version},"savedAt":${savedAt},"sha256":"${sha256(body)}","input":${body}}\n`
      : `{"v":${version},"savedAt":${savedAt},"input":${body}}\n`;
  } catch (error) {
    log(`开窗材料序列化不了，这次不落盘：${diagnosticError(error)}`);
    dropStaleFile(file, log);
    return { ok: false, digest: null };
  }
  try {
    writeFileAtomic(file, payload);
    return { ok: true, digest };
  } catch (error) {
    log(`开窗材料落盘失败（不影响这一轮）：${diagnosticError(error)}`);
    dropStaleFile(file, log);
    return { ok: false, digest: null };
  }
}

/**
 * 盘上的文字 → { input, digest, seedable }；坏了（解析不了、版本不认识、v2 校验不过、算指纹那部分形状不对）返回 { input: null }。
 * 「读回的够不够开窗」只在这里定：v2、校验过、交接那部分形状对、开关开着 → seedable，不打记号；否则打 DISK_WINDOW_INPUT。
 */
function decodeWindowInputFile(raw, { seedEnabled }) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return { input: null }; }
  if (!parsed || typeof parsed !== 'object') return { input: null };
  const version = parsed.v;
  if (version !== WINDOW_INPUT_VERSION_FINGERPRINT && version !== WINDOW_INPUT_VERSION) return { input: null };
  let body;
  try { body = JSON.stringify(parsed.input); } catch (_) { return { input: null }; }
  if (version === WINDOW_INPUT_VERSION && (typeof parsed.sha256 !== 'string' || sha256(body) !== parsed.sha256)) return { input: null };
  const input = windowInputFromRecord(parsed.input);
  if (!input) return { input: null };
  const seedable = version === WINDOW_INPUT_VERSION && seedEnabled && restoreSeed(input, parsed.input.seed);
  if (!seedable) Object.defineProperty(input, DISK_WINDOW_INPUT, { value: true, enumerable: false });
  return { input, digest: sha256(`${version}\n${body}`), seedable };
}

/** 换窗问的就是这一句：这份材料是不是「只够算指纹、开不了窗」的那份（在线记下的、v2 完整读回的都不是）。 */
function fingerprintOnly(input) {
  return Boolean(input && input[DISK_WINDOW_INPUT]);
}

/**
 * 构造时调：内存里没有开窗材料、盘上有，就读回来。绝不抛。
 * 只够算指纹的那份（v1 等）：照旧拿它现算一次窗口指纹，和状态文件里游标记的 windowSha256 比，对不上、没有开着的窗都当没有，等私聊。
 * 够开窗的那份（v2 完整）：就是最后一句私聊记下的那份，在线时手上也是它——对不上、没开着窗都照样读回，
 * 之后由换窗计划按在线那套判「窗变了 / 没有窗」、该换就换；读回的工具定义留在清单里，和那一轮私聊登记的一样。
 */
function loadWindowInputFromDisk(ex) {
  if (ex.windowInput) return;
  let raw;
  try {
    raw = fs.readFileSync(ex.windowInputFile, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') ex.log(`开窗材料文件读不了，当没有：${diagnosticError(error)}`);
    return;
  }
  const { input, digest, seedable } = decodeWindowInputFile(raw, { seedEnabled: ex.config.windowInputReseedFromDisk !== false });
  if (!input) {
    ex.log('开窗材料文件坏了（解析不了、版本不认识、校验不过或形状不对），当没有，等下一句私聊');
    return;
  }
  const cursorSha = ex.state?.cursor?.windowSha256 || null;
  if (!seedable && (!ex.state.sessionId || !cursorSha)) {
    ex.log('盘上有开窗材料，但状态里没有开着的窗可以对指纹，不用它，等下一句私聊');
    return;
  }
  // 试算：读回的工具定义先登记进清单（和私聊那一轮 _noteCatalog 的效果一样），只够算指纹的那份指纹对不上就原样退回去
  const savedCatalog = new Map(ex.toolCatalog);
  const savedStableRules = ex.stableToolRules;
  let sha = null;
  try {
    if (ex.toolsConfig.enabled) noteDiskCatalog(ex.toolCatalog, input.activeTools, (name) => ex._isExcluded(name));
    const { text } = ex._systemPromptAppend(input);
    if (byteLength(text) <= ex.config.maxPromptBytes) sha = ex._windowFingerprint(text);
  } catch (error) {
    ex.log(`拿盘上的开窗材料算指纹出错：${diagnosticError(error)}`);
    sha = null;
  }
  if (sha !== cursorSha && !seedable) {
    ex.toolCatalog = savedCatalog;
    ex.stableToolRules = savedStableRules;
    ex.log('盘上的开窗材料和这扇窗的指纹对不上（人设、规则或工具清单改过），作废不用，等下一句私聊');
    return;
  }
  ex.windowInput = input;
  ex.windowInputSource = 'disk';
  ex.windowInputDiskSha = digest;
  if (seedable) {
    ex.log(`重启后从盘上读回了开窗材料（够开窗；${!cursorSha ? '状态里没有开着的窗' : sha === cursorSha ? '指纹和这扇窗对得上' : '指纹和这扇窗对不上，按窗变了处理'}）`);
  } else {
    ex.log('重启后从盘上读回了开窗材料（指纹和这扇窗对得上）：心跳、群聊不用等私聊；要真的开窗还是等私聊');
  }
}

/** 这一轮该记就记到执行器上（来源记 live）并落盘。 */
function rememberWindowInput(ex, input) {
  const keep = windowInputToKeep(input, {
    stopped: ex.stopped, scope: ex.config.scope, isOwner: (senderId) => ex._isOwner(senderId), current: ex.windowInput,
  });
  if (!keep) return;
  ex.windowInput = keep;
  ex.windowInputSource = 'live';
  ex._persistWindowInput(keep);
}

/** 写盘，写成了就记下这份内容的散列（内容没变不重写）；没写成就清掉散列，下一句私聊无论内容变没变都重写。返回写没写成。 */
function persistWindowInputFor(ex, input) {
  const saved = persistWindowInput(ex.windowInputFile, input,
    { now: () => ex.now(), lastSha: ex.windowInputDiskSha, log: (message) => ex.log(message) });
  if (saved.digest) ex.windowInputDiskSha = saved.digest;
  if (!saved.ok) ex.windowInputDiskSha = null;
  return saved.ok;
}

module.exports = {
  WINDOW_INPUT_FILE_NAME,
  WINDOW_INPUT_VERSION,
  WINDOW_INPUT_VERSION_FINGERPRINT,
  DISK_WINDOW_INPUT,
  windowInputToKeep,
  windowInputRecord,
  windowInputFromRecord,
  seedRecord,
  restoreSeed,
  persistWindowInput,
  decodeWindowInputFile,
  fingerprintOnly,
  loadWindowInputFromDisk,
  rememberWindowInput,
  persistWindowInputFor,
};
