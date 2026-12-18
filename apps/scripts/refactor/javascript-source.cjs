// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { compileFunction } = require('node:vm');

const JS_FILE = /\.(?:cjs|mjs|js)$/i;
let acorn;

function parser() {
  if (acorn) return acorn;
  // 用 Node 自带的 Acorn，避免离线工具需要安装依赖。内嵌入口变化时显式失败。
  const source = process.binding('natives')['internal/deps/acorn/acorn/dist/acorn'];
  if (!source) throw new Error('当前 Node 缺少内嵌 Acorn，无法核对 JavaScript');
  const bundled = { exports: {} };
  compileFunction(source, ['exports', 'module'])(bundled.exports, bundled);
  acorn = bundled.exports;
  return acorn;
}

function analyzeJavaScript(source, file, { locations = false } = {}) {
  const acorn = parser();
  const sourceTypes = file.endsWith('.mjs') ? ['module']
    : file.endsWith('.cjs') ? ['commonjs'] : ['commonjs', 'module'];
  for (const sourceType of sourceTypes) {
    const comments = [];
    const tokens = [];
    try {
      const ast = acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: sourceType === 'commonjs',
        locations,
        onComment: (_block, _text, start, end) => comments.push({ start, end }),
        onToken: (token) => tokens.push(token),
      });
      const hashbang = comments[0]?.start === 0 && source.startsWith('#!');
      return { ast, comments: hashbang ? comments.slice(1) : comments, tokens };
    } catch (error) {
      if (sourceType === sourceTypes.at(-1)) {
        // 解析错误只传位置，避免 Acorn 的错误原文带出输入。
        throw new Error(`JavaScript 解析失败（${error.loc?.line ?? '?'}:${error.loc?.column ?? '?'}）`);
      }
    }
  }
}

module.exports = { analyzeJavaScript, JS_FILE };
