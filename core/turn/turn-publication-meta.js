// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../contracts/diagnostic-error.cjs');

function outputRouteFromProviderMeta(meta) {
  const station = String(meta?.station || meta?.provider || '').trim();
  const stationLabel = String(meta?.stationLabel || station).trim();
  const model = String(meta?.model || '').trim();
  if (!station && !stationLabel && !model) return null;
  return {
    station: station || null,
    stationLabel: stationLabel || station || null,
    model: model || null,
  };
}

function mergeOutputRoutes(...routeGroups) {
  const merged = [];
  for (const route of routeGroups.flat().filter(Boolean)) {
    const normalized = {
      station: route.station ? String(route.station) : null,
      stationLabel: route.stationLabel ? String(route.stationLabel) : null,
      model: route.model ? String(route.model) : null,
    };
    const previous = merged.at(-1);
    if (previous
      && previous.station === normalized.station
      && previous.stationLabel === normalized.stationLabel
      && previous.model === normalized.model) continue;
    merged.push(normalized);
  }
  return merged;
}

function foregroundPublicationMeta(communication, frozen, historyCommitMode) {
  if (!communication) return {};
  const plan = communication.commit(frozen);
  // This identifies the actual history branch, not proof that the same causal
  // IDs never appeared before a rewind or that no remote send ever happened.
  // Keep transport observations outside the immutable publication plan: its
  // exact bytes are stored by deferred receipts and must survive replay.
  // 他这一轮改的心跳账另放一格（不进 plan——plan 的字节要原样经得起重放）。桥拿去折叠发给用户看。
  const heartbeatExperience = plan && frozen?.heartbeatExperience
    ? { turnId: plan.turnId, heartbeatExperience: structuredClone(frozen.heartbeatExperience) } : null;
  return { publicationPlan: plan, ...(plan == null ? {} : { publicationHistoryCommitMode: historyCommitMode }),
    ...(heartbeatExperience ? { heartbeatExperienceNote: heartbeatExperience } : {}) };
}

function reportResultMeta(callback, meta, log = () => {}) {
  if (typeof callback !== 'function') return;
  try {
    callback(meta);
  } catch (error) {
    // 路由标签是观察面，绝不能因为终端观察者自身报错把已经成功、已经落盘的
    // 正文改判为 ask 失败，更不能触发 durable retry 重跑真实工具。
    log(`[output-route] 结果观察回调失败，正文照常交付：${diagnosticError(error)}`);
  }
}

module.exports = { outputRouteFromProviderMeta, mergeOutputRoutes, foregroundPublicationMeta, reportResultMeta };
