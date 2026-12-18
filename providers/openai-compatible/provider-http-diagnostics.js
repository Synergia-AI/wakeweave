// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const { installedDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { randomUUID } = require('node:crypto');

const { startPublicDiagnosticRetention, writePublicDiagnostic } = require('./public-provider-diagnostics.js');
const responseDetails = new WeakMap();

const configuredDumpDir = environmentValue('AGENT_DUMP_400_DIR');
if (configuredDumpDir && installedDeployProfile()) {
  startPublicDiagnosticRetention(configuredDumpDir);
}

function responseKind(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'upstream';
  if (status >= 400) return 'request_rejected';
  return 'bad_response';
}

// 在上游错误离开适配器前生成可记录的错误。重试和额度分类通过私有表读取原始诊断。
function providerResponseError({ station, status, message, providerCode, requestId, attachStatus = true }) {
  const id = typeof station === 'string' && /^[a-z0-9_-]{1,64}$/i.test(station) ? station : 'unknown';
  const http = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'unknown';
  const trace = /^event-\d+$/.test(requestId) ? requestId : randomUUID();
  const error = new Error(`station=${id} kind=${responseKind(status)} status=${http} request=${trace}`);
  if (attachStatus && status !== undefined) error.status = status;
  const { providerCapacityCategory } = require('../../core/contracts/provider-capacity.cjs');
  const category = providerCapacityCategory({ message });
  if (category) error.capacityCategory = category;
  responseDetails.set(error, { message, providerCode });
  return error;
}

function providerFailureDetails(error) {
  return responseDetails.get(error) ?? { message: error?.message, providerCode: error?.providerCode };
}

function providerOutcomeCode(status) {
  return status;
}

// 旧部署的原文开关也不能让请求、响应或头字段进入排障文件。
function dumpRejectedRequest(tag, status, bodyText, response) {
  const dir = environmentValue('AGENT_DUMP_400_DIR');
  if (!dir || !Number.isInteger(status) || status < 400 || status >= 500) return;
  try { writePublicDiagnostic(dir, tag, status, bodyText, response); }
  catch (_) { /* 排障失败不能影响主路径 */ }
}

// 仅供私有额度及重试分类使用，不直接对外输出。
function providerErrorText(status, data, raw = '') {
  const message = String(data?.error?.message || '').trim();
  if (message) return message;
  const body = data !== null && data !== undefined ? JSON.stringify(data) : String(raw || '');
  const shown = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return shown ? `HTTP ${status}：${shown}` : `HTTP ${status}`;
}

module.exports = { dumpRejectedRequest, providerErrorText, providerResponseError, providerFailureDetails, providerOutcomeCode };
