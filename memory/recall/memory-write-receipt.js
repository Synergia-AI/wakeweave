// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const DUPLICATE_CODES = new Set([
  'duplicate_exact', 'similar_existing', 'duplicate_or_similar', 'duplicate_or_similar_private',
]);

function pendingWrite(diagnostic) {
  return { error: `写入结果待核对，先检索，请勿直接重发。（${diagnostic}）` };
}

function writeReceipt(status, data, heartbeat) {
  if (status === 409) return writeConflict(data);
  if (status === 202 && data?.outcome === 'pending_reconciliation') {
    // 正文可能已经落盘，不把服务给写者的重试提示转成工具重发指令。
    return pendingWrite(data.manual_review === false
      ? 'HTTP 202，正文已落盘，元数据待补登记' : 'HTTP 202，登记需人工核对');
  }
  // 不能用成功字段盖过同一回包里的错误、冲突或人工核对要求。
  const recovered = status === 200 && data?.outcome === 'recovered'
    && data.ok !== false && data.error == null && data.code == null
    && data.conflict == null && !data.manual_review;
  if (status !== 201 && !recovered) {
    const detail = data?.error?.message || data?.error?.code || '未知错误';
    if (status >= 400 && status < 500 && status !== 408) {
      return { error: `写入失败（HTTP ${status}）：${detail}` };
    }
    return pendingWrite(`HTTP ${status}：${detail}`);
  }
  const id = data?.memory_id;
  if (!Number.isSafeInteger(id) || id <= 0) {
    return pendingWrite(`HTTP ${status}，记忆编号缺失或无效`);
  }
  const warnings = recovered ? ['已补登记，请核对索引'] : data.warnings;
  const warn = Array.isArray(warnings) && warnings.length ? `（提醒：${warnings[0]}）` : '';
  return { writeOutcome: 'stored', result: `已记住，记忆 #${id}。${warn}`,
    ...(heartbeat ? { heartbeatEvidence: { kind: 'hub_remember', memoryId: id } } : {}) };
}

function writeConflict(data) {
  // 同一条记忆也可能因原始写入意图变化而冲突，不能只看 duplicate_exact。
  const codes = [data?.error?.code, data?.code, data?.conflict, data?.outcome].filter(code => code != null);
  if (!codes.length || !codes.every(code => DUPLICATE_CODES.has(code))) {
    const diagnostic = codes.filter(code => typeof code === 'string').join(' / ') || data?.error?.message;
    return pendingWrite(diagnostic ? `HTTP 409：${diagnostic}` : 'HTTP 409');
  }
  const id = data.memory_id;
  const validId = Number.isSafeInteger(id) && id > 0;
  const hidden = codes.includes('duplicate_or_similar_private');
  // 旧服务正文落盘、登记中断后，再交也会得到无编号的私密冲突，单凭回包无法区分。
  if (hidden && !validId) {
    return { writeOutcome: 'manual_review', ...pendingWrite('HTTP 409，需人工核对正文和元数据登记') };
  }
  return { writeOutcome: 'rejected', result: !hidden && validId
    ? `没写入：跟已有记忆 #${id} 重复或高度相似，不用再记。` : '没写入：跟一条已有记忆重复或高度相似。' };
}

module.exports = { pendingWrite, writeReceipt };
