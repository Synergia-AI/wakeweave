// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { redactSensitiveText } = require('../../safety/safety.cjs');
const secretField = /^(?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|passwd|token|authorization)$|(?:^|_)(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD)$/i;

// Only already loaded credential fields are inspected. No files, environment
// reload, journal fingerprints, or secret values are exposed to the model/UI.
function createPublicationCredentialGuard({ sources }) {
  if (typeof sources !== 'function') throw new Error('publication_credential_sources_invalid');
  function values() {
    const found = new Set(), seen = new Set();
    function visit(value) {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      for (const [key, item] of Object.entries(value)) {
        // 字段名叫 key 的不一定是密钥（config.modelQuickPicks[].key 是 8 个字的快捷名），
        // 信里一写到它整拍就被当成泄密。跟 safety.cjs 一样，短于 12 个字的不当密钥值。
        if (secretField.test(key) && typeof item === 'string' && item.length >= 12) found.add(item);
        else if (item && typeof item === 'object') visit(item);
      }
    }
    visit(sources());
    return [...found];
  }
  function variants(value) {
    return [...new Set([value, encodeURIComponent(value), Buffer.from(value).toString('base64')])];
  }
  function redact(text) {
    let result = String(text ?? '');
    for (const value of values()) for (const encoded of variants(value)) {
      result = result.split(encoded).join('[known-credential-redacted]');
    }
    return redactSensitiveText(result);
  }
  function reject(text) {
    if (redact(text) !== String(text ?? '')) throw new Error('publication_credentials_blocked');
  }
  function rejectBytes(bytes) {
    if (!Buffer.isBuffer(bytes)) throw new Error('publication_artifact_bytes_invalid');
    for (const value of values()) for (const encoded of variants(value)) {
      const little = Buffer.from(encoded, 'utf16le');
      const big = Buffer.from(little); big.swap16();
      if ([Buffer.from(encoded), little, big].some(pattern => bytes.includes(pattern))) {
        throw new Error('publication_credentials_blocked');
      }
    }
    reject(bytes.toString('utf8'));
    reject(bytes.toString('utf16le'));
  }
  return { reject, rejectBytes, redact };
}

function rejectCredentials(text) {
  if (redactSensitiveText(text) !== text) throw new Error('publication_credentials_blocked');
}

module.exports = { createPublicationCredentialGuard, rejectCredentials };
