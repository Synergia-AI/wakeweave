// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');

// drawing-turn-adapter.cjs —— Drawing 接口（core/contracts/drawing.js）的实现：画图端口和看图提取，原样转过去。
// 两个 require 都留在调用时（和搬之前 core/turn 里的写法一样是惰性的）：没画图的轮次不加载画图服务。

const drawingTurnAdapter = Object.freeze({
  toolForTurn: (request, runtime) => require('./drawing-port.cjs').get(runtimeName('agentKey'))?.[runtimeName('agentKey')](request, runtime),
  extractVisual: (toolResult) => require('./drawing-vision.cjs').extract(toolResult),
});

module.exports = { drawingTurnAdapter };
