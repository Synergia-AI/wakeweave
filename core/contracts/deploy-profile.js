// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fields = require('./deploy-profile-fields.js');

let selected = null;
let sections = null;

/**
 * 部署档案入口模块须以具名属性 `deployProfile` 导出主题对象。
 * 装档器只读取该属性。按字段取快照，使调用方看到固定的部署值。
 */
function installDeployProfile(profile) {
  if (selected === profile && sections) return selected;
  if (selected) throw new Error('当前进程已选定部署档案');
  if (!profile || typeof profile !== 'object') throw new TypeError('部署档案必须是对象');

  const validated = {};
  for (const [name, keys] of Object.entries(fields)) {
    const supplied = Object.hasOwn(profile, name) ? profile[name] : null;
    if (!supplied || typeof supplied !== 'object') throw new TypeError(`部署档案缺少主题：${name}`);
    const values = {};
    for (const key of keys) {
      const value = Object.hasOwn(supplied, key) ? supplied[key] : undefined;
      if (typeof value !== 'string' || !value) throw new TypeError(`部署档案缺少有效字段：${name}.${key}`);
      values[key] = value;
    }
    validated[name] = Object.freeze(values);
  }
  sections = Object.freeze(validated);
  selected = profile;
  return selected;
}

function installedDeployProfile() {
  return selected;
}

function requireDeploySection(name) {
  if (!sections) throw new Error(`入口未装配部署档案：${name}`);
  if (!Object.hasOwn(sections, name)) throw new RangeError(`部署档案缺少主题：${name}`);
  return sections[name];
}

module.exports = { installDeployProfile, installedDeployProfile, requireDeploySection };
