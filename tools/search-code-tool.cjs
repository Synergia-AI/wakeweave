// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');
/*
 * search-code-tool.cjs —— search_code：在本部署的代码树里全文搜索（只读）
 *
 * 复用记忆检索的子进程协议，代码检索使用独立的根目录和队列。
 * 不并进 search_memory（那个开进了内部群，代码混进去会污染记忆搜索结果）。只在主人的私聊和终端的工具轮给，
 * 群聊、心跳不给（资格在 openrouter-client.js ask() 里判）。没配根目录就不注册。
 * 密钥类文件：搜索请求带 exclude 不让它进候选；结果再按路径形状过滤一遍；输出再按值脱敏。
 */
const fs = require('node:fs');
const path = require('node:path');
const { redactSensitiveText } = require('../safety/safety.cjs');
const { SECRET_FILE_GLOBS, SECRET_DIR_GLOBS, isSecretPath, isSecretShape, recordDenial } = require('./tool-policy.cjs');

function normalizeCodeRoots(value) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  const roots = [];
  for (const item of list) {
    if (typeof item !== 'string' || !path.isAbsolute(item)) continue;
    try {
      const real = fs.realpathSync(item);
      if (!fs.statSync(real).isDirectory() || isSecretPath(real)) continue;
      if (!roots.includes(real)) roots.push(real);
    } catch (_) { /* 不存在的根跳过 */ }
  }
  return roots;
}

const PATH_TOKEN = /^[\s"'#*-]*((?:\.{0,2}\/)?[^\s"':,=]+)/;

/** 结果里按路径形状再滤一遍：命中密钥类文件的标题行和它下面跟着的内容行都去掉 */
function filterSecretLines(text, root) {
  const out = [];
  let skipping = false;
  let removed = 0;
  for (const line of String(text).split('\n')) {
    const indented = /^\s/.test(line) || /^\d+[:-]/.test(line);
    const m = PATH_TOKEN.exec(line);
    const token = m ? m[1].replace(/[)\].]+$/, '') : '';
    const pathLike = token && (token.includes('/') || /\.[A-Za-z0-9]+$/.test(token) || token.startsWith('.'));
    const secret = pathLike && isSecretShape(path.resolve(root, token));
    if (!indented) skipping = Boolean(secret);
    if (secret || (indented && skipping)) { removed += 1; continue; }
    // 「Top files: a=3, b=2」这类汇总行：去掉里面的密钥类条目
    out.push(line.replace(/([^\s,=]+)=(\d+)/g, (whole, name) => (isSecretShape(path.resolve(root, name)) ? (removed += 1, '[已隐去]') : whole)));
  }
  return { text: out.join('\n'), removed };
}

function buildSearchCodeTool(entries, { policy = null } = {}) {
  const roots = entries.map((entry) => entry.root);
  const exclude = [...SECRET_FILE_GLOBS, ...SECRET_DIR_GLOBS];
  const unsupportedExclude = new WeakSet();
  return {
    definition: {
      type: 'function',
      function: {
        name: 'search_code',
        description: `在${runtimeName('workspaceQualifier')}代码树里全文搜索（只读，不是记忆搜索）。可搜的根：${roots.join('、')}。`
          + 'pattern 是正则（literal=true 按原文）；命中多时先给「哪些文件命中」的地图和 cursor，要原文就带 cursor 加 paths，'
          + '或 mode="inspect" 加 matchIndices 再调一次，cursor 逐字照抄。.env、私钥、token/凭据这类密钥文件不在结果里。',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: '正则表达式；带 cursor 续取时可省略' },
            ...(roots.length > 1 ? { root: { type: 'string', enum: roots, description: `在哪棵树里搜，缺省 ${roots[0]}` } } : {}),
            path: { type: 'string', description: '限定子目录或文件（相对根）' },
            glob: { type: 'string', description: '只搜这类文件，例如 *.js' },
            literal: { type: 'boolean', description: 'true=按原文匹配' },
            mode: { type: 'string', enum: ['auto', 'summary', 'matches', 'inspect'], description: '省略=auto；summary=只要地图；matches=逐条命中行；inspect=展开命中（配 cursor+matchIndices）' },
            limit: { type: 'number', description: '结果条数上限（可选，最多 100）' },
            cursor: { type: 'string', description: '照抄上一次 search_code 结果里的游标' },
            paths: { type: 'array', items: { type: 'string' }, description: '配 cursor：只取这几个文件的命中行' },
            matchIndices: { type: 'array', items: { type: 'number' }, description: '配 cursor+mode=inspect：要展开的命中编号，一次至多 5 个' },
          },
        },
      },
    },
    async execute(args = {}, requestContext = null) {
      const pattern = String(args?.pattern || '').trim();
      const cursor = String(args?.cursor || '').trim();
      if (!pattern && !cursor) return { error: '首次搜索需要 pattern；续取需要 cursor' };
      let entry;
      if (cursor) {
        entry = entries.find((candidate) => candidate.client.authorizedCursors?.has(cursor));
        if (!entry) return { error: 'cursor 只能逐字照抄这次 search_code 结果里给的；没有就去掉 cursor，用 pattern 重新搜。' };
      } else if (args?.root) {
        let wanted = String(args.root);
        try { wanted = fs.realpathSync(wanted); } catch (_) { /* 照原样比 */ }
        entry = entries.find((candidate) => candidate.root === wanted);
        if (!entry) return { error: `root 只能是：${roots.join('、')}` };
      } else entry = entries[0];
      const wantedPaths = [args?.path, ...(Array.isArray(args?.paths) ? args.paths : [])].filter((p) => typeof p === 'string' && p);
      for (const p of wantedPaths) {
        if (isSecretPath(path.resolve(entry.root, p))) {
          const reason = `${p} 是密钥类文件或目录，不搜`;
          if (policy) recordDenial(policy, { tool: 'search_code', rule: 'secret-read', reason, subject: p, context: requestContext });
          return { error: `没执行：${reason}。`, blocked: true, rule: 'secret-read' };
        }
      }
      const request = cursor ? { cursor } : { pattern, scope: 'strict' };
      if (args?.path) request.path = String(args.path);
      if (typeof args?.glob === 'string' && args.glob.trim()) request.glob = args.glob.trim();
      if (args?.literal === true) request.literal = true;
      if (args?.mode && ['auto', 'summary', 'matches', 'inspect'].includes(String(args.mode))) request.mode = String(args.mode);
      if (Number(args?.limit) > 0) request.limit = Math.min(100, Number(args.limit));
      if (Array.isArray(args?.paths) && args.paths.length) request.paths = args.paths.map(String).slice(0, 20);
      if (Array.isArray(args?.matchIndices) && args.matchIndices.length) {
        request.matchIndices = args.matchIndices.map(Number).filter(Number.isInteger).slice(0, 5);
      }
      if (!cursor && !unsupportedExclude.has(entry.client)) request.exclude = exclude;
      try {
        let result = await entry.client.search(request);
        if (result.isError && request.exclude && /exclude/i.test(result.text)) {
          // 老版本搜索程序不认 exclude：去掉再搜，靠下面的结果过滤兜底
          unsupportedExclude.add(entry.client);
          delete request.exclude;
          result = await entry.client.search(request);
        }
        if (result.isError) return { error: redactSensitiveText(String(result.text).slice(0, 2000)) };
        const filtered = filterSecretLines(result.text, entry.root);
        return {
          root: entry.root,
          result: redactSensitiveText(filtered.text),
          ...(filtered.removed ? { note: `有 ${filtered.removed} 行因为指向密钥类文件被隐去` } : {}),
        };
      } catch (error) {
        return { error: `代码搜索暂时不可用：${redactSensitiveText(error.message)}` };
      }
    },
  };
}

module.exports = { buildSearchCodeTool, normalizeCodeRoots, filterSecretLines };
