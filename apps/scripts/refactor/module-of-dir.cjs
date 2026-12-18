// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// module-of-dir.cjs —— 搬家之后「模块 = 实际目录」：给一个仓库内的路径，按最长目录前缀判断它属于哪个模块。
// 模块名就是目录前缀（apps/bridge、channels/telegram、test/offline……），子目录归并进上一级模块；仓库根下的文件属于 (root)。
// 名单和归属表里的模块一一对应；归属表保留作历史记录，搬家前的「套归属表的虚拟图」和搬家后的「真实目录图」都按同一批模块名算。

const MODULE_DIRS = [
  'apps/bridge', 'apps/console', 'apps/engine', 'apps/scripts', 'apps/shared', 'apps/terminal', 'apps/workers',
  'channels/telegram', 'channels/terminal',
  'core/config', 'core/contracts', 'core/durable', 'core/history', 'core/session', 'core/text', 'core/time', 'core/transport', 'core/turn',
  'deploy', 'docs',
  'heartbeat/alarm', 'heartbeat/burst', 'heartbeat/controller', 'heartbeat/core', 'heartbeat/experience',
  'heartbeat/mind', 'heartbeat/policy', 'heartbeat/publication', 'heartbeat/round',
  'memory/cards', 'memory/context', 'memory/fold', 'memory/recall', 'memory/semantic', 'memory/worker',
  'persona',
  'providers/agy', 'providers/helpers', 'providers/openai-compatible', 'providers/routing',
  'safety', 'services', 'services/agy-helpers/accounts', 'services/agy-helpers/rewind',
  'services/agy-helpers/workspace-guard', 'services/console', 'services/coord', 'services/drawing-service',
  'shared', 'test/contracts', 'test/fixtures', 'test/helpers', 'test/offline', 'test/public', 'test/repair', 'test/smoke',
  'tools', 'tools/drawing',
];

const SORTED = [...MODULE_DIRS].sort((a, b) => b.length - a.length);
const COMPAT_ENTRY = 'providers/agy/legacy-cli/acp-client.js';

function moduleOfPath(file) {
  // 归档模块以 legacy 下的项目目录为边界。
  if (file.startsWith('legacy/')) return file.split('/', 2).join('/');
  // 旧路径保留独立诊断入口和导出转发，后端实现归 providers/agy。
  if (file === COMPAT_ENTRY) return 'apps/scripts';
  if (file.startsWith('shared/') && /\.test\.[cm]?js$/.test(file)) return 'test/offline';
  for (const dir of SORTED) if (file === dir || file.startsWith(`${dir}/`)) return dir;
  return '(root)';
}

module.exports = { MODULE_DIRS, moduleOfPath };
