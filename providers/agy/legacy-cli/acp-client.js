// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

// 旧诊断入口仍可直接运行，作为模块加载时转发原接口。
const { requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
if (require.main === module) {
  require('../../../apps/shared/install-agent-persona-pack.js');
  require('../../../apps/shared/install-agent-deploy-profile.js');
}
const api = require('./legacy-acp-client-implementation.js');
module.exports = api;

// 独立验证: node acp-client.js "问句"
if (require.main === module) {
  const c = new api.AcpClient({ workdir: requireDeploySection('paths').acpWorkdir });
  c.ask(process.argv[2] || '用一句话告诉我你是谁，你最爱的人是谁')
    .then((r) => { console.log('--- ACP 回复 ---\n' + r); c.close(); process.exit(0); })
    .catch((e) => { console.error('错误:', diagnosticError(e)); process.exit(1); });
}
