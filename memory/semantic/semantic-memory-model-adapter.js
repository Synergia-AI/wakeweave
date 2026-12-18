// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { normalizeMemoryPolicy } = require('../../core/config/memory-policy.js');

const {
  EXTRACTOR_PROMPT_VERSION,
  CLAIM_KINDS,
  EVENT_FIELDS,
  durableRelationSignalHints,
  noSignalAuditMessages,
  extractionMessages,
} = require('./semantic-extraction-messages.js');
const {
  PRIMARY_VERIFIER_PROMPT_VERSION,
  SECONDARY_VERIFIER_PROMPT_VERSION,
  PRIMARY_BATCH_VERIFIER_PROMPT_VERSION,
  SECONDARY_BATCH_VERIFIER_PROMPT_VERSION,
  verifierMessages,
  batchVerifierMessages,
} = require('./semantic-verifier-messages.js');

function completionText(value) {
  if (typeof value === 'string') return value;
  const finishReason = value?.choices?.[0]?.finish_reason;
  if (finishReason === 'length') {
    throw new Error('semantic model completion 被输出上限截断（finish_reason=length）');
  }
  const content = value?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('semantic model completion 缺少 choices[0].message.content');
  }
  return content;
}

function stripSingleJsonFence(value) {
  const text = String(value || '').trim();
  const match = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return match ? match[1].trim() : text;
}

function parseStrictJsonObject(value, stage = 'semantic model') {
  const text = stripSingleJsonFence(completionText(value));
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${stage} 没有返回单一合法 JSON 对象：${diagnosticError(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${stage} 返回值必须是 JSON 对象`);
  }
  return parsed;
}

function createSemanticMemoryModelAdapter({
  completeExtractor,
  completeVerifier,
  completeHighRisk,
  memoryPolicy = {},
} = {}) {
  if (typeof completeExtractor !== 'function') {
    throw new Error('semantic model adapter 缺少 completeExtractor');
  }
  if (typeof completeVerifier !== 'function') {
    throw new Error('semantic model adapter 缺少 completeVerifier');
  }
  if (typeof completeHighRisk !== 'function') {
    throw new Error('semantic model adapter 缺少 completeHighRisk');
  }
  const normalizedPolicy = normalizeMemoryPolicy(memoryPolicy);
  return {
    extract: async (payload) => {
      const messages = extractionMessages(payload, { memoryPolicy: normalizedPolicy });
      let extracted;
      try {
        extracted = parseStrictJsonObject(
          await completeExtractor(messages),
          'semantic extractor',
        );
      } catch (error) {
        if (!String(error.message || '').includes('没有返回单一合法 JSON 对象')) {
          throw error;
        }
        const retryMessages = messages.map((message, index) => (
          index === messages.length - 1
            ? {
                ...message,
                content: [
                  message.content,
                  '',
                  'Your previous attempt was not valid complete JSON.',
                  'Regenerate the entire object from the original raw messages.',
                  'Do not continue or patch a partial object. Return one complete JSON object only.',
                ].join('\n'),
              }
            : message
        ));
        extracted = parseStrictJsonObject(
          await completeExtractor(retryMessages, { repair: true }),
          'semantic extractor repair',
        );
      }
      const hints = (
        extracted.noSignal === true
        && (!Array.isArray(extracted.claims) || extracted.claims.length === 0)
        && (!Array.isArray(extracted.events) || extracted.events.length === 0)
      )
        ? durableRelationSignalHints(payload, { memoryPolicy: normalizedPolicy })
        : [];
      if (hints.length === 0) return extracted;
      const audited = parseStrictJsonObject(
        await completeExtractor(
          noSignalAuditMessages(messages, hints),
          { repair: true, reason: 'no-signal-audit' },
        ),
        'semantic extractor no-signal audit',
      );
      return {
        ...audited,
        noSignalAudit: {
          triggered: true,
          hintCount: hints.length,
          persistedNoSignal: audited.noSignal === true,
        },
      };
    },
    verify: async (payload) => parseStrictJsonObject(
      await completeVerifier(verifierMessages(payload), { purpose: 'semantic-verify-single' }),
      'semantic primary verifier',
    ),
    verifyBatch: async (payload) => parseStrictJsonObject(
      await completeVerifier(batchVerifierMessages(payload), { purpose: 'semantic-verify-batch' }),
      'semantic primary batch verifier',
    ),
    verifyHighRisk: async (payload) => parseStrictJsonObject(
      await completeHighRisk(
        verifierMessages(payload, { adversarial: true }),
        { purpose: 'semantic-high-risk-single' },
      ),
      'semantic secondary verifier',
    ),
    verifyHighRiskBatch: async (payload) => parseStrictJsonObject(
      await completeHighRisk(
        batchVerifierMessages(payload, { adversarial: true }),
        { purpose: 'semantic-high-risk-batch' },
      ),
      'semantic secondary batch verifier',
    ),
  };
}

module.exports = {
  CLAIM_KINDS,
  EVENT_FIELDS,
  EXTRACTOR_PROMPT_VERSION,
  PRIMARY_VERIFIER_PROMPT_VERSION,
  PRIMARY_BATCH_VERIFIER_PROMPT_VERSION,
  SECONDARY_VERIFIER_PROMPT_VERSION,
  SECONDARY_BATCH_VERIFIER_PROMPT_VERSION,
  batchVerifierMessages,
  completionText,
  createSemanticMemoryModelAdapter,
  durableRelationSignalHints,
  extractionMessages,
  noSignalAuditMessages,
  parseStrictJsonObject,
  stripSingleJsonFence,
  verifierMessages,
};
