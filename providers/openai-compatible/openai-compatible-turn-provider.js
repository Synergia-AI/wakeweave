// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// openai-compatible-turn-provider.js —— Provider 接口（core/contracts/turn-provider.js）的 OpenAI 兼容实现。
// transport（发请求）和 group（群聊链路的冷却与降级）是引擎每一轮装好交进来的端口；记用量留在工具循环一侧。
// requestTurn 原样转给 provider-turn-request.js 的 requestToolTurn，不加任何逻辑；
// requestFollowup 直接用调用方准备好的消息、工具、模型和路由发一次，同样不加逻辑。

const { requestToolTurn } = require('./provider-turn-request.js');

function createOpenAICompatibleTurnProvider({ transport, group }) {
  return Object.freeze({
    requestTurn: (request, callProvider) => requestToolTurn(request, callProvider, transport, group),
    requestFollowup: ({ requestMessages, effectiveTools, modelOverride, responseRouting }) =>
      transport.call(requestMessages, effectiveTools, modelOverride, responseRouting),
  });
}

module.exports = { createOpenAICompatibleTurnProvider };
