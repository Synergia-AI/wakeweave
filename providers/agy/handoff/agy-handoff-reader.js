// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { causalKeyOf, renderRoundBody, roundKey, safeEstimator, getDefaultEstimator } = require('./agy-handoff-rounds.js');
const { estimateTokens: historyEstimator, tokenWeightQuarters } = require('../../../core/history/history-round-projection.js');

const DEFAULT_READ_CHUNK_BYTES = 256 * 1024;
const SLICE_WORK_MS = 5;
const TOKEN_BLOCK_UNITS = 16 * 1024;
// 原来 96MB / 48MB。真机交接只读约 4MB 就凑够 10 万 token；上限压到 16MB / 8MB，
// 超长行（带图的行）超过 8MB 就停在那里（stoppedBy=line-too-long），宁可少带几轮更早的原文。
const DEFAULT_MAX_SCAN_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_RESOLVE_SLACK_BYTES = 4 * 1024 * 1024;
// 找不到 beforeRound 时，读到比它早这么多的记录就放弃（逐字档按追加顺序，基本按时间排）。
const BEFORE_ROUND_GIVE_UP_MS = 10 * 60 * 1000;

// ── 逐字档尾读 ───────────────────────────────────────────────────────────

/**
 * 把逐字档的 turn 记录投影成 round 形状，字段与 conversation-history.js:272 projectRound 对齐
 * （那个函数没有导出，这里只投影渲染和身份要用的字段）。
 */
function projectTranscriptTurn(entry) {
  const causalIds = Array.isArray(entry.causalIds) ? entry.causalIds.map(String) : [];
  return {
    user: String(entry.user || ''),
    assistant: String(entry.assistant || ''),
    ts: entry.at || null,
    ...(entry.ingressOnly === true ? { ingressOnly: true } : {}),
    ...(entry.groupIngress === true ? { groupIngress: true } : {}),
    ...(entry.heartbeat ? { heartbeat: structuredClone(entry.heartbeat) } : {}),
    ...(entry.publication ? { publication: structuredClone(entry.publication) } : {}),
    ...(causalIds.length ? { causalIds } : {}),
    ...(entry.sourceMessageId ? { sourceMessageId: String(entry.sourceMessageId) } : {}),
    ...(entry.semanticPacketId ? { semanticPacketId: String(entry.semanticPacketId) } : {}),
    ...(entry.completion ? { completion: entry.completion } : {}),
    ...(Array.isArray(entry.outputRoutes) ? { outputRoutes: entry.outputRoutes } : {}),
    provenance: entry.provenance || {
      trustZones: entry.trustZone ? [String(entry.trustZone)] : [],
      chatIds: entry.chatId ? [String(entry.chatId)] : [],
      senderIds: entry.senderId ? [String(entry.senderId)] : [],
    },
  };
}

// 更正落到 active round 上的方式照抄 conversation-history.js:1700 correctTurn：
// 只换 assistant 和几个可选元数据，user、ts、causalIds、heartbeat 不动。
function applyCorrection(round, correction) {
  return {
    ...round,
    assistant: String(correction.assistant || ''),
    correctedAt: correction.at || null,
    correctionReason: String(correction.reason || 'response-contract-invalid'),
    ...(correction.publication ? { publication: structuredClone(correction.publication) } : {}),
    ...(correction.completion ? { completion: correction.completion } : {}),
    ...(Array.isArray(correction.outputRoutes) ? { outputRoutes: correction.outputRoutes } : {}),
    ...(correction.semanticPacketId ? { semanticPacketId: String(correction.semanticPacketId) } : {}),
  };
}

// 回退记录的匹配键：有 causalIds 用 causalIds；没有就用 sourceMessageId（rewindLastTurn 只撤带 sourceMessageId 的私聊轮）。
function rewindMatchKey(entry) {
  const causal = causalKeyOf(entry.causalIds);
  if (causal) return `c:${causal}`;
  if (entry.sourceMessageId) return `m:${String(entry.sourceMessageId)}`;
  return null;
}

/**
 * 从逐字档尾部分块往回读，取 beforeRound 之前「当时真正留在历史里的轮」，由旧到新返回。
 * 绝不整读：每次只读 chunkBytes，总量受 maxScanBytes 限制；只在换行字节（0x0A）处切行，
 * 一行凑齐了才按 UTF-8 解码，所以跨块的多字节字符和跨块的行都不会被切坏。
 *
 * 记录语义（全部读自 conversation-history.js）：
 *   turn              :1353 一轮写入；随后 _mutateState 推进 active，再写 active_commit
 *   active_commit     :948  这组 causalIds 已推进 active；isCausalCommitted 是 key 级的，一个 key 只写一次
 *   turn_correction   :1715 同 causalIds 的 active 轮换了 assistant（user/ts/heartbeat 不动）；at 是更正时刻
 *   turn_rewind       :1116 那一轮被从 active 拿掉（只撤最新私聊轮）；因果索引删掉这些 id（:664），之后同 key 可再写新 turn
 *   management_commit :1247 reset/replace：active 清空、摘要重置。更早的轮不再属于这条历史，读到它就停
 *   bootstrap         :496  第一条记录，带当时 active 的 rounds（视为已提交）
 * 其他类型一律忽略。
 *
 * 读不准的情形保守处理（uncertain:true，并停在那里）：
 *   - 同一个 causalKey 在没有回退隔开的情况下出现两条 turn（因果索引读失败时 appendTurn 可能写重）；
 *   - 回退记录既没有 causalIds 也没有 sourceMessageId；
 *   - beforeRound 还没找到就先碰到 reset。
 * 没确认进过 active 的 turn（后面没有 active_commit）不交出去。
 *
 * 返回 { turns, tokens, bytesRead, fileSize, records, corruptLines, foundBeforeRound, stoppedBy, uncertain, warnings }。
 * 任何 IO/解析问题都不抛：turns 可能为空，stoppedBy 说明原因。
 *
 * 扫描本体改成生成器（每读完一块 yield 一次）。readOlderTurns 照旧同步跑完；
 * readOlderTurnsAsync 在块与工作片之间让出事件循环，可用 signal 中途取消（取消时 finally 照样关文件）。
 * 超长行不再每块 concat 一次（原来 O(n²)），改成按块攒成列表，凑齐一整行才拼一次。
 */
function readOlderTurns(options = {}) {
  const steps = readOlderTurnsSteps(options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

async function readOlderTurnsAsync(options = {}, { signal = null } = {}) {
  const steps = readOlderTurnsSteps(options, true);
  for (;;) {
    if (signal && signal.aborted) {
      steps.return(undefined); // 触发生成器里的 finally，关掉文件
      return { turns: [], tokens: 0, bytesRead: 0, fileSize: 0, records: 0, corruptLines: 0,
        foundBeforeRound: false, stoppedBy: 'aborted', uncertain: false, warnings: [] };
    }
    const step = steps.next();
    if (step.done) return step.value;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function* readOlderTurnsSteps({
  transcriptFile,
  beforeRound = null,
  tokenTarget = 100000,
  estimateTokens,
  renderRound = null,
  chunkBytes = DEFAULT_READ_CHUNK_BYTES,
  maxScanBytes = DEFAULT_MAX_SCAN_BYTES,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  resolveSlackBytes = DEFAULT_RESOLVE_SLACK_BYTES,
} = {}, cooperative = false) {
  const estimate = safeEstimator(estimateTokens);
  let checkAfter = cooperative ? performance.now() + SLICE_WORK_MS : 0;
  function* pause() {
    yield;
    checkAfter = performance.now() + SLICE_WORK_MS;
  }
  function* checkSlice() {
    if (performance.now() >= checkAfter) yield* pause();
  }
  function* estimateText(text) {
    if (!cooperative || text.length <= TOKEN_BLOCK_UNITS) return estimate(text);
    const fn = typeof estimateTokens === 'function' ? estimateTokens : getDefaultEstimator();
    if (fn !== historyEstimator) return estimate(text); // Injected estimators may depend on the whole input.
    let weight = 0;
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + TOKEN_BLOCK_UNITS, text.length);
      const left = text.charCodeAt(end - 1), right = text.charCodeAt(end);
      // A UTF-16 block edge must not turn an astral code point into two lone surrogates.
      if (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff) end -= 1;
      weight += tokenWeightQuarters(text.slice(start, end));
      start = end;
      yield* checkSlice();
    }
    return Math.max(1, Math.ceil(weight / 4));
  }
  const warnings = [];
  const result = {
    turns: [],
    tokens: 0,
    bytesRead: 0,
    fileSize: 0,
    records: 0,
    corruptLines: 0,
    foundBeforeRound: beforeRound == null,
    stoppedBy: null,
    uncertain: false,
    warnings,
  };
  let fd = null;
  try {
    const beforeKey = beforeRound ? roundKey(beforeRound) : null;
    if (beforeRound && !beforeKey) {
      result.stoppedBy = 'before-round-invalid';
      return result;
    }
    const beforeTs = beforeRound?.ts ? Date.parse(beforeRound.ts) : NaN;
    try {
      fd = fs.openSync(transcriptFile, 'r');
    } catch (error) {
      result.stoppedBy = error?.code === 'ENOENT' ? 'file-missing' : `open-error:${error?.code || error?.message}`;
      return result;
    }
    const size = fs.fstatSync(fd).size;
    result.fileSize = size;

    // 倒读时的簿记（倒着看，先看到的是更晚的记录）
    const committedKeys = new Set();     // 见过 active_commit（或回退）的 causalKey
    const pendingCorrection = new Map(); // causalKey -> 最晚的一条更正，落在离它最近的更早那条 turn 上
    const pendingRewind = new Map();     // 匹配键 -> 还没消耗的回退次数
    const laterInstance = new Set();     // 已经收过一条更晚 turn、中间没有回退隔开的 causalKey
    const out = [];                      // 由新到旧：{ round, tokens, state: 'ok'|'pending' }
    const pendingCommit = new Map();     // causalKey -> out 里等 active_commit 确认的条目
    let stop = null;
    let budgetReachedAt = null;          // 达到 tokenTarget 时已读的字节数；之后只为确认提交再多读 resolveSlackBytes

    const tokenCost = function* (round) {
      if (typeof renderRound === 'function') {
        // Here the rendered text is only counted; package construction owns content fingerprints.
        const rendered = renderRoundBody(round, renderRound);
        if (rendered.ok) return yield* estimateText(rendered.text);
      }
      return (yield* estimateText(round.user)) + (yield* estimateText(round.assistant));
    };
    const resolvePending = (key) => {
      const items = pendingCommit.get(key);
      if (!items) return;
      for (const item of items) item.state = 'ok';
      pendingCommit.delete(key);
    };
    let collected = 0; // 已收集（含待确认）的 token 合计

    // 处理一个 round 候选（来自 turn 或 bootstrap）。返回 true 表示停。
    const considerRound = function* (round, fromBootstrap) {
      const key = roundKey(round);
      const causal = causalKeyOf(round.causalIds);
      const rewindKey = causal ? `c:${causal}` : (round.sourceMessageId ? `m:${round.sourceMessageId}` : null);
      if (rewindKey && (pendingRewind.get(rewindKey) || 0) > 0) {
        // 离它最近的那次回退消耗在它身上：这一份已被撤掉，连同挂在它上面的更正一起丢
        pendingRewind.set(rewindKey, pendingRewind.get(rewindKey) - 1);
        if (causal) { pendingCorrection.delete(causal); laterInstance.delete(causal); }
        return false;
      }
      let effective = round;
      if (causal && pendingCorrection.has(causal)) {
        effective = applyCorrection(round, pendingCorrection.get(causal));
        pendingCorrection.delete(causal);
      }
      if (causal) {
        if (laterInstance.has(causal)) {
          warnings.push(`duplicate-causal-turn:${causal}`);
          result.uncertain = true;
          // 更晚那条也说不准是不是在历史里，一起撤掉
          for (let i = out.length - 1; i >= 0; i -= 1) {
            if (causalKeyOf(out[i].round.causalIds) === causal) { collected -= out[i].tokens; out.splice(i, 1); }
          }
          pendingCommit.delete(causal);
          stop = 'uncertain';
          return true;
        }
        laterInstance.add(causal);
      }
      if (!result.foundBeforeRound) {
        if (key === beforeKey) {
          result.foundBeforeRound = true;
        } else if (Number.isFinite(beforeTs)) {
          const at = Date.parse(round.ts);
          if (Number.isFinite(at) && at < beforeTs - BEFORE_ROUND_GIVE_UP_MS) {
            stop = 'before-round-not-found';
            return true;
          }
        }
        return false; // beforeRound 自己和更晚的轮都不收
      }
      const item = { round: effective, tokens: yield* tokenCost(effective), state: 'ok' };
      if (causal && !fromBootstrap && !committedKeys.has(causal)) {
        item.state = 'pending';
        if (!pendingCommit.has(causal)) pendingCommit.set(causal, []);
        pendingCommit.get(causal).push(item);
      }
      out.push(item);
      collected += item.tokens;
      if (budgetReachedAt === null && collected >= tokenTarget) budgetReachedAt = result.bytesRead;
      return false;
    };

    const processEntry = function* (entry) {
      if (!entry || typeof entry !== 'object') return false;
      result.records += 1;
      switch (entry.type) {
        case 'active_commit': {
          const causal = causalKeyOf(entry.causalIds);
          if (causal) { committedKeys.add(causal); resolvePending(causal); }
          return false;
        }
        case 'turn_correction': {
          const causal = causalKeyOf(entry.causalIds);
          if (causal && !pendingCorrection.has(causal)) pendingCorrection.set(causal, entry);
          return false;
        }
        case 'turn_rewind': {
          const matchKey = rewindMatchKey(entry);
          if (!matchKey) {
            warnings.push('rewind-without-identity');
            result.uncertain = true;
            stop = 'uncertain';
            return true;
          }
          pendingRewind.set(matchKey, (pendingRewind.get(matchKey) || 0) + 1);
          // 回退说明更早那一份进过 active；那之后同 key 的新 turn 不会再写 active_commit
          // （isCausalCommitted 是 key 级的，_commitCausal :946 会跳过），所以它也算已提交。
          const causal = causalKeyOf(entry.causalIds);
          if (causal) { committedKeys.add(causal); resolvePending(causal); }
          return false;
        }
        case 'management_commit':
          if (!result.foundBeforeRound) {
            // beforeRound 还在 active，却早于一次 reset：说不通，保守停下
            warnings.push('management-commit-before-finding-before-round');
            result.uncertain = true;
          }
          stop = 'management-reset';
          return true;
        case 'turn':
          return yield* considerRound(projectTranscriptTurn(entry), false);
        case 'bootstrap': {
          const rounds = Array.isArray(entry.rounds) ? entry.rounds : [];
          for (let i = rounds.length - 1; i >= 0; i -= 1) {
            const round = rounds[i];
            if (!round || typeof round !== 'object') continue;
            const normalized = { ...round, user: String(round.user || ''), assistant: String(round.assistant || '') };
            if (yield* considerRound(normalized, true)) return true;
            if (cooperative) yield* checkSlice();
          }
          return false;
        }
        default:
          return false;
      }
    };

    const handleLine = function* (lineBuffer) {
      if (!lineBuffer.length) return false;
      const longLine = cooperative && lineBuffer.length > DEFAULT_READ_CHUNK_BYTES;
      let entry;
      try {
        if (longLine) yield* checkSlice();
        const decoded = lineBuffer.toString('utf8');
        if (longLine) yield* checkSlice();
        entry = JSON.parse(decoded);
        if (longLine) yield* checkSlice();
      } catch (_) {
        result.corruptLines += 1; // append-only 档里单行损坏不影响别的行
        return false;
      }
      return yield* processEntry(entry);
    };

    const step = Math.max(1024, Math.trunc(Number(chunkBytes) || DEFAULT_READ_CHUNK_BYTES));
    const chunk = Buffer.allocUnsafe(step);
    let position = size;
    // carryParts：某一行的后半截（行首还在更前面），按文件顺序存成若干片，不含结尾换行；凑齐一整行才拼一次
    let carryParts = [];
    let carryLength = 0;
    // 文件最末尾如果不是换行，那一截是写到一半的记录（_appendTranscript 总以 \n 结尾），要丢掉
    let skippingTornTail = true;
    let tornLength = 0;
    let firstStep = true;

    outer: while (position > 0) {
      if (!firstStep && cooperative) yield* pause();
      firstStep = false;
      if (budgetReachedAt !== null
        && (!pendingCommit.size || result.bytesRead - budgetReachedAt > resolveSlackBytes)) {
        stop = 'token-target';
        break;
      }
      if (result.bytesRead >= maxScanBytes) { stop = 'scan-budget'; break; }
      const length = Math.min(step, position);
      position -= length;
      let got = 0;
      while (got < length) {
        const n = fs.readSync(fd, chunk, got, length - got, position + got);
        if (!n) break;
        got += n;
      }
      if (got < length) { stop = 'short-read'; break; }
      result.bytesRead += got;
      const data = Buffer.from(chunk.subarray(0, got)); // 复制一份：chunk 下一块要复用，carryParts 会引用它
      // end：data[0, end) 还没处理；data[某个换行+1, end) 连同 carryParts 是一整行
      let end = data.length;
      if (skippingTornTail) {
        const lastNewline = data.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          // 这一整块都还在那截残行里，接着往前找它的开头（残行本身要丢，只记长度）
          tornLength += data.length;
          if (tornLength > maxLineBytes) { stop = 'line-too-long'; break; }
          if (position === 0) warnings.push('incomplete-tail-record-skipped');
          continue;
        }
        if (lastNewline < data.length - 1 || tornLength) warnings.push('incomplete-tail-record-skipped');
        end = lastNewline; // 去掉残行和最后那个换行；data[0, end) 以一条完整行结尾
        skippingTornTail = false;
      }
      // 从后往前按换行切。最后一片要和 carryParts 拼成一整行。
      while (true) {
        const newline = end > 0 ? data.lastIndexOf(0x0a, end - 1) : -1;
        if (newline < 0) break;
        const piece = data.subarray(newline + 1, end);
        const line = carryParts.length ? Buffer.concat([piece, ...carryParts], piece.length + carryLength) : piece;
        carryParts = [];
        carryLength = 0;
        const stopNow = yield* handleLine(line);
        end = newline;
        if (stopNow) break outer;
        if (cooperative) yield* checkSlice();
      }
      // data[0, end) 是一行的一段，行首还在更前面：放到 carryParts 最前面
      if (end > 0) {
        carryParts.unshift(data.subarray(0, end));
        carryLength += end;
      }
      if (carryLength > maxLineBytes) { stop = 'line-too-long'; break; }
    }
    if (!stop && position <= 0 && carryLength) {
      // 文件第一行（前面没有换行）
      yield* handleLine(carryParts.length === 1 ? carryParts[0] : Buffer.concat(carryParts, carryLength));
    }
    // 小档一块就读到了头，但收够了 token 的，照实报 token-target
    if (!stop) stop = budgetReachedAt !== null ? 'token-target' : 'bof';

    // 没确认进过 active 的轮：读到文件头仍没确认＝从没进过；没读到头＝说不准。都不交出去。
    const unresolved = out.filter((item) => item.state === 'pending');
    if (unresolved.length) warnings.push(`uncommitted-turn-excluded:${unresolved.length}`);
    let kept = out.filter((item) => item.state === 'ok');
    if (beforeRound && !result.foundBeforeRound) {
      warnings.push('before-round-not-found');
      kept = [];
    }
    // 由新到旧累加到 tokenTarget 为止，再翻回由旧到新。
    const picked = [];
    let sum = 0;
    for (const item of kept) {
      if (sum >= tokenTarget) break;
      picked.push(item.round);
      sum += item.tokens;
    }
    picked.reverse();
    result.turns = picked;
    result.tokens = sum;
    result.stoppedBy = stop;
    return result;
  } catch (error) {
    result.stoppedBy = `error:${diagnosticError(error)}`;
    result.turns = [];
    result.tokens = 0;
    return result;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    }
  }
}

module.exports = { readOlderTurns, readOlderTurnsAsync };
