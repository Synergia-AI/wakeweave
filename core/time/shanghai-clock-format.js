// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 统一显示所配置时区的月日及时间（MM-DD HH:mm）或仅时分。面板和状态提示共用这套格式。
// 原来写在 providers/agy/accounts/agy-account-pool.js 里，Telegram 面板为了显示时间得依赖 agy 的号池。正文原样搬来，号池照旧导出这两个函数。

const shanghaiParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));

/** 东八区的「」；时间不合格返回空串。 */
function formatShanghai(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const p = shanghaiParts(Number(ms));
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** 东八区的「12:00」（面板按钮用）。 */
function formatShanghaiClock(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const p = shanghaiParts(Number(ms));
  return `${p.hour}:${p.minute}`;
}

module.exports = { formatShanghai, formatShanghaiClock };
