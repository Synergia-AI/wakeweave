// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-account-usage-policy.js —— 额度读数参与换号的两处决定
 *
 *   verifyQuota(sw, from, group)：撞到额度报错后先核实。读数开着、现役号在池里 → 查一次现役号（reason 'quota'），
 *     看当前模型所在组：都还剩 ≥ 10% → 'available'（调用方按拥挤处理）；有桶 < 10% → 'exhausted'（until = 那些桶最晚的重置时刻）；
 *     读数失败、没开、没有这个组 → 'unknown'（调用方照旧：从报错里读恢复时间，读不出按缺省冷却）。
 *   maybeEarlySwitch(sw, reading)：任何一次新鲜的读数之后（核实那一次除外），当前组 5 小时和每周剩余里较小的那个低于 earlySwitchBelow、
 *     池里有别的号在这个组没冷却且有当前模型 → 在两轮之间换过去（等回合和换窗结束，不打断），原因记 early；
 *     原号在这个组冷却到那个桶的重置时刻（读不出按缺省冷却）。没有别的号就什么都不做。换号没成也什么都不退（原号还能用）。
 * sw 是 AgyAccountSwitcher（读它的 cfg、pool、usage、connection 和换号方法）；这里没有自己的状态。
 */

const { AgyBusyError } = require('../acp/agy-acp-client.js');
const { judgeQuota, lowestRemaining, percent } = require('./agy-account-usage.js');
const { modelGroupOf, groupLabel } = require('./agy-model-groups.js');

async function verifyQuota(sw, from, group) {
  if (!sw.usage.enabled || !sw.pool.has(from)) return { verdict: 'unknown' };
  const out = await sw.usage.refresh('quota');
  if (!out.ok) return { verdict: 'unknown', error: out.error };
  if (out.reading.account !== from) return { verdict: 'unknown', error: 'account-mismatch' };
  return judgeQuota(out.reading, group);
}

/** 「95%／96%」：核实结论里 5 小时和每周的剩余（只有每周桶的组只写一个）。 */
function remainingText(verdict) {
  const r = (verdict && verdict.remaining) || {};
  const parts = [];
  if ('5h' in r) parts.push(percent(r['5h']));
  if ('weekly' in r) parts.push(percent(r.weekly));
  for (const [key, value] of Object.entries(r)) if (key !== '5h' && key !== 'weekly') parts.push(percent(value));
  return parts.join('／') || '未知';
}

/** 核实下来不是真的用尽：把原来的额度报错换成拥挤报错往上抛（按拥挤落账），原文留在 message 和 raw 里。 */
function busyErrorFrom(error) {
  const busy = new AgyBusyError(`读数显示额度还够，按拥挤处理：${String(error && error.message || error || '').slice(0, 200)}`, {
    code: 'AGY_BUSY', phase: error && error.phase || 'running', raw: error && error.raw || null, cause: error,
  });
  return busy;
}

function maybeEarlySwitch(sw, reading) {
  const cfg = sw.cfg.usage || {};
  const below = Number(cfg.earlySwitchBelow);
  if (!sw.usage.enabled || !(below > 0) || sw.running || sw.isStopped()) return null;
  const now = sw.now();
  if (!reading || !reading.at || now - reading.at > cfg.freshMs) return null;
  const from = sw.pool.active();
  if (!sw.pool.has(from) || reading.account !== from) return null;
  const modelId = sw.modelId();
  const group = modelGroupOf(modelId);
  const low = lowestRemaining(reading, group);
  if (!low || low.remaining >= below) return null;
  const next = sw.pool.pickNext(modelId, now);
  if (!next) {
    sw.log(`${from} 在 ${groupLabel(group)} 组只剩 ${percent(low.remaining)}，但池里没有别的号能换，先不动`);
    return null;
  }
  return sw.track((async () => {
    // 两轮之间才换：等回合和换窗结束（最多 idleWaitMs），等不到就算了，下一次读数再说
    const idle = await sw.waitIdle();
    if (!idle.ok || sw.running || sw.pool.active() !== from) return;
    const before = sw.connection.quotaCooldownUntil;
    sw.hold();
    const out = await sw.runSwitch(next, { reason: 'early', from, quiet: true });
    if (!out.ok) { sw.connection.setQuotaCooldown(before); return; }
    const until = low.resetAt && low.resetAt > sw.now() ? low.resetAt : sw.now() + sw.pool.cooldownMs;
    const mark = sw.pool.markUntil(from, group, until, { reason: `early:${low.window}:${percent(low.remaining)}`, basis: low.resetAt ? 'usage' : 'default' });
    sw.announce({ from, mark, to: next, reason: 'early', resent: false });
  })());
}

module.exports = { verifyQuota, remainingText, busyErrorFrom, maybeEarlySwitch };
