// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// turn-tools-adapter.js —— Tool 接口（core/contracts/turn-tools.js）的实现：本人工具轮的判定和网页证据校验，原样转过去。
// ownerIds 是取值函数（引擎的 ownerIds 在启动时才定，用到时再读）。证据校验的 require 留在调用时，和搬之前 core/turn 里一样是惰性的。

const { isOwnerAgentToolTurn } = require('./agent-tools.js');

function createTurnToolsAdapter({ ownerIds }) {
  return Object.freeze({
    isOwnerTurn: (context) => isOwnerAgentToolTurn(context, ownerIds()),
    evidence: (toolName, result) => require('./heartbeat-tool-evidence').toolEvidence(toolName, result),
  });
}

module.exports = { createTurnToolsAdapter };
