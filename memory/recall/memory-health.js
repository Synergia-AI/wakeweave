// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

async function probeHealth({ baseUrl: base, principal, token }, fetchImpl) {
  const authorization = token && 'Bearer ' + token;
  const unknown = { mode: null, writable: null };
  const options = {
    headers: { ...(principal && { 'X-Hub-Principal': principal }), 'X-Hub-Context': 'dm',
      ...(authorization && { Authorization: authorization }) },
    redirect: 'error',
    signal: AbortSignal.timeout(2500),
  };
  async function instance() {
    try {
      const response = await fetchImpl(base + '/api/status', options);
      if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type') || '')) {
        await response.body?.cancel();
        return unknown;
      }
      const { instance } = await response.json();
      if (!['example', 'configured'].includes(instance?.mode) || typeof instance.writable !== 'boolean') return unknown;
      return { mode: instance.mode, writable: instance.writable };
    } catch {
      return unknown;
    }
  }
  try {
    const response = await fetchImpl(base + '/api/search?q=connectivity-probe&mode=fts&limit=1', options);
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      return { backend: 'hub', connection: 'rejected', ...unknown };
    }
    const connected = response.ok && /^application\/json\b/i.test(response.headers.get('content-type') || '');
    return { backend: 'hub', connection: connected ? 'connected' : 'unavailable',
      ...(connected ? await instance() : unknown) };
  } catch {
    return { backend: 'hub', connection: 'unavailable', ...unknown };
  }
}

module.exports = { probeHealth };
