// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 公开默认从本地摘录。入口注入服务后，召回和回执共用同一实例。
// 仍支持单独传 hubBase 的旧调用者。

const { resolveTurnRecall, readStatusBlock, readWatchBlock, readCareBlock } = require('./turn-observations.js');
const { submitRecallReceipt } = require('../recall/hub-memory.js');
const { statusRulesBlock } = require('../cards/status/status-card.js');

// recall 缺省是 turn-observations.js 自己的缺省（recallFromHubResult，连 Hub）；契约测试交一个内存替身，不联网。
function createHubRecall({ hubBase, recall, memoryService }) {
  return Object.freeze({
    contribute: async ({ context, recallText, log }) => {
      const { recalledBlock, recallReceipt } = await resolveTurnRecall({
        context, recallText, hubBase: hubBase?.(), log, recall, service: memoryService,
      });
      return { block: recalledBlock, receipt: recallReceipt };
    },
    submitReceipt: (receipt, stage, options) => submitRecallReceipt(receipt, stage, { ...options, service: memoryService }),
  });
}

function createTurnContextContributors({ memoryService, hubBase, localRecall = null, statusCardDir }) {
  const external = memoryService ? memoryService.type !== 'none' : hubBase?.();
  return Object.freeze({
    recall: external ? createHubRecall({ hubBase, memoryService }) : localRecall,
    // stableRules：「状态卡怎么用」那几行从每轮的卡里挪出来，放进系统提示的稳定段（旧版是空串）。
    status: Object.freeze({ contribute: () => readStatusBlock(statusCardDir()), stableRules: () => statusRulesBlock() }),
    watch: Object.freeze({ contribute: ({ context, ownerIds, autonomous }) => readWatchBlock(context, ownerIds, autonomous) }),
    care: Object.freeze({ contribute: () => readCareBlock() }),
  });
}

module.exports = { createTurnContextContributors, createHubRecall };
