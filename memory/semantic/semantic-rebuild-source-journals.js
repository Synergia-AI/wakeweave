// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

// Scan the historical input files without mutating them.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function fileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function readJsonl(filePath, visitor) {
  let lineNumber = 0;
  const text = fs.readFileSync(filePath, 'utf8');
  for (const line of text.split('\n')) {
    lineNumber += 1;
    if (!line.trim()) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      const invalid = new Error(`${path.basename(filePath)}:${lineNumber} JSON 损坏：${diagnosticError(error)}`);
      invalid.code = 'REBUILD_SOURCE_CORRUPT';
      throw invalid;
    }
    visitor(value, lineNumber);
  }
}

function causalKey(ids) {
  return [...new Set((ids || []).map(String).filter(Boolean))].sort().join(',');
}

function effectiveTranscriptTurns(transcriptFile) {
  const turns = new Map();
  const order = [];
  let anonymousIndex = 0;
  let bootstrapIndex = 0;
  const stats = {
    records: 0,
    turnsSeen: 0,
    corrections: 0,
    rewinds: 0,
    bootstrapRounds: 0,
  };
  readJsonl(transcriptFile, (entry, lineNumber) => {
    stats.records += 1;
    if (entry.type === 'bootstrap') {
      for (const round of entry.rounds || []) {
        bootstrapIndex += 1;
        stats.bootstrapRounds += 1;
        const key = `bootstrap:${bootstrapIndex}`;
        turns.set(key, {
          ...round,
          at: round.ts || entry.at,
          type: 'turn',
          source: 'transcript-bootstrap',
          trustZone: 'unknown',
          causalIds: [],
          transcriptLine: lineNumber,
          rebuildKey: key,
          evidenceScope: 'transcript-only',
        });
        order.push(key);
      }
      return;
    }
    if (entry.type === 'turn') {
      stats.turnsSeen += 1;
      const key = causalKey(entry.causalIds) || `anonymous:${++anonymousIndex}`;
      const existing = turns.get(key);
      turns.set(key, {
        ...(existing || {}),
        ...entry,
        transcriptLine: lineNumber,
        rebuildKey: key,
        evidenceScope: causalKey(entry.causalIds)
          ? 'telegram-and-transcript'
          : 'transcript-only',
      });
      if (!existing) order.push(key);
      return;
    }
    if (entry.type === 'turn_correction') {
      stats.corrections += 1;
      const key = causalKey(entry.causalIds);
      if (!key) return;
      const existing = turns.get(key);
      turns.set(key, {
        ...(existing || {}),
        ...entry,
        user: entry.user ?? existing?.user,
        transcriptLine: lineNumber,
        rebuildKey: key,
        corrected: true,
      });
      if (!existing) order.push(key);
      return;
    }
    if (entry.type === 'turn_rewind') {
      stats.rewinds += 1;
      const key = causalKey(entry.causalIds);
      if (key && turns.has(key)) {
        turns.set(key, {
          ...turns.get(key),
          rewound: true,
          rewindLine: lineNumber,
        });
      }
    }
  });
  return {
    turns: order.map((key) => turns.get(key)).filter((turn) => !turn.rewound),
    rewound: order.map((key) => turns.get(key)).filter((turn) => turn.rewound),
    stats,
  };
}

function telegramUpdateMap(telegramFile) {
  const updates = new Map();
  const states = new Map();
  let records = 0;
  readJsonl(telegramFile, (entry, lineNumber) => {
    records += 1;
    const updateId = entry.updateId ?? entry.update?.update_id;
    if (updateId === null || updateId === undefined) return;
    const key = String(updateId);
    if (entry.update && typeof entry.update === 'object') {
      updates.set(key, {
        update: entry.update,
        lineNumber,
        recordedAt: entry.at || null,
      });
    }
    states.set(key, {
      state: entry.state || null,
      lineNumber,
      recordedAt: entry.at || null,
    });
  });
  return { updates, states, records };
}

module.exports = { fileSha256, readJsonl, causalKey, effectiveTranscriptTurns, telegramUpdateMap };
