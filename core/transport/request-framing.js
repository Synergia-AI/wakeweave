// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

function framingError(name, code, message) {
  return Object.assign(new Error(message), { name, code });
}

function invalidHeader(name) {
  return framingError('InvalidArgumentError', 'UND_ERR_INVALID_ARG', `invalid ${name} header`);
}

function lengthMismatch() {
  return framingError('RequestContentLengthMismatchError', 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
    'Request body length does not match content-length header');
}

// fetch 已经编码正文、补齐协商字段。HTTP/1 写头时保留名称、值与顺序，
// 主机和连接模式在前，报文长度在末尾。原有报文边界检查仍在写 socket 前执行。
function wireHeaders(origin, options, reuse) {
  const headers = Object.create(null);
  headers.host = origin.host;
  headers.connection = reuse ? 'keep-alive' : 'close';
  let length;
  for (const [name, value] of Object.entries(options.headers)) {
    const lower = name.toLowerCase();
    switch (lower) {
      case 'host': break;
      case 'connection': {
        const mode = String(value).toLowerCase();
        if (mode === 'close') headers.connection = 'close';
        else if (mode !== 'keep-alive') throw invalidHeader(lower);
        break;
      }
      case 'content-length': {
        // 调用方显式给长度时，fetch 还会附上编码后的长度。
        const sizes = String(value).split(',').map(part => part.trim());
        if (sizes.some(size => !/^\d+$/.test(size))) throw invalidHeader(lower);
        length = Number(sizes[0]);
        if (!Number.isSafeInteger(length) || sizes.some(size => Number(size) !== length)) throw lengthMismatch();
        break;
      }
      case 'transfer-encoding':
      case 'keep-alive':
      case 'upgrade': throw invalidHeader(lower);
      case 'expect': throw framingError('NotSupportedError', 'UND_ERR_NOT_SUPPORTED', 'expect header not supported');
      default: headers[name] = value;
    }
  }
  if (length !== undefined) headers['content-length'] = String(length);
  else if (options.body == null && ['POST', 'PUT', 'PATCH'].includes(options.method)) headers['content-length'] = '0';
  return headers;
}

function requestBody(body, headers) {
  const expected = Number(headers['content-length']);
  if (body == null) {
    if (expected > 0) throw lengthMismatch();
    return null;
  }
  if (!Number.isFinite(expected)) return body;
  async function* checked() {
    let sent = 0;
    for await (const chunk of body) {
      sent += Buffer.byteLength(chunk);
      if (sent > expected) throw lengthMismatch();
      yield chunk;
    }
    if (sent !== expected) throw lengthMismatch();
  }
  return checked();
}

module.exports = { wireHeaders, requestBody };
