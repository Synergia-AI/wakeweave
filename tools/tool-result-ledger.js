// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const readline = require('node:readline');
const { redactSensitiveText } = require('../safety/safety.cjs');
const { toolEffectOutcome } = require('../core/contracts/tool-effects-contract.js');

// 只解释本次查询返回的收据，保留旧账原文和分页偏移。
function memoryWriteFields(record) {
  if (record.tool !== 'hub_remember') return {};
  let receipt;
  try { receipt = JSON.parse(record.resultText ?? 'null'); }
  catch { return { writeOutcome: 'unknown' }; }
  return { writeOutcome: toolEffectOutcome(record.tool, receipt) };
}

function redactRecordValue(value) {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(redactRecordValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      /^(?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|secret|password|passwd|token)$/i.test(key)
        ? '[secret-redacted]' : redactRecordValue(item),
    ]));
  }
  return value;
}

function redactArguments(raw) {
  try { return JSON.stringify(redactRecordValue(JSON.parse(raw))); }
  catch (_) { return redactSensitiveText(raw); }
}

function toolResultFileFor({ historyFile, semanticMemoryDir }) {
  if (!historyFile) throw new Error('工具收据需要 historyFile');
  // Production semantic memory is in 运行状态目录 outside the rsync --delete
  // code tree. Keep execution receipts in that same durable state root.
  const directory = semanticMemoryDir
    ? path.join(path.dirname(path.resolve(semanticMemoryDir)), 'tool-results')
    : `${path.resolve(historyFile)}.tool-results`;
  return path.join(directory, 'tool-results.jsonl');
}

function appendFsynced(filePath, event) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('工具收据目录不能是符号链接');
  fs.chmodSync(directory, 0o700);
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
    | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('工具收据不是普通文件');
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`, 'utf8');
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (count <= 0) throw new Error('追加写入未前进');
      offset += count;
    }
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  const dirFd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

class ToolResultLedger {
  constructor({ filePath }) {
    if (!filePath) throw new Error('工具收据需要文件路径');
    this.filePath = path.resolve(filePath);
  }

  begin(call, context = {}, iteration = 0) {
    const recordId = randomUUID();
    appendFsynced(this.filePath, {
      version: 1,
      kind: 'started',
      recordId,
      at: new Date().toISOString(),
      tool: String(call?.function?.name || 'unknown'),
      callId: String(call?.id || ''),
      iteration,
      causalIds: Array.isArray(context.causalIds) ? context.causalIds.map(String) : [],
      source: String(context.source || ''),
      chatId: context.chatId == null ? null : String(context.chatId),
      senderId: context.senderId == null ? null : String(context.senderId),
      trustZone: String(context.trustZone || ''),
      argumentsText: redactArguments(String(call?.function?.arguments || '{}')),
    });
    return recordId;
  }

  complete(recordId, result) {
    appendFsynced(this.filePath, {
      version: 1,
      kind: 'completed',
      recordId: String(recordId),
      at: new Date().toISOString(),
      resultText: JSON.stringify(redactRecordValue(result)) ?? 'null',
    });
  }

  async lookup({ recordId, query, limit = 30, offset = 0 } = {}) {
    const wantedId = recordId == null ? '' : String(recordId);
    const needle = query == null ? '' : String(query).toLowerCase();
    const count = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 30)));
    const pending = new Map();
    const recent = [];
    let selected = null;
    let lineNumber = 0;
    // 原来一行坏了（多半是写到一半断电或进程被杀的最后一行）整个查询永久报错，
    // 以后所有收据都查不到。坏行跳过、记下行号，结果里照实说有几行读不出来。
    const damaged = [];
    let stream;
    try {
      stream = fs.createReadStream(this.filePath, { encoding: 'utf8' });
      for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
        lineNumber += 1;
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch (_) { damaged.push(lineNumber); continue; }
        if (event?.kind === 'started') {
          pending.set(event.recordId, event);
        } else if (event?.kind === 'completed') {
          const start = pending.get(event.recordId);
          if (!start) { damaged.push(lineNumber); continue; }
          pending.delete(event.recordId);
          const full = { ...start, resultText: event.resultText, completedAt: event.at, status: 'completed' };
          if (wantedId && full.recordId === wantedId) selected = full;
          if (!wantedId && (!needle || JSON.stringify(full).toLowerCase().includes(needle))) {
            recent.push(full);
            if (recent.length > count) recent.shift();
          }
        } else {
          damaged.push(lineNumber);
        }
      }
    } catch (error) {
      if (error.code === 'ENOENT') return { records: [], message: '还没有保存过工具执行结果' };
      throw error;
    } finally {
      stream?.destroy();
    }
    const damage = damaged.length ? { damagedLines: damaged.length,
      damageNote: `收据文件里有 ${damaged.length} 行读不出来（第 ${damaged.slice(0, 5).join('、')}${damaged.length > 5 ? ' 等' : ''} 行），已跳过；那几行对应的工具结果查不到，不能当成没执行过。` } : {};
    if (wantedId) {
      selected ||= pending.get(wantedId) || null;
      if (!selected) return { error: '没有找到这个工具收据 ID', ...damage };
      const detail = `[arguments]\n${selected.argumentsText}\n[result]\n${selected.resultText ?? '执行已开始，完成结果未记录；不能推断成功或失败。'}`;
      const start = Math.max(0, Math.trunc(Number(offset) || 0));
      const pageSize = 20000;
      return {
        recordId: selected.recordId,
        tool: selected.tool,
        at: selected.at,
        causalIds: selected.causalIds,
        status: selected.status || 'outcome-unknown',
        ...memoryWriteFields(selected),
        detail: detail.slice(start, start + pageSize),
        nextOffset: start + pageSize < detail.length ? start + pageSize : null,
        totalChars: detail.length,
        ...damage,
      };
    }
    for (const start of pending.values()) {
      if (needle && !JSON.stringify(start).toLowerCase().includes(needle)) continue;
      recent.push({ ...start, status: 'outcome-unknown' });
      if (recent.length > count) recent.shift();
    }
    recent.sort((left, right) => String(left.at).localeCompare(String(right.at)));
    return {
      records: recent.reverse().map((record) => ({
        recordId: record.recordId,
        at: record.at,
        tool: record.tool,
        causalIds: record.causalIds,
        status: record.status,
        ...memoryWriteFields(record),
        argumentsPreview: String(record.argumentsText || '').slice(0, 300),
        resultPreview: String(record.resultText || '').slice(0, 500),
      })),
      ...damage,
    };
  }
}

function buildLookupToolResultTool(ledger) {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'lookup_tool_result',
        description: '找回此前实际执行的工具命令、答案和原始输出。先不带参数列最近记录，再用 recordId 展开；只读，不会重做任务。',
        parameters: {
          type: 'object',
          properties: {
            recordId: { type: 'string', description: '要展开的工具收据 ID' },
            query: { type: 'string', description: '可选关键词，搜索历史命令和结果' },
            limit: { type: 'integer', description: '列表条数，1–50，默认 30' },
            offset: { type: 'integer', description: '展开长结果时从此字符偏移继续，默认 0' },
          },
          additionalProperties: false,
        },
      },
    },
    execute: async (args) => {
      try { return await ledger.lookup(args || {}); }
      catch (error) { return { error: `工具收据查询失败：${error.message}` }; }
    },
  };
}

module.exports = { ToolResultLedger, buildLookupToolResultTool, toolResultFileFor };
