// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { environmentValue } = require('../../../core/config/deployment-environment.cjs');
// 节拍器的读取器负责加载防刷屏额度。
//
// 配置支持每角色每群、角色默认和全局默认三个层次，用于限制连续机器人回复。
// 额度表由配置管理端维护，桥只读。
//
// 上限顺序（/flow 临时放宽在桥里先判断，不归这里管）：
//   表里这个人这个群的格子 → 这个人的默认 → 全体默认 → 读不到表就返回 null，桥按自己的老配置走。
// 0 = 不限（返回 Infinity）。格子没写 = 跟默认。表坏了、字段不认识、数字不合法 → 当作读不到，绝不让谁变哑或变吵。
//
// 这份文件是唯一源码；各桥目录里的 bot-limits.cjs 是它的拷贝（部署树各自独立）。
const { installedDeployProfile, requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
const fs = require('node:fs');

const DEFAULT_FILE = requireDeploySection('paths').telegramBotLimitsFile;
const acceptsHubTable = installedDeployProfile()?.console?.botLimits === true;
const MAX_LIMIT = 100;

function validLimit(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_LIMIT;
}

function createBotLimits({ person, file = environmentValue('PROJECT_BOT_LIMITS_FILE') || DEFAULT_FILE, log = () => {} } = {}) {
  if (typeof person !== 'string' || !person) throw new Error('bot-limits needs a person key');
  let cache = { stamp: null, table: null };
  let lastProblem = null;
  const problem = code => {
    if (code !== lastProblem) log(`[bot-limits] 节拍器表读不到（${code}），按旧配置`);
    lastProblem = code;
    return null;
  };

  function load() {
    let stat;
    try { stat = fs.statSync(file); } catch (error) { cache = { stamp: null, table: null }; return problem(error.code || 'stat_failed'); }
    const legacyStamp = `${stat.size}:${stat.mtimeMs}`;
    // 控制台原子换表，即使两份文件大小和修改时间相同，公开档案也会识别替换。
    const stamp = acceptsHubTable ? `${stat.ino}:${legacyStamp}` : legacyStamp;
    if (cache.stamp === stamp) return cache.table;
    let table = null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (acceptsHubTable && data && typeof data === 'object' && !Array.isArray(data)) {
        // 记忆服务格式允许省略版本和空成员表。家用档案仍走下方原校验。
        if (data.version === undefined) data.version = 1;
        if (data.people === undefined) data.people = {};
      }
      if (!data || data.version !== 1 || typeof data.people !== 'object' || data.people === null) throw new Error('shape');
      if (acceptsHubTable) {
        // 成员和群 ID 都由文件定义。缺失的键只继承节拍默认值。
        Object.setPrototypeOf(data.people, null);
        for (const row of Object.values(data.people)) {
          if (row?.groups && typeof row.groups === 'object') Object.setPrototypeOf(row.groups, null);
        }
      }
      table = data;
    } catch (error) {
      cache = { stamp, table: null };
      return problem(error.message === 'shape' ? 'shape' : 'unreadable');
    }
    cache = { stamp, table };
    if (lastProblem) log('[bot-limits] 节拍器表恢复可读');
    lastProblem = null;
    return table;
  }

  // 返回 { limit, source } 或 null（读不到 → 桥走老路）。limit 为 Infinity 表示不限。
  function limitFor(chatId) {
    const table = load();
    if (!table) return null;
    const own = table.people[person];
    const pick = (value, source) => (value === undefined || value === null ? undefined
      : validLimit(value) ? { limit: value === 0 ? Infinity : value, source } : null);
    const steps = [
      [own?.groups?.[String(chatId)], 'group'],
      [own?.default, 'person_default'],
      [table.familyDefault, 'family_default'],
    ];
    for (const [value, source] of steps) {
      const hit = pick(value, source);
      if (hit === null) return problem(`invalid_${source}`);
      if (hit) return hit;
    }
    return problem('no_default');
  }

  return { limitFor, file };
}

module.exports = { createBotLimits, DEFAULT_FILE, MAX_LIMIT, validLimit };
