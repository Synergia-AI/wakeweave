// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readLocale() {
  const root = process.env.AGENT_DEPLOY_ROOT;
  if (root) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(root, 'console', 'preferences.json'), 'utf8'))?.locale === 'en') return 'en';
    } catch {
      // 未完成安装的示例仍可用默认中文启动。
    }
  }
  return 'zh-CN';
}

const locale = readLocale();
let ui;

// 虚构陪伴角色示例。部署时请换成你自己的人格包。
const sections = Object.freeze({
  names: () => require('./names.js'),
  ui: () => ui ??= require('./ui.js')(locale),
  dm: () => require('./dm.js'),
  group: () => require('./group.js'),
  agy: () => require('./agy.js'),
  heartbeat: () => require('./heartbeat.js'),
  'heartbeat-burst': () => require('./heartbeat-burst-prompts.js'),
  memory: () => require('./memory.js'),
  status: () => require('./status-prompts.js'),
});
const examplePersonaTopics = Object.freeze(Object.keys(sections));

const examplePersonaPack = Object.freeze({
  section(name) {
    if (!Object.hasOwn(sections, name)) throw new RangeError(`人格包没有主题：${name}`);
    return sections[name]();
  },
});

module.exports = { personaPack: examplePersonaPack, examplePersonaTopics };
