// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { errno } = require('node:os').constants;
const codes = new Set([...Object.keys(errno), 'EAI_AGAIN', 'ENOTFOUND', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ERR_INVALID_URL', 'ERR_STREAM_DESTROYED']);
const names = new Set(['AbortError', 'TimeoutError', 'SyntaxError', 'TypeError', 'RangeError']);
const local = new Set([
  '当前引擎不支持分车道切换', '当前引擎不支持切主回复后端', '当前引擎不支持换 agy 模型',
  '主模型不能为空', 'heartbeat_management_acl_rejected',
  'cursor 必须是正整数', 'contentSha256 不匹配', 'summaryHistoryCoverageSha256 不匹配',
  'experience_source_invalid', 'experience_drive_invalid', 'experience_text_invalid', 'experience_lists_invalid',
  'experience_delta_invalid', 'experience_thought_invalid', 'experience_invalid',
  '额度读数没开（agyMain.accounts.usage.enabled）', '当前引擎不支持查额度',
  '没有启用号池（agyMain.accounts）', '观察账尾行未核清，需要人工保全原件并核对高水位与交接目录',
  '旧检查点仍在，观察账缺席', '高水位文件格式无效', '通知账代档无效', '原通知账代缺失',
  '原通知账代已变化', '原通知账代缺失或已变化', '同批原请求编号不一致，保留待核对',
  '通知待交接档无效', '通知待交接档无法解码', '无效的通知检查点', '观察账尾行不完整',
  '同内容正式档已存在，隔离不同 inode 的暂存副本', '暂存路径或字节已变化', '暂存路径非常规文件']);

// 只有管理门能产生本地拒绝。外部异常即使文案相同也不映射到控制台的 403。
const ownerDenied = '会话管理请求未通过 owner ACL';
class OwnerAclError extends Error {
  constructor() { super(ownerDenied); }
}

// 仅传递封闭类别。解析器、远端响应、URL、嵌套 cause 和堆栈都可能携带原文。
function diagnosticError(error) {
  if (error instanceof OwnerAclError) return ownerDenied;
  if (error?.code === 'AGY_WINDOW_COMPACTED') return '它自己把这扇窗压缩了';
  if (error?.code === 'CARD_WRITER_OFFLINE') return '写手不在线';
  if (error?.code === 'SOL_CARD_FAILED') return '写卡失败，已收到失败回包';
  const message = error?.message;
  if (local.has(message)) return message;
  if (typeof message === 'string' && /^backendMode=(?:agy|acp-diagnostic) (?:没有可写的历史|无法提供群聊 no-tools 硬隔离，已 fail-closed)$/u.test(message)) return message;
  if (typeof message === 'string' && (/^memory worker attempt budget exhausted \(\d+\)$/u.test(message)
      || /^文件中继本地结算已领取 \d+ 次，中止后保留请求、回包和检查点$/u.test(message))) return message;
  if (typeof message === 'string' && (/^引擎请求超过 \d{1,12} 字节$/u.test(message)
      || /^station=[a-zA-Z0-9_-]{1,64} kind=(?:auth|quota|rate_limited|upstream|request_rejected|bad_response) status=(?:unknown|[1-5]\d\d) request=(?:event-\d+|[a-f0-9-]{36})$/u.test(message))) return message;
  if (typeof error?.message === 'string' && error.message.startsWith('原请求结果未知，需保留待核对：')) {
    return '原请求结果未知，需保留待核对：已冻结';
  }
  if (typeof message === 'string' && /\bmessage to be replied not found\b/i.test(message)) {
    return 'Telegram sendMessage: message to be replied not found';
  }
  if (error?.capacityCategory === 'provider_quota') return 'quota exceeded';
  if (error?.capacityCategory === 'provider_balance') return 'insufficient balance';
  if (error?.capacityCategory === 'provider_unavailable') return 'no available provider';
  const values = new Set();
  const queue = [error];
  for (let n = 0; n < 16 && queue.length; n++) {
    const value = queue.shift();
    if (!value || typeof value !== 'object') continue;
    if (codes.has(value.code)) values.add(value.code);
    if (Number.isInteger(value.status) && value.status >= 100 && value.status < 600) values.add('HTTP ' + value.status);
    if (value.cause) queue.push(value.cause);
    if (Array.isArray(value.errors)) queue.push(...value.errors.slice(0, 16));
  }
  return [...values].join(',') || (names.has(error?.name) ? error.name : '操作失败');
}

module.exports = { diagnosticError, OwnerAclError };
