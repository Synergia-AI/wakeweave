// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const history = require('../../../core/history/conversation-history.js');
const { historyFoldPort } = require('../../../memory/fold/history-fold-port.js');
const { describeFoldRoute } = require('../../../memory/fold/history-archive.js');
const { defaultFoldMessages } = require('../../../memory/fold/history-fold-summary.js');

/** 给直接构造历史的入口提供原来的折叠实现，共用核心构造器里的配置缺省值。 */
class ConversationHistory extends history.ConversationHistory {
  constructor(options, foldPort = historyFoldPort) {
    super(options, foldPort);
  }

  get foldPort() { return super.foldPort ?? historyFoldPort; }
}

module.exports = { ...history, ConversationHistory, describeFoldRoute, defaultFoldMessages };
