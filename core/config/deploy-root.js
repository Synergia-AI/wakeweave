// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('./deployment-environment.cjs');

// deploy-root.js —— 「东西放在哪」只在这里回答一次。四个概念，各管各的：
//
//   部署根 deployRoot()   配置（config.json）、.env*、socket、锁、状态 jsonl、日志、附件缓存所在的目录。
// 显式部署根环境变量有值时优先，相对路径按进程 cwd 解析。
// 缺省等于代码根，兼容平铺部署和直接加载模块的测试。
//                         得到的都是今天那个目录。
//   代码根 codeRoot()     仓库根：入口薄壳、资料文件、按路径拉起的代码文件都从这里找。
//                         只由本文件相对仓库根的位置推出来（CODE_ROOT_FROM_HERE），不看任何调用方的 __dirname。
//   资料   resourcePath() 和代码一起发布、运行时按文件读的资料（人物表、冲击表、交接草稿、说明书……）。
//                         不是部署状态：跟着代码走，不跟着部署根走。
// 共享模块 sharedPath() 按显式配置、工作区布局、仓库自带副本的顺序选择。
//
// 为什么集中：文件按 module-map.tsv 搬进子目录后，模块自己的 __dirname 不再是项目根；
// 继续拿 __dirname 拼状态路径不会报错，只会在新位置悄悄建出一套空的状态文件。
// 搬家时要改的只有下面两张表和 CODE_ROOT_FROM_HERE 这一个常量。

const path = require('node:path');
const fs = require('node:fs');

const DEPLOY_ROOT_ENV = 'AGENT_DEPLOY_ROOT';
const SHARED_ROOT_ENV = 'AGENT_SHARED_ROOT';

// 本文件所在目录到代码根的相对路径（本文件在 core/config/，所以是 '../..'）。
const CODE_ROOT_FROM_HERE = '../..';

// 资料文件：名字 → 相对代码根的位置。资料搬家（跟着读它的代码走，或集中进一个资料目录）只改这里的值。
const RESOURCES = Object.freeze({
  'family-roster.md': 'persona/family-roster.md',
  'heartbeat-impulse-table.json': 'heartbeat/policy/heartbeat-impulse-table.json',
  'heartbeat-roster.json': 'heartbeat/policy/heartbeat-roster.json',
  'HANDOVER_SUMMARY_DRAFT.md': 'persona/handover/HANDOVER_SUMMARY_DRAFT.md',
  'HANDOVER_OPENROUTER_DRAFT.md': 'persona/handover/HANDOVER_OPENROUTER_DRAFT.md',
  'DRAWING_USAGE.md': 'tools/drawing/DRAWING_USAGE.md',
});

// 按路径交给别的进程去拉起的代码文件（不是 require 的依赖）：名字 → 相对代码根的位置。
const CODE_FILES = Object.freeze({
  'agy-tools-mcp-shim.cjs': 'providers/agy/tools/agy-tools-mcp-shim.cjs',
});

function codeRoot() {
  return path.resolve(__dirname, CODE_ROOT_FROM_HERE);
}

function deployRoot() {
  const configured = environmentValue(DEPLOY_ROOT_ENV);
  return configured ? path.resolve(configured) : codeRoot();
}

function deployPath(...parts) {
  return path.join(deployRoot(), ...parts);
}

function lookup(table, kind, name) {
  if (!Object.hasOwn(table, name)) throw new Error(`deploy-root：未登记的${kind} ${name}`);
  return path.join(codeRoot(), table[name]);
}

function resourcePath(name) {
  return lookup(RESOURCES, '资料文件', name);
}

function codeFile(name) {
  return lookup(CODE_FILES, '代码文件', name);
}

// 代码根往上两级是工作区根。部署侧通过共享目录链接提供仓库外模块。
function workspaceRoot(root = codeRoot()) {
  return path.resolve(root, '..', '..');
}

function workspaceSharedRoot(root) {
  return path.join(workspaceRoot(root), 'shared');
}

let selectedShared;
function sharedSelection() {
  if (selectedShared) return selectedShared;
  const configured = environmentValue(SHARED_ROOT_ENV);
  if (configured) return selectedShared = { root: path.resolve(configured), source: 'configured' };

  // 仅维护工作树（含私有映射清单）才隐式探测上级共享目录，防止公开安装命中仓库外目录。
  if (fs.existsSync(path.join(codeRoot(), 'shared/SOURCES.private.json'))) {
    const sibling = workspaceSharedRoot();
    // 工作区链接按其目标类型判断，后续加载仍保留原链接路径。
    if (fs.statSync(sibling, { throwIfNoEntry: false })?.isDirectory()) {
      return selectedShared = { root: sibling, source: 'workspace' };
    }
  }
  return selectedShared = { root: path.join(codeRoot(), 'shared'), source: 'bundled' };
}

// 旧的宿主目录只有这一项使用了部署专名。原名放在维护树的来源记录中。
const OWNER_CARE_KEY = 'owner-care/owner-care.cjs';
let ownerCareOriginal;
function privateOwnerCareOriginal() {
  if (ownerCareOriginal !== undefined) return ownerCareOriginal;
  let sources;
  try {
    sources = JSON.parse(fs.readFileSync(path.join(codeRoot(), 'shared/SOURCES.private.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    sources = [];
  }
  return ownerCareOriginal = sources.find(row => row.key === OWNER_CARE_KEY)?.original || null;
}

let bundledPaths;
function bundledSharedPaths(root) {
  if (bundledPaths) return bundledPaths;
  const rows = fs.readFileSync(path.join(root, 'MANIFEST.tsv'), 'utf8').split(/\r?\n/u);
  bundledPaths = new Map(rows.filter(row => row && !row.startsWith('#')).map(row => row.split('\t')));
  return bundledPaths;
}

function sharedPath(...parts) {
  const { root, source } = sharedSelection();
  const requested = path.join(...parts);
  if (parts.length) {
    if (source !== 'bundled') {
      const original = requested === OWNER_CARE_KEY ? privateOwnerCareOriginal() : null;
      return path.join(root, original || requested);
    }
    const bundled = bundledSharedPaths(root);
    const registered = bundled.get(requested)
      || (requested === privateOwnerCareOriginal() ? bundled.get(OWNER_CARE_KEY) : null);
    if (registered) return path.join(codeRoot(), registered);
    if (requested === 'coord' || requested.startsWith(`coord${path.sep}`)) {
      return path.join(codeRoot(), 'services', requested);
    }
  }
  return path.join(root, requested);
}

module.exports = {
  DEPLOY_ROOT_ENV, SHARED_ROOT_ENV, RESOURCES, CODE_FILES,
  deployRoot, deployPath, codeRoot, codeFile, resourcePath, workspaceRoot, workspaceSharedRoot, sharedSelection, sharedPath,
};
