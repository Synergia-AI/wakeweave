// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../../core/contracts/runtime-identity.cjs');

/*
 * agy-import-contract.js —— 把一段「不经桥发生的 agy 对话」整理成可以写进正式历史的轮（阶段 2）
 *
 * 用在两处：
 * - tools/import-agy-conversation.cjs：读另一名成员手工准备的 JSON（[{role, text, ts}]），分轮、拼文字、算补录号，
 *     dry-run 时打印，--apply 时经引擎 op import_turns 送进去；
 *   - engine-core.js 的 importTurns：引擎这一侧再校验一遍形状，拼出 history.appendTurn 的 metadata。
 *
 * 只有一条写入路径，走 history.appendTurn（正式历史入口），不碰历史 JSON 文件。
 * appendTurn 的时间戳一律是「写入那一刻」，不收外面给的时间（conversation-history.js:1352）。
 * 所以原始时间放在两处：用户那一侧开头一行桥的补录标记（日卡、换窗、补课读到的文字里都看得见），
 * 以及可选的 semanticRawMessages[].sentAt（结构化字段，默认不带，见 REPORT_A.md）。
 *
 * 注释和标记里提到那位人类一律写用户。
 */

const { createHash } = require('node:crypto');

const IMPORT_SOURCE = 'agy-import';
const IMPORT_CAUSAL_PREFIX = 'agy-import:';
const IMPORT_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_TEXT_CHARS = 200000;
const MAX_TURNS = 200;
const DEFAULT_TZ_OFFSET_MINUTES = 8 * 60; // 东八区
const IMPORT_STATION_LABEL = `补录：${runtimeName('ownerDisplay')} 在服务器上直接用 agy 和 ${runtimeName('agentDisplay')} 聊的`;

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

/** ISO 时间按固定时区偏移显示成「」。 */
function formatLocal(ms, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const d = new Date(ms + tzOffsetMinutes * 60000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function formatLocalTime(ms, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  return formatLocal(ms, tzOffsetMinutes).slice(11);
}

function tzLabel(tzOffsetMinutes) {
  if (tzOffsetMinutes === 480) return '东八区';
  const sign = tzOffsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(tzOffsetMinutes);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * 读手工准备的 JSON：[{role:'user'|'assistant'|'skip', text, ts}]。ts 是带时区的 ISO 字符串或毫秒数。
 * role 为 skip 的（比如另一名成员当时发的装载校验）整条丢掉、记进 skipped。
 * 返回 { messages:[{role,text,at(ms)}], skipped:n }；不合格直接抛，错误里写清第几条。
 */
function parseConversation(raw) {
  if (!Array.isArray(raw)) throw new Error('输入要是数组：[{role, text, ts}]');
  const messages = [];
  let skipped = 0;
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 条不是对象`);
    const role = String(item.role || '').trim();
    if (role === 'skip') { skipped += 1; return; }
    if (role !== 'user' && role !== 'assistant') throw new Error(`第 ${index + 1} 条 role 只能是 user / assistant / skip，收到 ${role || '（空）'}`);
    if (typeof item.text !== 'string' || !item.text.trim()) throw new Error(`第 ${index + 1} 条 text 是空的`);
    if (typeof item.ts === 'string' && !/(Z|[+-]\d{2}:?\d{2})$/.test(item.ts.trim())) {
      throw new Error(`第 ${index + 1} 条 ts 没带时区（${item.ts}），要写成 2026-11-18T08:12:00+08:00 这样`);
    }
    const at = typeof item.ts === 'number' ? item.ts : Date.parse(String(item.ts || ''));
    if (!Number.isFinite(at)) throw new Error(`第 ${index + 1} 条 ts 不是合法时间：${item.ts}`);
    messages.push({ role, text: item.text, at });
  });
  if (!messages.length) throw new Error('去掉 skip 之后一条都不剩');
  for (let i = 1; i < messages.length; i += 1) {
    if (messages[i].at < messages[i - 1].at) throw new Error(`第 ${i + 1} 条的时间早于上一条，请按时间顺序排好`);
  }
  return { messages, skipped };
}

/** 分轮：连续的 user 是一轮的用户侧，紧跟着的连续 assistant 是这一轮的回复。 */
function groupRounds(messages, { allowLeadingAssistant = false } = {}) {
  const rounds = [];
  let current = null;
  for (const message of messages) {
    if (message.role === 'user') {
      if (!current || current.assistant.length) {
        current = { user: [], assistant: [] };
        rounds.push(current);
      }
      current.user.push(message);
    } else {
      if (!current) {
        if (!allowLeadingAssistant) throw new Error('第一条是角色的回复，前面没有用户消息；确认无误再加 --allow-leading-assistant');
        current = { user: [], assistant: [] };
        rounds.push(current);
      }
      current.assistant.push(message);
    }
  }
  return rounds;
}

/** 补录号：这一轮第一条消息的时间（UTC，到毫秒）。只要原始时间不变，改了文字重跑也还是同一个号，不会写出第二份。 */
function importIdFor(round) {
  const first = (round.user[0] || round.assistant[0]).at;
  return `agy-${new Date(first).toISOString().replace(/[-:.]/g, '')}`;
}

/**
 * 拼出要送给引擎的轮。用户侧：开头一行补录标记（原时间、来源、写入时间不是说话时间），后面是原话一个字不改；
 * 同一轮里用户连发好几条时，每条前面加一行〔HH:MM〕。回复侧：原话按顺序用空行接起来，不加任何标记。
 */
function buildImportTurns(messages, {
  tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES,
  model = null,
  includeRawMessages = false,
  allowLeadingAssistant = false,
  allowTrailingUser = false,
} = {}) {
  const rounds = groupRounds(messages, { allowLeadingAssistant });
  if (rounds.length > MAX_TURNS) throw new Error(`一次最多补录 ${MAX_TURNS} 轮，这份有 ${rounds.length} 轮`);
  const last = rounds[rounds.length - 1];
  if (last && !last.assistant.length && !allowTrailingUser) {
    throw new Error('最后一条是用户消息，角色没有回复；确认无误再加 --allow-trailing-user（那一轮回复侧是空的）');
  }
  const tz = tzLabel(tzOffsetMinutes);
  return rounds.map((round) => {
    const all = [...round.user, ...round.assistant];
    const startAt = all[0].at;
    const endAt = all[all.length - 1].at;
    const range = formatLocalTime(startAt, tzOffsetMinutes) === formatLocalTime(endAt, tzOffsetMinutes)
      ? formatLocal(startAt, tzOffsetMinutes)
      : `${formatLocal(startAt, tzOffsetMinutes)}–${formatLocalTime(endAt, tzOffsetMinutes)}`;
    const marker = `〔补录·原时间 ${range}（${tz}）·这是 ${runtimeName('ownerDisplay')} 当时在服务器上直接用 agy 和 ${runtimeName('agentDisplay')} 聊的原话，后来按原样补进历史；`
      + '这一轮在历史里记的时间是补录那一刻，不是说话的时间。〕';
    const userBody = round.user.length > 1
      ? round.user.map((m) => `〔${formatLocalTime(m.at, tzOffsetMinutes)}〕\n${m.text}`).join('\n\n')
      : (round.user[0] ? round.user[0].text : `（这一段开头没有 ${runtimeName('ownerDisplay')} 的话）`);
    const importId = importIdFor(round);
    const turn = {
      importId,
      user: `${marker}\n${userBody}`,
      assistant: round.assistant.map((m) => m.text).join('\n\n'),
      originalStartAt: new Date(startAt).toISOString(),
      originalEndAt: new Date(endAt).toISOString(),
      model: model || null,
      contentSha256: createHash('sha256').update(JSON.stringify(all.map((m) => [m.role, m.at, m.text]))).digest('hex').slice(0, 16),
    };
    if (includeRawMessages) {
      turn.semanticRawMessages = all.map((m, i) => ({
        messageId: `${IMPORT_CAUSAL_PREFIX}${importId}:${i + 1}`,
        conversationId: IMPORT_SOURCE,
        channel: IMPORT_SOURCE,
        senderDisplayName: m.role === 'user' ? runtimeName('ownerDisplay') : runtimeName('agentDisplay'),
        senderIsBot: m.role !== 'user',
        sentAt: new Date(m.at).toISOString(),
        text: m.text,
        evidenceClass: 'conversation',
      }));
    }
    return turn;
  });
}

/**
 * 引擎这一侧：再校验一遍，拼出 history.appendTurn 的参数。
 * 历史里的形状：source 'agy-import'、trustZone 'terminal'（用户本人、不经 TG 的直连入口，和终端同一档）、
 * causalIds ['agy-import:<补录号>']、outputRoutes 一条 station 'agy-import'。
 */
function normalizeImportTurns(turns) {
  if (!Array.isArray(turns) || !turns.length) throw new Error('turns 要是非空数组');
  if (turns.length > MAX_TURNS) throw new Error(`一次最多补录 ${MAX_TURNS} 轮`);
  const seen = new Set();
  return turns.map((turn, index) => {
    const where = `第 ${index + 1} 轮`;
    if (!turn || typeof turn !== 'object') throw new Error(`${where} 不是对象`);
    const importId = String(turn.importId || '');
    if (!IMPORT_ID_RE.test(importId)) throw new Error(`${where} importId 不合格：${importId}`);
    if (seen.has(importId)) throw new Error(`${where} importId 重复：${importId}`);
    seen.add(importId);
    if (typeof turn.user !== 'string' || !turn.user.trim()) throw new Error(`${where} user 是空的`);
    if (typeof turn.assistant !== 'string') throw new Error(`${where} assistant 要是字符串`);
    if (turn.user.length > MAX_TEXT_CHARS || turn.assistant.length > MAX_TEXT_CHARS) throw new Error(`${where} 文字超过 ${MAX_TEXT_CHARS} 字`);
    if (!turn.user.startsWith('〔补录')) throw new Error(`${where} 用户侧开头没有补录标记，拒收（免得被当成此刻说的话）`);
    const causalIds = [`${IMPORT_CAUSAL_PREFIX}${importId}`];
    const model = typeof turn.model === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(turn.model) ? turn.model : null;
    const metadata = {
      causalIds,
      source: IMPORT_SOURCE,
      trustZone: 'terminal',
      outputRoutes: [{ station: IMPORT_SOURCE, stationLabel: IMPORT_STATION_LABEL, model }],
    };
    if (Array.isArray(turn.semanticRawMessages) && turn.semanticRawMessages.length) {
      metadata.semanticRawMessages = turn.semanticRawMessages.slice(0, 100);
    }
    return { importId, causalIds, user: turn.user, assistant: turn.assistant, metadata };
  });
}

/**
 * 写入（引擎 importTurns 调，已在 modelQueue 里）：逐轮查重，没有的才 appendTurn。dryRun 只报不写。
 * 返回 { dryRun, results:[{ importId, causalId, exists, wrote }] }。
 */
async function applyImportTurns(history, turns, { dryRun = true } = {}) {
  const items = normalizeImportTurns(turns);
  const results = [];
  for (const item of items) {
    const existing = typeof history.findTurnByCausalIds === 'function' ? history.findTurnByCausalIds(item.causalIds) : null;
    if (dryRun || existing) {
      results.push({ importId: item.importId, causalId: item.causalIds[0], exists: Boolean(existing), wrote: false });
      continue;
    }
    const written = await history.appendTurn(item.user, item.assistant, item.metadata);
    results.push({ importId: item.importId, causalId: item.causalIds[0], exists: Boolean(written?.duplicate), wrote: !written?.duplicate });
  }
  return { dryRun: Boolean(dryRun), results };
}

module.exports = {
  applyImportTurns,
  IMPORT_SOURCE,
  IMPORT_CAUSAL_PREFIX,
  IMPORT_STATION_LABEL,
  DEFAULT_TZ_OFFSET_MINUTES,
  parseConversation,
  groupRounds,
  buildImportTurns,
  normalizeImportTurns,
  importIdFor,
  formatLocal,
};
