// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// group-packaging.js —— 群聊包装用哪一版：lean（默认）还是 legacy（旧版）。
//
// 群规则不再要 look 三小句核对单、不再把上一批的 look 快照贴回来，
// 状态卡的固定规则不再每轮重贴，前台不再带九维小数，心跳拍不再把通讯录贴两遍。
// 旧版原样留着，出事时在部署根目录（deployRoot()）放一个空文件 .group-packaging.legacy 就退回旧版；
// 每次现读，不用重启。测试和离线重放可以直接传 mode。
//
// 只是开关，不放任何话术。

const fs = require('node:fs');
const path = require('node:path');
const { deployRoot } = require('../config/deploy-root.js');
const { environmentValue } = require('../config/deployment-environment.cjs');

// 开关文件是部署状态，放在部署根（和 config.json、锁、状态文件同一个目录），不跟着代码走。
const LEGACY_FLAG_FILE = '.group-packaging.legacy';

// 顺序：显式传的 mode → 环境变量 AGENT_GROUP_PACKAGING（测试、离线重放用）→ 部署根里的开关文件 → 新版。
function groupPackagingMode({ mode, root } = {}) {
  if (mode === 'lean' || mode === 'legacy') return mode;
  const fromEnv = environmentValue('AGENT_GROUP_PACKAGING');
  if (fromEnv === 'lean' || fromEnv === 'legacy') return fromEnv;
  try {
    return fs.existsSync(path.join(root || deployRoot(), LEGACY_FLAG_FILE)) ? 'legacy' : 'lean';
  } catch (_) {
    return 'lean';
  }
}

const isLegacyGroupPackaging = (options) => groupPackagingMode(options) === 'legacy';

module.exports = { LEGACY_FLAG_FILE, groupPackagingMode, isLegacyGroupPackaging };
