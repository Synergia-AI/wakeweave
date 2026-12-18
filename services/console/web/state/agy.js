// SPDX-License-Identifier: AGPL-3.0-only
const pending = new Set(['starting', 'awaiting-code', 'verifying']);

export function shouldPoll(enrollment) {
  return pending.has(enrollment?.state);
}

export function acceptsCode(enrollment) {
  return enrollment?.state === 'awaiting-code';
}

export function loginHref(enrollment) {
  const url = enrollment?.loginUrl;
  return acceptsCode(enrollment) && typeof url === 'string'
    && /^https:\/\/accounts\.google\.com\/[^\s\\\p{Cc}]+$/u.test(url) ? url : null;
}

export function pollDelay(previous = 0, progressed = false) {
  return progressed || !previous ? 2000 : Math.min(previous * 2, 10_000);
}

export function switchIntent(armed, id) {
  return armed === id ? { armed: null, accountId: id } : { armed: id, accountId: null };
}
