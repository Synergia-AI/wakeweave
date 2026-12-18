#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { parseArgs } = require('node:util');
const { collectBackfill } = require('../../../providers/agy/switch-journal/backfill.js');
const { createSwitchJournal, journalPath } = require('../../../providers/agy/switch-journal/store.js');

async function main(args) {
  const { values } = parseArgs({ args, options: {
    dir: { type: 'string' }, write: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('用法：node apps/scripts/agy/backfill-switch-journal.cjs --dir <离线日志副本目录> [--write]');
    return;
  }
  if (!values.dir) throw new Error('请通过 --dir 指定离线日志副本目录');
  // 显式选档时沿用部署装配。独立演练使用中性默认文件名。
  const { environmentValue } = require('../../../core/config/deployment-environment.cjs');
  if (environmentValue('AGENT_DEPLOY_PROFILE')) {
    require('../../shared/install-agent-deploy-profile.js');
  }
  const events = await collectBackfill(values.dir);
  if (values.write) {
    const written = createSwitchJournal({ file: journalPath(values.dir) }).backfill(events);
    console.log(JSON.stringify({ written }));
  } else {
    for (const event of events) console.log(JSON.stringify(event));
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof SyntaxError ? '号池快照不是合法 JSON' : (error.code || error.message));
  process.exitCode = 1;
});
