// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 这两个字段给修订工具提供数据清单。示例部署没有历史修订。
const noRepairs = Object.freeze([]);

module.exports = Object.freeze({
  memoryRepairReplacements: () => noRepairs,
  memoryRepairOverrides: () => noRepairs,
});
