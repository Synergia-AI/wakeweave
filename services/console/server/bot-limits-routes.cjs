// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { ConsoleError } = require('./errors.cjs');

const localized = {
  bot_limits_conflict: '节拍表已被其他窗口修改。请查看最新配置。',
  bot_limits_invalid: '请提供版本和至少一项属于本部署的有效改动。',
  bot_limits_value: '请输入 0 到 100 的整数，或清空以沿用默认值。',
  bot_limits_unavailable: '节拍表无法读取或格式有误。',
};

function call(operation) {
  try {
    return operation();
  } catch (error) {
    if (!Object.hasOwn(localized, error.code)) throw error;
    throw new ConsoleError(error.code, { field: error.field, details: {
      message_zh: localized[error.code], ...(error.latest && { latest: error.latest }),
    } });
  }
}

function parseBody(text) {
  // 对齐记忆服务的 type(value) is int，JSON 的 1.0 和 1e0 不属于整数写法。
  return JSON.parse(text, (key, value, context) => key === 'value' && typeof value === 'number'
    && !/^-?\d+$/u.test(context.source) ? NaN : value);
}

function botLimitsRoutes(port) {
  if (!port) return {};
  return {
    'GET /bot-limits': () => call(() => port.get()),
    'PATCH /bot-limits': Object.assign(({ body }) => call(() => port.patch(body)), { parseBody }),
  };
}

module.exports = { botLimitsRoutes };
