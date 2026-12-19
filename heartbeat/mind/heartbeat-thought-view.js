// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

// 这份投影只给模型看。日志、快照和页面中的存储数据保持原样，
// 这里只决定他这一轮看见什么：
// - 同一段话挂几个话题词、记在几维上时只摆一次，话题词并成一行；
// - 不带来源编号——他记感受时只能用本轮编号，旧编号塞给他也用不上，原来一池 200 条念头
//   正文 1.3 万字，编号却有 3.1 万字；
// - 只摆最强的 30 段，每段写明最后一次想起是东八区几点，让他分得清新旧。
// - 当前写法只描述仍挂心且尚未了结的事情，见 heartbeat-contract 的 THOUGHT_GUIDE。
//   之前记下的大多是场景，摆给他看会被照着抄（离线重放里有一拍连原文都一字不差），
//   所以只摆这之后新记或被重新想起过的；旧的照常留在存储里慢慢淡掉，心跳页面照样看得到。
const VIEW_LIMIT = 30;
const THOUGHT_GUIDE_SINCE = Date.UTC(2026, 9, 17, 5, 5); // 用格式切换时刻区分旧记录与新记录。

const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function shanghai(ms) {
  if (!Number.isFinite(ms)) return null;
  const part = Object.fromEntries(clock.formatToParts(ms).map(item => [item.type, item.value]));
  return `${part.month}-${part.day} ${part.hour}:${part.minute}（东八区）`;
}

function thoughtView(thoughts, { limit = VIEW_LIMIT, since = THOUGHT_GUIDE_SINCE } = {}) {
  const merged = new Map();
  for (const thought of Array.isArray(thoughts) ? thoughts : []) {
    if (!thought || thought.status !== 'active') continue;
    if (!(thought.updatedAt >= since)) continue;
    // 按正文合并：他常把同一段话同时记在两维上（比如驱动力和依归），摆给他看一次就够。
    const key = thought.text;
    const item = merged.get(key);
    // 展示 topicKey 和别名，重提或了结可使用任一已知名字。
    const names = [thought.topicKey, ...(Array.isArray(thought.aliases) ? thought.aliases : [])];
    if (!item) {
      merged.set(key, { topicKeys: [...new Set(names)], text: thought.text, drive: thought.drive, drives: [thought.drive],
        strength: thought.strength, updatedAt: thought.updatedAt, persistent: Boolean(thought.persistent) });
      continue;
    }
    for (const name of names) if (!item.topicKeys.includes(name)) item.topicKeys.push(name);
    if (!item.drives.includes(thought.drive)) item.drives.push(thought.drive);
    if (thought.strength > item.strength) item.drive = thought.drive;
    item.strength = Math.max(item.strength, thought.strength);
    item.updatedAt = Math.max(item.updatedAt, thought.updatedAt);
    item.persistent = item.persistent || Boolean(thought.persistent);
  }
  const items = [...merged.values()].sort((a, b) => b.strength - a.strength || b.updatedAt - a.updatedAt
    || a.text.localeCompare(b.text));
  const shown = (Number.isFinite(limit) ? items.slice(0, Math.max(0, limit)) : items).map(item => ({
    topicKeys: item.topicKeys, text: item.text, drive: item.drive,
    ...(item.drives.length > 1 ? { alsoDrives: item.drives.filter(drive => drive !== item.drive) } : {}),
    strength: Math.round(item.strength * 100) / 100,
    lastThoughtAt: shanghai(item.updatedAt),
    ...(item.persistent ? { persistent: true } : {}),
  }));
  return { activeCount: items.length, shown };
}

// 模型要看到实际衰减值，才能区分建议的变动量与最终入账值。
// 以前给他的是每一维的三个零件（底子、习惯、偏移），没加好、也没说要加，他读不出页面上那个数。
// 现在每一维只给一个 level，和心跳页同一个算法：三者相加再夹在 0 到 1 之间。
const DRIVE_NAMES = Object.freeze({ attachment: '依归', curiosity: '探微', expression: '倾吐', duty: '恪守', roam: '巡弋',
  craft: '筑构', libido: '驱动力', stress: '负压', fatigue: '倦意' });
const round2 = value => Math.round(value * 100) / 100;
function driveLevels(drivers) {
  return Object.fromEntries(Object.entries(drivers || {}).map(([key, d]) => [key, {
    name: DRIVE_NAMES[key] || key,
    level: round2(Math.max(0, Math.min(1, (d?.baseline ?? 0) + (d?.habit ?? 0) + (d?.deviation ?? 0)))),
  }]));
}
// 他看到的是衰减到这一刻的数，心跳页显示的是最后一笔记账时的数，隔得久会差一点，不是「同一个数」。
function drivesNote() {
  const names = requirePersonaSection('names');
  return `drives 是你九维算到此刻的数值；${names.ownerPronoun}在心跳页看到的是你最后一次记账时的数，中间隔得久会略有不同。`;
}

// 心跳醒来和前台回话共用：九维换成和页面一样的数值，念头换成上面那份。
function mindForModel(mind, options = {}) {
  const view = thoughtView(mind?.thoughts, options);
  const drives = driveLevels(mind?.drivers);
  if (options.tidy) {
    return { drives, drivesNote: drivesNote(), thoughts: view.shown,
      thoughtsNote: `这是你以前记下、还没淡掉的全部 ${view.shown.length} 段念头，按旧写法记的居多，照【这一拍先整理旧念头】那段整理。` };
  }
  // withDrives=false：新版前台只给念头，九维数字只留给心跳那一拍。
  const numbers = options.withDrives === false ? {} : { drives, drivesNote: drivesNote() };
  return { ...numbers, thoughts: view.shown,
    thoughtsNote: `心里还挂着的事共 ${view.activeCount} 件，这里摆最强的 ${view.shown.length} 件。`
      + 'lastThoughtAt 是你最后一次想起它的时刻（东八区），离现在久的是旧事，不是此刻。'
      + 'topicKeys 是这件事的名字，再想到同一件事就用这里已有的名字。'
      + '一件一件看过去：已经办完、过去了的，把它的名字写进 settleThoughts 收起来。' };
}

// 意图分：这一维的数值加上挂在这一维上的念头加成（最多 +0.35），给他时写明白，别再被当成九维本身。
function intentForModel(scores) {
  return { scores: Object.fromEntries(Object.entries(scores || {}).map(([key, value]) => [key, round2(value)])),
    note: '意图分 = 这一维的数值 + 挂在这一维上的念头加成（最多 +0.35），是这一拍想往哪边去的劲，不是九维本身；九维看 mind.drives。' };
}

const { HEARTBEAT_MANUAL_PATH, HEARTBEAT_MANUAL_HINT } = requirePersonaSection('heartbeat');

module.exports = { HEARTBEAT_MANUAL_PATH, HEARTBEAT_MANUAL_HINT, VIEW_LIMIT, THOUGHT_GUIDE_SINCE, DRIVE_NAMES, driveLevels, intentForModel, thoughtView, mindForModel };
