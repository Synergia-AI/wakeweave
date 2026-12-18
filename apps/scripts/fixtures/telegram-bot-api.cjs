// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

// 两种本机传输共用同一 Bot API。宿主走 TCP，禁用监听的沙箱在 fetch 边界交付响应。
function botApi({ poll, send } = {}) {
  const menus = new Map();
  return async function respond(method, args, signal) {
    switch (method) {
      case 'getUpdates':
        if (poll) return poll(args, signal);
        assert.equal(args.timeout, 30);
        await delay(args.timeout * 1000, undefined, { signal });
        return [];
      case 'sendMessage':
        if (send) return send(args);
        throw Error('空闲夹具遇到意外方法 ' + method);
      case 'sendChatAction':
        if (send) return true;
        throw Error('空闲夹具遇到意外方法 ' + method);
      case 'getMe': return { id: 9, username: 'sample_bot' };
      case 'setMyCommands': menus.set(JSON.stringify(args.scope), args.commands); return true;
      case 'getMyCommands': return menus.get(JSON.stringify(args.scope)) ?? [];
      default: throw Error('空闲夹具遇到意外方法 ' + method);
    }
  };
}

module.exports = { botApi };
