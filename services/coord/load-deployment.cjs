// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

let companion;
try {
  companion = require.resolve('./deploy-profile.cjs');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
  throw new Error('协调服务缺少同目录的 deploy-profile.cjs，请选择档案后运行 deploy/install-profile 并一并安装伴随文件');
}
module.exports = require(companion);
