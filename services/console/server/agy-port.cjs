// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { ConsoleError } = require('./errors.cjs');

const states = new Set(['starting', 'awaiting-code', 'verifying', 'done', 'failed', 'expired', 'cancelled']);
const reasons = new Set([
  'helper-unreachable', 'login-start-failed', 'login-url-timeout', 'screen-unrecognized',
  'code-rejected', 'credentials-incomplete', 'main-account', 'duplicate', 'enroll-failed',
  'pool-write-failed', 'pool-conflict', 'engine-restarted', 'expired', 'cancelled', 'internal',
]);
const enrollmentErrors = {
  forbidden: 'forbidden', busy: 'conflict', 'not-found': 'not_found',
  'wrong-state': 'conflict', 'bad-code': 'invalid', 'pool-write-failed': 'verify_failed', internal: 'internal',
};
const accountErrors = {
  '会话管理请求未通过 owner ACL': 'forbidden',
  'accountId 不合格': 'invalid',
  '换号没成：这个号不在池里': 'not_found',
  '换号没成：正在换号，稍后再点': 'conflict',
  '换号没成：agy 正忙（回合或换窗还没结束），稍后再点': 'conflict',
  '换号没成：旧的 agy 进程还没退干净，稍后再点': 'conflict',
  '额度读数没开（agyMain.accounts.usage.enabled）': 'verify_failed',
};
const unavailableErrors = new Set([
  'unavailable', '当前 engine 不支持换号', '当前 engine 不支持查额度',
  '没有启用号池（agyMain.accounts）', '换号没成：引擎正在停机',
]);
const enrollmentId = /^e-[0-9a-f]{16}$/u;
const accountId = /^[a-z0-9_-]{1,32}$/u;
const unavailable = Object.freeze({ state: 'unavailable' });
const iso = value => Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : null;
const string = value => typeof value === 'string' ? value : null;
const records = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];

function projectEnrollment(view, showLink) {
  if (typeof view?.enrollmentId !== 'string' || !enrollmentId.test(view.enrollmentId) || !states.has(view.state)) return unavailable;
  const { state, error, loginUrl } = view;
  const date = typeof view.expiresAt === 'string' ? iso(Date.parse(view.expiresAt)) : null;
  return {
    id: view.enrollmentId,
    state,
    loginUrl: showLink && state === 'awaiting-code' && typeof loginUrl === 'string'
      && /^https:\/\/accounts\.google\.com\/[^\s\\\p{Cc}]+$/u.test(loginUrl) ? loginUrl : null,
    expiresAt: date === view.expiresAt ? date : null,
    error: error ? { reason: reasons.has(error.reason) ? error.reason : 'internal' } : null,
  };
}

function projectAccounts(pool) {
  return records(pool.pool).filter(item => typeof item.id === 'string' && accountId.test(item.id)).map(item => {
    const usageAt = iso(item.usage?.at);
    return {
      id: item.id, label: string(item.label) || item.id, active: item.id === pool.active, usageAt,
      usage: usageAt === null ? null : { groups: records(item.usage.groups).map(group => ({
        name: string(group.name) || string(group.key),
        buckets: records(group.buckets).map(bucket => ({
          window: string(bucket.window) || string(bucket.id),
          remaining: Number.isFinite(bucket.remaining) && bucket.remaining >= 0 && bucket.remaining <= 1 ? bucket.remaining : null,
          resetAt: iso(bucket.resetAt),
        })),
      })) },
    };
  });
}

function mappedError(table, error, fallback) {
  throw new ConsoleError(typeof error === 'string' && Object.hasOwn(table, error) ? table[error] : fallback);
}

// AgyPort 只记控制台见过的最近登记 ID。号池和登记生命周期由引擎管理。
function createAgyPort(rpc, readConfig) {
  let latestId = null;

  async function request(op, payload) {
    let reply;
    try {
      reply = await rpc(op, payload);
    } catch {
      return unavailable;
    }
    return !reply || reply.code === 'ENGINE_MAINTENANCE' || unavailableErrors.has(reply.error) ? unavailable : reply;
  }

  async function enroll(op, payload) {
    const reply = await request(op, payload);
    if (reply === unavailable) return reply;
    const begin = op === 'begin_agy_enrollment';
    // 交码回应只允许固定字段和原因编号。屏幕、异常文字及登录链接都可能回带输入。
    const view = projectEnrollment(reply.enrollment, op !== 'submit_agy_enrollment_code');
    if (begin && (reply.ok || reply.error === 'busy') && view !== unavailable) latestId = view.id;
    if (!reply.ok) mappedError(enrollmentErrors, reply.error, 'internal');
    return view;
  }

  async function account(op, payload) {
    const reply = await request(op, payload);
    if (reply !== unavailable && !reply.ok) mappedError(accountErrors, reply.error, 'verify_failed');
    return reply;
  }

  const read = id => enroll('read_agy_enrollment', { enrollmentId: id });
  return {
    async get() {
      const reply = await request('describe_models');
      if (reply !== unavailable && !reply.ok) mappedError(accountErrors, reply.error, 'internal');
      const main = reply.agyMain;
      const config = main && readConfig?.().agyMain;
      const configured = !readConfig || (config?.enabled === true && config.accounts?.enabled === true && Array.isArray(config.accounts.pool));
      if (!main || !configured) {
        return { available: false, accounts: [], enrollment: null,
          reason: reply === unavailable ? 'engine-unavailable' : 'pool-disabled' };
      }
      // 空池没有换号器，也就没有 accounts 字段。登记可以从这里加入第一号。
      const pool = main.accounts;
      const id = latestId;
      let enrollment = id ? await read(id).catch(error => {
        if (error.status !== 404) throw error;
        if (latestId === id) latestId = null;
        return null;
      }) : null;
      if (enrollment === unavailable) enrollment = null;
      return { available: true, accounts: pool?.enabled ? projectAccounts(pool) : [], enrollment };
    },
    begin: () => enroll('begin_agy_enrollment'),
    read,
    submit: (id, code) => enroll('submit_agy_enrollment_code', { enrollmentId: id, code }),
    cancel: id => enroll('cancel_agy_enrollment', { enrollmentId: id }),
    async setActive(id) {
      const reply = await account('set_agy_account', { accountId: id });
      if (reply === unavailable) return reply;
      return { active: id, unchanged: reply.unchanged === true };
    },
    async refreshUsage() {
      const reply = await account('refresh_agy_usage');
      if (reply === unavailable) return reply;
      if (reply.usageOk !== true) throw new ConsoleError('verify_failed');
      return { ok: true };
    },
  };
}

module.exports = { createAgyPort, enrollmentId, accountId };
