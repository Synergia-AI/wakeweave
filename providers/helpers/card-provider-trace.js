// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runCardWriter } = require('../../core/transport/card-writer-resume.js');

function describeCardRequestShape(messages, meta) {
  const kind = ['day', 'week', 'month', 'event', 'event-select'].includes(meta?.cardType)
    ? meta.cardType : 'other';
  const list = Array.isArray(messages) ? messages : [];
  const parts = list.map((message) => {
    const role = ['system', 'user', 'assistant'].includes(message?.role) ? message.role : 'other';
    const bytes = Buffer.byteLength(typeof message?.content === 'string' ? message.content : '', 'utf8');
    return `${role}:${bytes}`;
  });
  return `kind=${kind} messages=${list.length} utf8Bytes=[${parts.join(',')}]`;
}

function createFoldCardGenerator({ fold, log }) {
  let sequence = 0;
  return (messages, meta) => runCardWriter(['fold-card', meta, messages], async () => {
    // Diagnose station failures without resending or logging original content.
    const traceId = `card-${++sequence}`;
    log(`[provider] ${traceId} ${describeCardRequestShape(messages, meta)} start`);
    try {
      const response = await fold(messages);
      log(`[provider] ${traceId} ok station=${response?._providerMeta?.station || 'unknown'}`);
      return response;
    } catch (error) {
      log(`[provider] ${traceId} failed status=${Number(error?.status) || 'unknown'}`);
      throw error;
    }
  });
}

module.exports = { createFoldCardGenerator, describeCardRequestShape };
