// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const { runCardSettlementIO } = require('./card-settlement-effect.js');
const path = require('node:path');
const { createHash } = require("node:crypto");
const { normalizeCardUserAddress } = require("./memory-card-address.js");
const { assertNoControlPlaneArtifact, sanitizeDerivedMemoryText } = require("../../context/control-plane-boundary.js");
const {
  DETAILED_DAY_CONTRACT,
  BRIEF_DAY_CONTRACT,
  BRIEF_DAY_MAX_CHARS,
  MAX_SQUEEZE_ROUNDS,
  BRIEF_DAY_SQUEEZE,
  DAY_COVERAGE_CHECK_PROMPT,
  CARRYOVER_MARKER,
  stripGeneratedCardHeading,
} = require('./memory-card-contracts.js');

const managerPorts = new WeakMap();

function dependencies(manager) {
  if (managerPorts.has(manager)) return managerPorts.get(manager);
  const ports = {
    _generate: (...args) => manager._generate(...args),
    invokeSolCardWriter: (...args) => manager.solCardWriter(...args),
    _fillDayCoverageGaps: (...args) => manager._fillDayCoverageGaps(...args),
    _finishDayFromDetailed: (...args) => manager._finishDayFromDetailed(...args),
    get store() { return manager.store; },
    _completeGeneratedCard: (...args) => manager._completeGeneratedCard(...args),
    get policy() { return manager.policy; },
    invokeLog: (...args) => manager.log(...args),
    get memoryPolicy() { return manager.memoryPolicy; },
    _writeDetailedDay: (...args) => manager._writeDetailedDay(...args),
    get generateCard() { return manager.generateCard; },
    invokeGenerateCard: (...args) => manager.generateCard(...args),
    get cardWriterName() { return manager.cardWriterName; },
  };
  managerPorts.set(manager, ports);
  return ports;
}

// 日卡两版：Sol(high) 写详细版 → Sol(none) 从同一张详细版压简要版。
// 卡本体（进上下文、周月卡取材的）是简要版，开头说明详细版在哪；详细版另存文件。
async function generateDayCardWithSol(ports, { dayKey, period, daySources, sourceIds, carryover }) {
  const detailed = await ports._generate({
    cardType: 'day', period, inputs: daySources, sourceIds, carryover, events: [],
    writer: (messages, meta) => ports.invokeSolCardWriter(messages, meta, { effort: 'high' }),
    contract: DETAILED_DAY_CONTRACT,
    addressRewrite: false,
  });
  await ports._fillDayCoverageGaps({ detailed, dayKey, period, daySources, sourceIds });
  return ports._finishDayFromDetailed({ detailed, dayKey, period, daySources, sourceIds, carryover });
}

// 日卡完成后迟到的折叠只做增补，避免再完整传送整天原料，
// 把写好的详细版和晚到的折叠一起交给写手，让它把新内容织进去，简要版再从合好的详细版重压。
// 合出来明显变短（掉了内容）或失败，就返回 null，由调用方退回整张重写。
async function mergeLateIntoDay(ports, { previous, dayKey, period, daySources, sourceIds, lateIds, carryover }) {
  const relativePath = previous?.detailedRef?.relativePath;
  if (!relativePath) return null;
  let oldDetailed;
  try { oldDetailed = fs.readFileSync(path.join(ports.store.directory, relativePath), 'utf8').trim(); } catch (_) { return null; }
  // 文件开头是 _writeDetailedDay 加的「# 标题」和「generatedBy:」两行，
  // 不是正文。去掉再交给写手、再判承接标记和九成长度门（同 _detailedDayText 的去头）。
  const fileLines = oldDetailed.split('\n');
  if (fileLines[0]?.startsWith('# ') && fileLines[1]?.startsWith('generatedBy:')) {
    oldDetailed = fileLines.slice(2).join('\n').trim();
  }
  if (!oldDetailed) return null;
  const late = daySources.filter((source) => lateIds.includes(source.id))
    .map((source) => ({ id: source.id, text: sanitizeDerivedMemoryText(source.text) }))
    .filter((source) => source.text);
  if (!late.length) return null;
  const merged = await ports._completeGeneratedCard([
    { role: 'system', content: `${DETAILED_DAY_CONTRACT}\n\n这一次不是从头写：下面给你这一天已经写好的【详细版日卡】，和写好之后才到的【晚到的折叠原料】。`
      + '把晚到原料里的事按时间顺序织进详细版合适的位置——属于已有某一节的就补进那一节，是新的一件事就按时间新开一节，后面各节顺延编号。'
      + '已有内容一律保留，不删、不压缩、不改写措辞；只有晚到原料明确证明某处写错时才改那一处。不许写原料里没有的事。输出合并后的完整详细版。' },
    { role: 'user', content: `【详细版日卡】\n${oldDetailed}\n\n【晚到的折叠原料】\n${late.map((item) => `【source=${item.id}】\n${item.text}`).join('\n\n')}` },
  ], { cardType: 'day', period, sourceIds, policy: ports.policy, repair: 'late-merge' }, '详细版日卡晚到合并',
  (messages, meta) => ports.invokeSolCardWriter(messages, meta, { effort: 'high' }));
  let text = stripGeneratedCardHeading(merged.text);
  if (!text || text.length < oldDetailed.length * 0.9) {
    ports.invokeLog(`[memory] 日卡 ${dayKey} 晚到合并结果 ${text?.length || 0} 字，短于原详细版 ${oldDetailed.length} 字的九成，改为整张重写`);
    return null;
  }
  const normalization = normalizeCardUserAddress(text, { sources: daySources, memoryPolicy: ports.memoryPolicy });
  text = normalization.text;
  assertNoControlPlaneArtifact(text, '详细版日卡晚到合并');
  ports.invokeLog(`[memory] 日卡 ${dayKey} 晚到 ${late.length} 段折叠，合进详细版：${oldDetailed.length} → ${text.length} 字`);
  const detailed = {
    content: `${oldDetailed.startsWith(CARRYOVER_MARKER) && !text.startsWith(CARRYOVER_MARKER) ? `${CARRYOVER_MARKER}\n` : ''}${text}`,
    generationRoutes: merged.routes,
    userAddressPolicy: normalization.policy || previous.userAddressPolicy || null,
  };
  return ports._finishDayFromDetailed({ detailed, dayKey, period, daySources, sourceIds, carryover });
}

// 详细版定稿之后：压简要版（超长再压）、落详细版文件、拼日卡正文。整张写和晚到合并共用。
async function finishDayFromDetailed(ports, { detailed, dayKey, period, daySources, sourceIds, carryover }) {
  const detailedBody = detailed.content.startsWith(CARRYOVER_MARKER)
    ? detailed.content.slice(CARRYOVER_MARKER.length).trim()
    : detailed.content;
  const briefResult = await ports._completeGeneratedCard([
    { role: 'system', content: BRIEF_DAY_CONTRACT },
    { role: 'user', content: `【详细版日卡】\n${detailedBody}` },
  ], { cardType: 'day', period, sourceIds, policy: ports.policy, view: 'brief' }, '简要版日卡',
  (messages, meta) => ports.invokeSolCardWriter(messages, meta, { effort: 'none' }));
  let brief = stripGeneratedCardHeading(briefResult.text);
  if (!brief) throw new Error('简要版日卡为空');
  // 限制简要版的长度，备用写手也可能生成远超合同的简要卡；
  // 超过 3000 就只拿简要版本身再压一次。压不短或压到太短都保留原样。
  // 一轮不够就接着压，最多三轮（DeepSeek 一轮常常只压一两成）。
  for (let round = 1; round <= MAX_SQUEEZE_ROUNDS && brief.length > BRIEF_DAY_MAX_CHARS; round += 1) {
    try {
      const squeezed = await ports._completeGeneratedCard([
        { role: 'system', content: BRIEF_DAY_SQUEEZE },
        { role: 'user', content: brief },
      ], { cardType: 'day', period, sourceIds, policy: ports.policy, view: 'brief', repair: 'brief-length', round }, '简要版日卡压缩',
      (messages, meta) => ports.invokeSolCardWriter(messages, meta, { effort: 'none' }));
      const text = stripGeneratedCardHeading(squeezed.text);
      if (!(text && text.length < brief.length && text.length >= 600)) {
        ports.invokeLog(`[memory] 日卡 ${dayKey} 简要版第 ${round} 轮压缩结果 ${text?.length || 0} 字不可用，停在 ${brief.length} 字`);
        break;
      }
      ports.invokeLog(`[memory] 日卡 ${dayKey} 简要版 ${brief.length} 字超长，第 ${round} 轮压到 ${text.length} 字`);
      const stalled = text.length > brief.length * 0.95;
      brief = text;
      briefResult.routes.push(...squeezed.routes);
      if (stalled) break; // 压不到 5% 就停，DeepSeek 再压也压不动
    } catch (error) {
      if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
      ports.invokeLog(`[memory] 日卡 ${dayKey} 简要版压缩失败，停在 ${brief.length} 字：${diagnosticError(error)}`);
      break;
    }
  }

  const normalization = normalizeCardUserAddress(brief, { sources: daySources, memoryPolicy: ports.memoryPolicy });
  brief = normalization.text;
  assertNoControlPlaneArtifact(brief, '简要版日卡');
  const detailedRef = runCardSettlementIO(() => ports._writeDetailedDay(dayKey, detailed.content, detailed.generationRoutes));
  const note = `（这是 ${dayKey} 的简要版。每件事的完整经过、原话和时间线在详细版：`
    + `${path.join(ports.store.directory, detailedRef.relativePath)}，用 read_file 读；`
    + '句末的（详n）对应详细版第 n 节。简要版没写到的，不代表没发生。）';
  const content = `${carryover || detailed.content.startsWith(CARRYOVER_MARKER) ? `${CARRYOVER_MARKER}\n` : ''}${note}\n\n${brief}`;
  return {
    content,
    generationRoutes: [...detailed.generationRoutes, ...briefResult.routes],
    userAddressPolicy: detailed.userAddressPolicy,
    detailedRef,
  };
}

// 核对写手一次对照折叠原料查两类问题，
// 漏项（详细版完全没写的事）和写错（主体、伪因果、否定反了、时间、玩笑当真、亲密被泛化净化）。
// 有问题就让 Sol(high) 在原稿上逐条判断后修订。核对失败、JSON 读不出、修订失败或修订后短一成以上，
// 都保留原稿并记日志——核对是加分，不能让日卡因此卡住。
async function fillDayCoverageGaps(ports, { detailed, dayKey, period, daySources, sourceIds }) {
  if (!ports.generateCard) return;
  const safeInputs = (daySources || [])
    .map((input) => ({ id: input.id, text: sanitizeDerivedMemoryText(input.text) }))
    .filter((input) => input.text);
  let missing;
  let errors;
  try {
    const response = await ports.invokeGenerateCard([
      { role: 'system', content: DAY_COVERAGE_CHECK_PROMPT },
      { role: 'user', content: `【折叠原料】\n${safeInputs.map((item) => `【source=${item.id}】\n${item.text}`).join('\n\n')}`
        + `\n\n【详细版日卡】\n${detailed.content}` },
    ], { cardType: 'day', period, sourceIds, policy: ports.policy, repair: 'coverage-check' });
    const raw = String(response?.choices?.[0]?.message?.content || '');
    const json = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
    const parsed = JSON.parse(json);
    missing = (parsed.missing || [])
      .filter((item) => item && String(item.what || '').trim())
      .slice(0, 15);
    errors = (parsed.errors || [])
      .filter((item) => item && String(item.where || '').trim() && String(item.fix || '').trim())
      .slice(0, 15);
  } catch (error) {
    if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
    ports.invokeLog(`[memory] 日卡 ${dayKey} 核对没做成，保留原稿：${diagnosticError(error)}`);
    return;
  }
  if (!missing.length && !errors.length) {
    ports.invokeLog(`[memory] 日卡 ${dayKey} 核对：没有漏项也没有写错`);
    return;
  }
  ports.invokeLog(`[memory] 日卡 ${dayKey} 核对：漏 ${missing.length} 件、写错 ${errors.length} 处，交给 ${ports.cardWriterName} 改`);
  const quote = (text) => String(text || '').trim().slice(0, 600);
  const list = [
    ...(missing.length ? ['【漏掉的事】', ...missing.map((item, i) => `${i + 1}. ${String(item.what).trim()}`
      + (item.evidence ? `（原料：${quote(item.evidence)}）` : ''))] : []),
    ...(errors.length ? ['【可能写错的地方】', ...errors.map((item, i) => `${i + 1}. 卡里写「${quote(item.where)}」→ 应为：${quote(item.fix)}`
      + (item.evidence ? `（原料：${quote(item.evidence)}）` : ''))] : []),
  ].join('\n');
  try {
    // 补漏只提交初稿和带原料引文的核对意见，避免再发送整天原料。
    const patched = await ports._completeGeneratedCard([
      detailed.messages[0],
      { role: 'user', content: `下面是已经写好的【详细版日卡】，和核对员对它提的意见（每条附了来源原句）。`
        + '请逐条判断：漏掉的事，能归进已有事件的并进那一节，独立的事加进目录并按合同展开，只写原句里有的事实；'
        + '写错的地方，原句确实支持核对员的就改正，只改那一处。'
        + '核对员要是看错了（原句里其实没有、卡里其实写过、或卡原本就写对了）就不动；原句不够判断的也不动。'
        + '其余内容一字不删。只输出改好后的完整详细版。\n\n'
        + `【详细版日卡】\n${detailed.content}\n\n【核对意见】\n${list}` },
    ], { cardType: 'day', period, sourceIds, policy: ports.policy, repair: 'coverage-fill' }, '详细版日卡核对修订',
    (messages, meta) => ports.invokeSolCardWriter(messages, meta, { effort: 'high' }));
    const text = stripGeneratedCardHeading(patched.text);
    // 只改错不补漏时可能略短；短一成以上就当成丢了内容。
    if (!text || text.length < detailed.content.length * 0.9) {
      ports.invokeLog(`[memory] 日卡 ${dayKey} 修订结果 ${text?.length || 0} 字比原稿 ${detailed.content.length} 字短一成以上，保留原稿`);
      return;
    }
    assertNoControlPlaneArtifact(text, '详细版日卡核对修订');
    detailed.content = normalizeCardUserAddress(text, { sources: safeInputs, memoryPolicy: ports.memoryPolicy }).text;
    detailed.generationRoutes.push(...patched.routes);
    ports.invokeLog(`[memory] 日卡 ${dayKey} 核对修订完成：${text.length} 字`);
  } catch (error) {
    if (error?.code === 'HELPER_QUOTA_WAIT') throw error;
    ports.invokeLog(`[memory] 日卡 ${dayKey} 核对修订失败，保留原稿：${diagnosticError(error)}`);
  }
}

// 简要版正文（去掉卡头那句「这是…的简要版」说明和承接标记），月卡取材用。
function briefDayText(ports, card) {
  return String(card?.content || '')
    .replace(new RegExp(`^${CARRYOVER_MARKER}\\n`), '')
    .replace(/^（这是 \S+ 的简要版。[^\n]*\n+/, '')
    .trim();
}

function writeDetailedDay(ports, dayKey, text, routes = []) {
  const relativePath = path.join('日卡详细版', dayKey.slice(0, 4), `${dayKey}.md`);
  const filePath = path.join(ports.store.directory, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(filePath)) {
    const revisionDir = path.join(ports.store.directory, '.revisions', 'day-detailed', dayKey);
    fs.mkdirSync(revisionDir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(filePath, path.join(revisionDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.md`));
  }
  const routeLine = routes.map((r) => `${r.station || r.provider}:${r.model}${r.effort ? `(${r.effort})` : ''}`).join(' → ');
  const body = `# ${ports.memoryPolicy.agent.displayName} 日卡详细版 · ${dayKey}\ngeneratedBy: ${routeLine || 'unknown'}\n\n${String(text).trim()}\n`;
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return {
    relativePath,
    sha256: createHash('sha256').update(body, 'utf8').digest('hex'),
    chars: String(text).length,
  };
}

function detailedDayText(ports, card) {
  const ref = card?.detailedRef;
  if (!ref?.relativePath) return null;
  try {
    const raw = fs.readFileSync(path.join(ports.store.directory, ref.relativePath), 'utf8');
    return raw.split('\n').slice(2).join('\n').trim() || null;
  } catch (_) {
    return null;
  }
}

module.exports = { dependencies, generateDayCardWithSol, mergeLateIntoDay, finishDayFromDetailed, fillDayCoverageGaps, briefDayText, writeDetailedDay, detailedDayText };
