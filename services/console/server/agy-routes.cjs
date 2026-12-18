// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { enrollmentId, accountId } = require('./agy-port.cjs');
const { ConsoleError, invalid } = require('./errors.cjs');

async function saveAgyStep(body, agy, setStatus) {
  if (body.skip === true) return setStatus('skipped');
  if (typeof body.enrollmentId !== 'string' || !enrollmentId.test(body.enrollmentId)) throw invalid('enrollmentId');
  const result = await agy.read(body.enrollmentId);
  if (result.state === 'unavailable') return result;
  if (result.state !== 'done') throw new ConsoleError('conflict');
  return setStatus('done');
}

function agyRoute(method, route, agy) {
  switch (`${method} ${route}`) {
    case 'GET /agy': return () => agy.get();
    case 'POST /agy/enrollments': return () => agy.begin();
    case 'PUT /agy/active': return ({ body }) => {
      if (typeof body.accountId !== 'string' || !accountId.test(body.accountId)) throw invalid('accountId');
      return agy.setActive(body.accountId);
    };
    case 'POST /agy/usage/refresh': return () => agy.refreshUsage();
  }

  const match = /^\/agy\/enrollments\/([^/]+)(\/code)?$/u.exec(route);
  if (!match || !enrollmentId.test(match[1])) return null;
  const [, id, codeRoute] = match;
  if (!codeRoute && method === 'GET') return () => agy.read(id);
  if (!codeRoute && method === 'DELETE') return () => agy.cancel(id);
  if (codeRoute && method === 'POST') return ({ body }) => {
    // 与引擎收码契约一致。一次性值仅随本次调用传给引擎。
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!code || [...code].length > 4096 || /[\p{Cc}\p{Cs}]/u.test(code)) throw invalid('code');
    return agy.submit(id, code);
  };
  return null;
}

module.exports = { agyRoute, saveAgyStep };
