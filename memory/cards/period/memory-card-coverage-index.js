// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 单次卡片读取持有索引。外部账本下一次再读，本次补写成功后立即纳入查询。
function createCoverageIndex(readEvents, readVersion) {
  let periods;
  let version;
  const kept = new Set();

  function add(index, event) {
    let byKey = index.get(event.cardType);
    if (!byKey) {
      byKey = new Map();
      index.set(event.cardType, byKey);
    }
    byKey.set(event.period?.key, event);
    if (event.status === 'invalidated' && event.keepUntilReplaced && event.cardId) kept.add(event.cardId);
  }

  function load() {
    if (periods) return periods;
    version = readVersion();
    const index = new Map();
    for (const event of readEvents()) add(index, event);
    periods = index;
    return periods;
  }

  return {
    refresh() {
      // 成功补写前在锁内重验，防止使用更早的 coverage 决定持久写入。
      if (periods && readVersion() !== version) {
        periods = undefined;
        kept.clear();
      }
    },
    latest(cardType, periodKey) {
      return load().get(cardType)?.get(periodKey) ?? null;
    },
    keptCardIds() {
      load();
      return kept;
    },
    record(event) {
      add(load(), event);
      version = readVersion();
    },
  };
}

module.exports = { createCoverageIndex };
