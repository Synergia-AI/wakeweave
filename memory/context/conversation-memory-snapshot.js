// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { compileSnapshot } = require('./memory-snapshot-document.js');
const { persistSnapshot, readSnapshot } = require('./memory-snapshot-files.js');

// Each reader keeps its own last verified value. Publishing a snapshot does
// not seed that cache: readers verify the bytes they can actually observe.
class ConversationMemorySnapshot {
  #cached = null;

  read(file, maxBytes, log) {
    const entry = readSnapshot(file, maxBytes, this.#cached, log);
    if (!entry) return null;
    this.#cached = entry;
    return entry.value;
  }

  write(file, maxBytes, { tokenBudget, readHistory, memoryCards, semanticMemory }) {
    if (!file) return { status: 'disabled' };
    const document = compileSnapshot({ historyData: readHistory(), tokenBudget, memoryCards, semanticMemory });
    return persistSnapshot(file, maxBytes, document);
  }
}

module.exports = { ConversationMemorySnapshot };
