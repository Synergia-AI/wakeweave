// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const PERSONA_PACK_METHODS = Object.freeze(['section']);

/**
 * 人格入口模块须以具名属性 `personaPack` 导出此对象，例如
 * `module.exports = { personaPack }`。装包器只读取该属性。
 *
 * @typedef {object} PersonaPack
 * @property {(name: string) => Readonly<Record<string, string | function>>} section
 *   按主题返回原样文字与纯模板函数。主题不存在时抛 RangeError。
 *   每个主题的字段由该主题的调用方约定，不读取文件或执行工具。
 */

/** 检查接口形状，返回传入的包。 */
function assertPersonaPack(pack) {
  if (!pack || typeof pack !== 'object') throw new TypeError('PersonaPack 必须是对象');
  const missing = PERSONA_PACK_METHODS.filter(name => typeof pack[name] !== 'function');
  if (missing.length) throw new TypeError(`PersonaPack 缺方法：${missing.join('、')}`);
  return pack;
}

let selected = null;

/** 入口在加载提示词组装模块前选定人格包。再次装配同一个包时保持幂等。 */
function installPersonaPack(pack) {
  assertPersonaPack(pack);
  if (selected && selected !== pack) throw new Error('当前进程已选定人格包');
  selected = pack;
  return selected;
}

function installedPersonaPack() {
  return selected;
}

/** 核心组装只取入口已经装配的人格主题。 */
function requirePersonaSection(name) {
  const pack = installedPersonaPack();
  if (!pack) throw new Error(`提示词入口未装配人格包：${name}`);
  return pack.section(name);
}

module.exports = { PERSONA_PACK_METHODS, assertPersonaPack, installPersonaPack, installedPersonaPack, requirePersonaSection };
