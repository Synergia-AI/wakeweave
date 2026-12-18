// SPDX-License-Identifier: AGPL-3.0-only
const codes = new Set([
  'unauthenticated', 'forbidden', 'csrf', 'not_found', 'conflict', 'in_use',
  'config_invalid', 'invalid', 'verify_failed', 'rate_limited', 'not_implemented', 'internal', 'network',
  'bot_limits_conflict', 'bot_limits_invalid', 'bot_limits_value', 'bot_limits_unavailable',
]);

export class ApiError extends Error {
  constructor(code, details, status, field) {
    super(code);
    this.code = code;
    this.details = details;
    this.status = status;
    this.field = field;
  }
}

export function errorText(error, t) {
  const code = codes.has(error?.code) ? error.code : 'internal';
  const details = error?.details;
  if (code === 'config_invalid') {
    return Number.isInteger(details?.position)
      ? t('error.configPosition', { position: details.position })
      : t('error.config_invalid', { field: error.field });
  }
  if (code === 'invalid' && error.field === 'ownerId') return t('error.ownerId');
  if (code === 'invalid' && error.field === 'botToken') return t('error.botToken');
  if (code === 'verify_failed' && error.field === 'botToken') return t('error.telegramVerify');
  if (code === 'verify_failed' && details?.needsProbeModel) return t('station.probeNeeded');
  if (code === 'rate_limited' && Number.isFinite(details?.retryAfterSec)) {
    return t('error.retry', { seconds: Math.max(0, Math.ceil(details.retryAfterSec)) });
  }
  if (code === 'in_use' && Array.isArray(details?.usedBy)) {
    const names = ['main', 'group', 'background']
      .filter(name => details.usedBy.includes(name))
      .map(name => t(`chain.${name}`));
    if (names.length) return t('error.usedBy', { chains: names.join(t('list.separator')) });
  }
  return t(`error.${code}`);
}

export function createApi({ fetcher = globalThis.fetch, onUnauthorized = () => {} } = {}) {
  let csrfToken = null;
  async function request(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET') headers['X-Console-CSRF'] = csrfToken ?? '';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetcher(`/api/v1${path}`, {
        method, credentials: 'same-origin', cache: 'no-store', headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError('network');
    }
    if (response.status === 401) {
      csrfToken = null;
      onUnauthorized();
    }
    const payload = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = response.status === 401 ? 'unauthenticated' : payload?.error?.code;
      throw new ApiError(codes.has(code) ? code : 'internal', payload?.error?.details, response.status, payload?.error?.field);
    }
    if (path === '/session') csrfToken = payload?.csrfToken ?? null;
    return payload;
  }
  return { request };
}
