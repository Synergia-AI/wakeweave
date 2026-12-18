// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { captureArtifact } = require('./heartbeat-artifacts');
const { heartbeatBoundary } = require('../../core/turn/heartbeat-context');

// Original tools retain their permissions, text, overwrite behavior and errors.
// Registration is additive and never retries a successful foreground write.
// 心跳走 CLI：只导出 list_artifacts 的静态参数结构（给 agy 登记固定清单用），listTool 用同一份（行为不变）。
function listArtifactsSchema() {
  return { name: 'list_artifacts',
    description: '分页找已经成功登记的作品原稿引用；含心跳及真实前台read/write文件，不接受任意路径。不表示已投递。',
    parameters: { type: 'object', properties: { beforeSeq: { type: 'integer' }, limit: { type: 'integer' } }, additionalProperties: false } };
}

function createArtifactRegistry({ store, clock = Date.now, validateName = () => {} }) {
  function decorateTool(tool, turnId) {
    const name = tool.definition.function.name;
    if (!['read_file', 'write_file', 'write_diary'].includes(name)) return tool;
    let calls = 0;
    return { ...tool, definition: { ...tool.definition, function: { ...tool.definition.function,
      description: `${tool.definition.function.description} 成功登记文件时另返回冻结原稿artifactRef，可用于send_to_chat附件。` } },
    execute: async (args, context) => {
      const result = await tool.execute(args, context);
      if (!result || result.error || name === 'read_file' && typeof result.content !== 'string'
          || name !== 'read_file' && result.success !== true) return result;
      try {
        const file = name === 'read_file' ? fs.realpathSync(String(args.path)) : result.path;
        const expectedBytes = Buffer.from(name === 'read_file' ? result.content : String(args.content || ''));
        const artifactRef = `artifact:${turnId}:${createHash('sha256').update(JSON.stringify({ name, file,
          hash: createHash('sha256').update(expectedBytes).digest('hex'), call: ++calls })).digest('hex')}`;
        const prior = store.get(`${artifactRef}:result`);
        const manifest = prior?.payload.manifest || captureArtifact({ store, artifactRef, file, runId: turnId,
          mode: name === 'read_file' ? 'read' : 'replace', expectedBytes });
        if (!prior) store.append('artifact_result', { effectId: artifactRef, status: 'acked', originatingTool: name,
          manifest }, { id: `${artifactRef}:result`, at: clock() });
        return { ...result, artifactRef, artifactBytes: manifest.bytes, artifactSha256: manifest.sha256 };
      } catch (_) {
        // A saved diary remains saved even if freezing its delivery copy failed.
        // Do not label the original mutation failed and invite an unsafe retry.
        return { ...result, artifactRegistration: { status: 'unavailable', code: 'artifact_registration_failed' } };
      }
    } };
  }
  function listTool() {
    return { definition: { type: 'function', function: listArtifactsSchema() },
    execute: async ({ beforeSeq = Number.MAX_SAFE_INTEGER, limit = 30 } = {}, context) => {
      heartbeatBoundary(context);
      if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        return { error: 'artifact_page_invalid' };
      }
      if (store.available === false) return { error: 'heartbeat_journal_requires_reopen' };
      const records = store.entries({ types: ['artifact_result'] }).filter(row => row.payload.status === 'acked'
        && row.seq < beforeSeq).sort((a, b) => b.seq - a.seq);
      const page = records.slice(0, limit);
      const items = [], unavailable = [];
      for (const row of page) {
        const m = row.payload.manifest;
        try {
          const fileName = path.basename(m.path); validateName(fileName);
          items.push({ artifactRef: m.artifactRef, fileName, bytes: m.bytes, sha256: m.sha256,
            registeredAt: row.at, sourceTurnId: m.runId, originatingTool: row.payload.originatingTool ?? 'heartbeat_write' });
        } catch (_) { unavailable.push({ seq: row.seq, status: 'metadata_unavailable' }); }
      }
      return { items, unavailable, nextBeforeSeq: records.length > page.length ? page.at(-1).seq : null,
        note: '登记不等于送达；发送或下载时会再核对冻结字节与凭据。' };
    } };
  }
  return { decorateTool, listTool };
}

module.exports = { createArtifactRegistry, listArtifactsSchema };
