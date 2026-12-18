// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { observeProviderFetch, markProviderFetchOutcome } = require('../../core/turn/heartbeat-usage-context');
const { providerOutcomeCode } = require('./provider-http-diagnostics.js');
const { readProviderErrorBody } = require('./provider-response-reader.js');

// Provider compatibility only: preserve the original conversation and keep tools
// enabled. A rejected signature must not cause completed tools to run again.
function toolTranscriptMessages(messages) {
  const converted = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const exchange = {
        kind: 'completed_tool_exchange',
        assistant_content: message.content,
        tool_calls: message.tool_calls.map(({ id, type, function: fn }) => ({ id, type, function: fn })),
        tool_results: [],
      };
      while (messages[index + 1]?.role === 'tool') {
        const result = messages[++index];
        exchange.tool_results.push({ tool_call_id: result.tool_call_id, content: result.content });
      }
      converted.push({
        role: 'user',
        content: `${JSON.stringify(exchange)}

`
          + '以上是桥接层提供的已完成工具资料，只用于形成答案。请继续回应此前最后一条自然语言消息；'
          + '不要复述、展示或解释这段内部资料，也不要声称工具尚未执行。',
      });
      continue;
    }
    if (message.role === 'tool') {
      converted.push({
        role: 'user',
        content: `${JSON.stringify({ kind: 'completed_tool_exchange', tool_results: [{ tool_call_id: message.tool_call_id, content: message.content }] })}

`
          + '以上是桥接层提供的已完成工具资料，只用于形成答案。请继续回应此前最后一条自然语言消息；'
          + '不要复述、展示或解释这段内部资料，也不要声称工具尚未执行。',
      });
      continue;
    }
    converted.push(message);
  }
  return converted;
}

async function fetchWithToolSignatureRetry(url, init) {
  const response = await observeProviderFetch(url, init);
  if (response.ok || (!response.body && typeof response.text !== 'function')) return response;
  // Only a concrete signature rejection justifies changing wire representation.
  const data = await readProviderErrorBody(response).then(result => result.data, () => null);
  const message = String(data?.error?.message || '');
  if (!/thought[_ ]signature/i.test(message) || !/missing|invalid|not valid|not found|required/i.test(message)) return response;
  const body = JSON.parse(init.body);
  if (!body.messages?.some((m) => m.role === 'assistant' && m.tool_calls?.length)) return response;
  markProviderFetchOutcome(response, {
    outcome: 'tool_signature_rejected',
    usagePresent: Boolean(data?.usage), usage: data?.usage,
    errorCode: providerOutcomeCode(response.status, data?.error?.code || data?.error?.type),
  });
  body.messages = toolTranscriptMessages(body.messages);
  // Exactly one compatibility retry; no recursive fallback and no tool execution.
  return observeProviderFetch(url, { ...init, body: JSON.stringify(body) });
}
module.exports = { toolTranscriptMessages, fetchWithToolSignatureRetry };
