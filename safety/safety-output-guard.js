// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// safety-output-guard.js —— OutputGuard 接口（core/contracts/output-guard.js）的 safety 实现。
// 只是把 safety 里现成的四个函数按接口的名字摆在一起，不加任何逻辑；由入口（apps/engine/composition）注入 core/turn。

const { hasFinalHeartMarker, mergeContinuationText } = require('./candidate-output.js');
const { extractTextToolCalls } = require('./text-tool-calls.js');
const { stripProviderWrapperCandidate } = require('./provider-candidate-normalization.js');

const safetyOutputGuard = Object.freeze({
  hasCompletionMarker: hasFinalHeartMarker,
  mergeContinuation: mergeContinuationText,
  extractTextToolCalls,
  stripWrapper: stripProviderWrapperCandidate,
});

module.exports = { safetyOutputGuard };
