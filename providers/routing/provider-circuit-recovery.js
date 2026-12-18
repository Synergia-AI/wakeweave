// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 只因断网跳的闸，网通了自己合上。别的原因（被拒、额度、站点坏了）跳的，仍旧等人来合。
// 断没断网不看错误文案，直接去敲线路的门：每一站都没有任何 HTTP 回音才算断网；回 404、401 也是网通。

const RECHECK_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;
const CONFIRMATIONS = 2;
const FLAP_WINDOW_MS = 60 * 60 * 1000;
const MAX_CONFIRMATIONS = 40;

function stationOrigins(providers) {
  const origins = new Set();
  for (const provider of providers || []) {
    try { origins.add(new URL(provider.url).origin); } catch { /* 地址写坏的站不拿来量网 */ }
  }
  return [...origins];
}

function createNetworkProbe({ origins, request, timeoutMs = PROBE_TIMEOUT_MS }) {
  async function answers(origin) {
    try {
      const response = await request(origin, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) }, 'verify');
      await response.body?.cancel?.();
      return true;
    } catch (error) {
      // 拒绝跳转说明对面已经回话了
      return error?.code === 'MODEL_REDIRECT_BLOCKED';
    }
  }
  return async () => {
    const list = origins();
    if (!list.length) return undefined;                      // 没有可量的站：说不准，不当断网
    return (await Promise.all(list.map(answers))).some(Boolean);
  };
}

function createCircuitRecovery({ circuit, reachable, onRecovered = () => {}, log = () => {}, now = Date.now,
  recheckMs = RECHECK_MS, schedule = setTimeout, cancel = clearTimeout }) {
  let timer = null;
  let running = false;
  let closed = false;
  let seen = 0;
  let resets = [];

  // 网络时断时续时，每合一次就多等一倍，免得反复合上、反复撞墙。
  const needed = () => Math.min(MAX_CONFIRMATIONS,
    CONFIRMATIONS * 2 ** resets.filter(at => now() - at < FLAP_WINDOW_MS).length);

  function stop() {
    if (timer) cancel(timer);
    timer = null;
  }
  function watch() {
    if (closed || timer || running || !circuit.networkTrip()) return;
    timer = schedule(() => { timer = null; void check(); }, recheckMs);
    timer?.unref?.();
  }
  async function check() {
    if (closed || running) return;
    running = true;
    try {
      const trip = circuit.networkTrip();
      if (!trip) { seen = 0; return; }                       // 人已经手工合上了
      seen = await reachable() === true ? seen + 1 : 0;
      if (closed || seen < needed()) return;
      seen = 0;
      if (!circuit.reset(trip.trippedAt)) return;
      resets = [...resets.filter(at => now() - at < FLAP_WINDOW_MS), now()];
      log(`[circuit] 网通了，自己合上（${trip.trippedAt} 因断网跳闸）`);
      await onRecovered(trip);
    } catch (error) {
      log(`[circuit] 自己合闸没做成，下一拍再试：${error?.code || error?.name || 'Error'}`);
    } finally {
      running = false;
      watch();
    }
  }
  return { watch, check, close() { closed = true; stop(); } };
}

module.exports = { createCircuitRecovery, createNetworkProbe, stationOrigins };
