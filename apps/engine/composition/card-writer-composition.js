// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 日卡两版按配置中的写手链尝试，备用按逗号分隔的次序。全部失败时由调用方生成单版。
// 周、月卡可另选写手。当天临时简要版使用独立写手，失败也由调用方回退。
const { requireDeploySection } = require('../../../core/contracts/deploy-profile.js');
const { chainCardWriters } = require('../../../memory/cards/period/memory-card-writers.js');
const { dayWriterChain } = require('../../../core/contracts/card-writer.js');

function selectMemoryCardWriters(opts, log) {
  let sol;
  let opus;
  const solWriter = () => sol ||= require('../../../providers/helpers/sol-card-client.js').createSolCardCall({
    baseDir: opts.solCardDir || requireDeploySection('paths').solCardDir, log,
  });
  const opusWriter = () => opus ||= require('../../../providers/helpers/sol-card-client.js').createSolCardCall({
    baseDir: opts.opusCardDir || requireDeploySection('paths').opusCardDir, writerName: 'Opus', station: 'opus-card-writer',
    defaultModel: 'claude-opus-5-5', heartbeatMaxAgeMs: 120_000, timeoutMs: 45 * 60 * 1000, log,
  });

  function dayWriter() {
    const available = {};
    const fallback = opts.memoryDayCardWriterFallback;
    if (String(fallback || '').split(',').some(name => name.trim() === 'sol')) available.sol = solWriter();
    if (opts.miyaipCardWriter) {
      available.miyaip = require('../../../providers/helpers/api-card-client.js').createApiCardCall({
        ...opts.miyaipCardWriter, writerName: 'miyaip', station: 'miyaip-card-writer', log,
      });
    }
    const writers = dayWriterChain(opusWriter(), fallback, available, log);
    return writers.length > 1 ? chainCardWriters(writers, log) : writers[0];
  }

  return {
    solCardWriter: opts.memoryDayCardWriter === 'opus' ? dayWriter()
      : opts.memoryDayCardWriter === 'sol' ? solWriter() : null,
    periodCardWriter: opts.memoryPeriodCardWriter === 'sol' ? solWriter() : null,
    todayBriefWriter: opts.memoryDayCardWriter === 'opus' ? opusWriter() : null,
  };
}

module.exports = { selectMemoryCardWriters };
