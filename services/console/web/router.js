// SPDX-License-Identifier: AGPL-3.0-only
const routes = new Set(['login', 'claim', 'setup', 'telegram', 'stations', 'chains', 'botLimits', 'persona', 'status', 'agy']);

export function resolveRoute(hash, session) {
  if (!session.passwordSet) return 'claim';
  if (!session.authenticated) return 'login';
  const name = hash.slice(1);
  if (name === 'telegram' && !session.setupComplete) return 'setup';
  if (!routes.has(name) || name === 'claim' || name === 'login' || (name === 'botLimits' && !session.botLimitsEnabled)) {
    return session.setupComplete ? 'status' : 'setup';
  }
  return name;
}
