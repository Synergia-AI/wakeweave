// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { stripProviderWrapperLeak, repairStationTextArtifacts } = require('./provider-wrapper-leak.js');
const { extractTextToolCalls } = require('./text-tool-calls.js');

function stripProviderWrapperCandidate(log, candidate, phase = 'candidate') {
  candidate = repairStationTextCandidate(log, candidate, phase);
  candidate = stripTextToolCallCandidate(log, candidate, phase);
  const wrapper = stripProviderWrapperLeak(candidate?.text);
  if (!wrapper.changed) return candidate;
  log?.(
    `[provider-wrapper-leak] phase=${phase} removed_lines=${wrapper.removedLines} `
    + `routes=${JSON.stringify(candidate?.outputRoutes || [])}`,
  );
  if (!wrapper.text.trim()) {
    const error = new Error('回复只有渠道控制层模板，没有正文');
    error.code = 'PROVIDER_WRAPPER_ONLY';
    error.providerFailure = true;
    error.providerWrapperRemovedLines = wrapper.removedLines;
    throw error;
  }
  return {
    ...candidate,
    text: wrapper.text,
    changed: true,
    providerWrapperRemovedLines: Number(candidate?.providerWrapperRemovedLines || 0)
      + wrapper.removedLines,
  };
}

// 站把流拼成整段时塞进来的断行、粘在 ♡ 和段首的碎字（见 provider-wrapper-leak.js），发送和写历史前修掉。
function repairStationTextCandidate(log, candidate, phase) {
  if (typeof candidate?.text !== 'string') return candidate;
  const repaired = repairStationTextArtifacts(candidate.text);
  if (!repaired.changed) return candidate;
  log?.(
    `[provider-text-artifacts] phase=${phase} rejoined_lines=${repaired.rejoinedLines} junk=${repaired.junk} `
    + `routes=${JSON.stringify(candidate?.outputRoutes || [])}`,
  );
  return { ...candidate, text: repaired.text, changed: true };
}

// 写进正文的工具调用、照抄的心跳账、♡ 后的残渣（见 text-tool-calls.js），发送和写历史前剥掉。
// 工具循环里能执行的已经在那边转成真调用了；走到这里的只剥不执行。
function stripTextToolCallCandidate(log, candidate, phase) {
  if (typeof candidate?.text !== 'string') return candidate;
  const cleaned = extractTextToolCalls(candidate.text);
  if (!cleaned.changed) return candidate;
  log?.(
    `[text-tool-call] phase=${phase} action=stripped calls=${cleaned.calls.map(call => call.name).join(',') || '-'} `
    + `ledger=${cleaned.removed.ledger} tail=${cleaned.removed.tail} chars=${candidate.text.length}->${cleaned.text.length} `
    + `routes=${JSON.stringify(candidate?.outputRoutes || [])}`,
  );
  return { ...candidate, text: cleaned.text, changed: true };
}

module.exports = { stripProviderWrapperCandidate };
