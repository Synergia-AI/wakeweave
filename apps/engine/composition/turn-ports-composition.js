// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// turn-ports-composition.js —— 引擎这一侧给 core/turn 选实现的地方。
// core/turn 只认 core/contracts 里的接口；具体用 safety 的哪一套检查、哪个后端发请求，在这里定，
// 引擎的几个装配文件（openrouter-client.js、openrouter-tool-loop-adapter.js、openrouter-foreground-adapter.js、
// openrouter-runtime-assembly.js）都从这里拿同一份。不放状态：输出检查是无状态的一份，Provider 每一轮按当轮端口现做。

const { assertOutputGuard } = require('../../../core/contracts/output-guard.js');
const { assertTurnProvider } = require('../../../core/contracts/turn-provider.js');
const { assertTurnTools } = require('../../../core/contracts/turn-tools.js');
const { assertDrawing } = require('../../../core/contracts/drawing.js');
const { assertContextContributor } = require('../../../core/contracts/context-contributor.js');
const { assertMemoryRecall } = require('../../../core/contracts/memory-recall.js');
const { assertMemoryContext } = require('../../../core/contracts/memory-context.js');
const { safetyOutputGuard } = require('../../../safety/safety-output-guard.js');
const { createOpenAICompatibleTurnProvider } = require('../../../providers/openai-compatible/openai-compatible-turn-provider.js');
const { createAssistantContextRenderer } = require('../../../core/turn/turn-message-view.js');
const { createTurnToolsAdapter } = require('../../../tools/turn-tools-adapter.js');
const { drawingTurnAdapter } = require('../../../tools/drawing/drawing-turn-adapter.cjs');
const { createTurnContextContributors } = require('../../../memory/context/turn-context-contributors.js');
const { buildTurnMemory } = require('../../../memory/context/turn-memory-context.js');
// 回复合约注册表：心跳的合约在它自己的文件加载时登记（heartbeat-contract.js 末尾）；引擎一起来就加载，保证第一轮之前已经认得。
require('../../../heartbeat/round/heartbeat-contract.js');

const outputGuard = assertOutputGuard(safetyOutputGuard);

// 历史里 assistant 那一侧给模型看的样子（API 上下文、agy 交接、折叠输入共用这一个函数）。
const renderAssistantForContext = createAssistantContextRenderer(outputGuard);

/** 工具循环每一轮的 Provider：transport、group 是 openrouter-tool-loop-adapter.js 当轮装好的端口。 */
function createTurnProvider({ transport, group }) {
  return assertTurnProvider(createOpenAICompatibleTurnProvider({ transport, group }));
}

// 画图（Drawing）：挑本轮工具时给不给画图工具、draw_image 的结果怎么交给模型看。无状态，一份。
const drawing = assertDrawing(drawingTurnAdapter);

// 记忆段（MemoryBackend.ContextCompiler）：无状态，一份；零件（快照、卡、事项账）由前台端口在调用时交进来。
const memoryContext = assertMemoryContext({ buildContext: buildTurnMemory });

/** 工具这一侧（Tool）：本人工具轮判定、网页证据校验。ownerIds 是取值函数。 */
function createTurnTools({ ownerIds }) {
  return assertTurnTools(createTurnToolsAdapter({ ownerIds }));
}

/** 一轮上下文里现拿的那几块（ContextContributor）和 Hub 召回（MemoryBackend.recall，没配 Hub 时是 null）。 */
function createContextContributors({ memoryService, hubBase, localRecall, statusCardDir }) {
  const contributors = createTurnContextContributors({ memoryService, hubBase, localRecall, statusCardDir });
  if (contributors.recall) assertMemoryRecall(contributors.recall);
  for (const name of ['status', 'watch', 'care']) assertContextContributor(contributors[name]);
  return contributors;
}

module.exports = {
  outputGuard, renderAssistantForContext, createTurnProvider, drawing, memoryContext, createTurnTools, createContextContributors,
};
