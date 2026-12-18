// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { codeRoot } = require('../../core/config/deploy-root.js');
const { lockName } = require('../../apps/scripts/export/agent-public-lock.cjs');
const { analyze, treeMapText } = require('../../apps/scripts/refactor/dep-graph.cjs');
const { moduleOfPath } = require('../../apps/scripts/refactor/module-of-dir.cjs');

const root = codeRoot();
const guide = 'docs/guide';
const pages = ['architecture.md', 'architecture.en.md'].map(name => path.join(guide, name));
const deploymentTable = /^<!-- deployment-paths -->\r?\n(?:\|[^\n]*\n)+/mu;
const fencedCode = /^```([^\r\n]*)\r?\n([\s\S]*?)^```[ \t]*$/gmu;
const pathToken = /(?<=[\s"]|^)(?:[\w.-]+\/)+(?:[\w.-]+)?(?=[\s"]|$)/gu;
const localLink = /\]\(([^\s)#]+)(?:#[^)]*)?\)/gu;

function diagramBlocks(markdown) {
  return [...markdown.matchAll(fencedCode)].filter(match => match[1] === 'mermaid').map(match => match[2]);
}

function structure(markdown) {
  const prose = markdown.replace(fencedCode, '');
  return {
    headings: [...prose.matchAll(/^(#{1,6})[ \t]+\S/gmu)].map(match => match[1].length),
    diagrams: diagramBlocks(markdown).map(diagram => diagram.trimStart().split(/\s/u)[0]),
  };
}

function references(page, markdown) {
  // 这一表的首列是部署生成物。其余列和章节仍核对仓库引用。
  const prose = markdown.replace(fencedCode, '').replace(deploymentTable, table =>
    table.replace(/^\|[^|]*\|/gmu, '|'));
  const links = [...prose.matchAll(localLink)]
    .map(match => match[1]).filter(target => !/^(?:[a-z][\w+.-]*:|\/)/iu.test(target))
    .map(target => path.posix.join(path.posix.dirname(page), decodeURIComponent(target)));
  const code = [...prose.matchAll(/`([^`\n]+)`/gu)].map(match => match[1]).filter(value =>
    /^(?:[\w.-]+\/)+(?:[\w.-]+)?$/u.test(value) || /^[\w-]+\.[\w.()-]+$/u.test(value));
  const diagramPaths = diagramBlocks(markdown).flatMap(diagram =>
    [...diagram.replaceAll('<br/>', ' ').matchAll(pathToken)].map(match => match[0]));
  return [...new Set([...links, ...code, ...diagramPaths])].sort();
}

function missingReferences(page, markdown) {
  return references(page, markdown).filter(target => {
    const absolute = path.resolve(root, target);
    const stat = fs.statSync(absolute, { throwIfNoEntry: false });
    return !absolute.startsWith(root + path.sep) || !stat
      || (target.endsWith('/') ? !stat.isDirectory() : !(stat.isFile() || stat.isDirectory()));
  });
}

function documentedModules(diagram) {
  const modules = [];
  for (const line of diagram.split('\n')) {
    const node = /^\s*(?:subgraph )?(\w+)\["([^"]+)"\]\s*$/u.exec(line);
    if (!node) continue;
    const paths = [...node[2].matchAll(pathToken)].map(match => match[0]);
    assert.ok(paths.length, '模块标签须给出仓库目录：' + line.trim());
    for (const directory of paths.filter(value => /^[\w-]+\/$/u.test(value))) {
      assert.equal(node[1] + '/', directory, '顶层模块标识须与目录一致');
      modules.push(directory.slice(0, -1));
    }
  }
  return modules.sort();
}

function analyzedModules() {
  // 发布快照没有 Git 历史，锁列出的文件就是分析输入。
  const lockFile = path.join(root, lockName);
  const mapText = fs.existsSync(lockFile)
    ? JSON.parse(fs.readFileSync(lockFile, 'utf8')).files
      .map(({ path: file }) => [file, file, moduleOfPath(file)].join('\t')).join('\n')
    : treeMapText(root);
  const result = analyze({ root, mapText });
  assert.deepEqual(result.problems, []);
  const names = result.degree.map(({ module }) => module.split('/')[0]);
  // 根路径是分类兜底。legacy 是未随发布收录的旧树。
  return [...new Set(names)].filter(name => name !== '(root)' && name !== 'legacy').sort();
}

const [zh, en] = pages.map(page => fs.readFileSync(path.join(root, page), 'utf8'));

test('架构页的链接、正文与 Mermaid 路径存在', () => {
  for (const [index, markdown] of [zh, en].entries()) {
    assert.deepEqual(missingReferences(pages[index], markdown), [], pages[index]);
  }
});

test('两份模块图都与依赖分析器的公开顶层模块集合一致', () => {
  const expected = analyzedModules();
  for (const [index, markdown] of [zh, en].entries()) {
    assert.deepEqual(documentedModules(diagramBlocks(markdown)[0]), expected, pages[index]);
  }
});

test('中英架构的章节层级、图数量与类型一致', () => {
  assert.deepEqual(structure(en), structure(zh));
  assert.deepEqual(structure(zh).diagrams, ['flowchart', 'sequenceDiagram', 'flowchart']);
});

test('架构校验发现路径错误、模块缺失或新增、章节和图缺失', () => {
  const wrongPath = zh.replace('core/durable/durable-inbox.js', 'core/durable/missing-file.js');
  assert.deepEqual(missingReferences(pages[0], wrongPath), ['core/durable/missing-file.js']);
  const diagram = diagramBlocks(zh)[0];
  const modules = documentedModules(diagram);
  assert.deepEqual(documentedModules(diagram.replace(/^\s*shared\["[^"]+"\]/mu, '')),
    modules.filter(module => module !== 'shared'));
  assert.deepEqual(documentedModules(diagram + '\n    extra["附加模块 · extra/"]'),
    [...modules, 'extra'].sort());
  assert.notDeepEqual(structure(en.replace(/^## Modules\r?\n/mu, '')), structure(zh));
  assert.notDeepEqual(structure(en.replace(fencedCode, '')), structure(zh));
});
