// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 节拍器（防刷屏表）读取器。
//
// 人类要在记忆服务配电室「节拍器」一页里改：每个人在每个群连着几条 bot 消息后闭嘴，以及每人默认、全体默认。
// 记忆服务写入部署用的共享限额表，桥只读。
//
// 上限顺序（/flow 临时放宽在桥里先判断，不归这里管）：
//   表里这个人这个群的格子 → 这个人的默认 → 全体默认 → 读不到表就返回 null，桥按自己的老配置走。
// 0 = 不限（返回 Infinity）。格子没写 = 跟默认。表坏了、字段不认识、数字不合法 → 当作读不到，绝不让谁变哑或变吵。
//
// 这份文件是唯一源码；各桥目录里的 bot-limits.cjs 是它的拷贝（部署树各自独立）。
const fs = require('node:fs');

const { installedDeployProfile } = require('../../core/contracts/deploy-profile.js');
const { environmentValue } = require('../../core/config/deployment-environment.cjs');
const DEFAULT_FILE = '/srv/example/bot-limits.json';
const MAX_LIMIT = 100;

function validLimit(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_LIMIT;
}

function createBotLimits({ person, file = environmentValue('PROJECT_BOT_LIMITS_FILE') || installedDeployProfile()?.paths.telegramBotLimitsFile || DEFAULT_FILE, log = () => {} } = {}) {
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
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    if (cache.stamp === stamp) return cache.table;
    let table = null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || data.version !== 1 || typeof data.people !== 'object' || data.people === null) throw new Error('shape');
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
