// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/**
 * 为一份历史按需创建折叠组件。options 的 getter 保留运行时设置和回调的接收者，
 * effects 是历史仓库提供的操作。工厂同步返回独立实例，组件内部的异步操作由调用方照常等待。
 *
 * @typedef {object} FoldPort
 * @property {(options: object, effects: object) => object} createArchive 摘要、原物区、溢出和折叠日志的归档
 * @property {(options: object, effects: object) => object} createCycle 折叠计划、执行、提交查询和轮次恢复
 * @property {(options: object, effects: object) => object} createReview 核验、补验和纠正
 * @property {(options: object, effects: object) => object} createSummary 提示、摘要和校对
 */

const FOLD_PORT_METHODS = Object.freeze(['createArchive', 'createCycle', 'createReview', 'createSummary']);

/** 缺工厂就抛 TypeError，齐了原样返回。 */
function assertFoldPort(port) {
  if (!port || typeof port !== 'object') throw new TypeError('FoldPort 必须是对象');
  const missing = FOLD_PORT_METHODS.filter((name) => typeof port[name] !== 'function');
  if (missing.length) throw new TypeError(`FoldPort 缺方法：${missing.join('、')}`);
  return port;
}

module.exports = { FOLD_PORT_METHODS, assertFoldPort };
