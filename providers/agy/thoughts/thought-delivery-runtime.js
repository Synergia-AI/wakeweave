// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * thought-delivery-runtime.js —— 协调 AGY 思考链的抢跑预翻译、终稿触发、脱敏与推送事件发射。
 *
 * 原则：
 * 1) 抢跑（maybePretranslate）：当本轮首次开始吐正文或发生工具停顿时，对当前非空思考提前异步翻译；
 *    与终稿共享同一个 inFlight Promise，回复写完历史时译文大概率已就绪；
 * 2) 终稿唯一性（onAdoptedTurn）：只在 afterCommit 写完历史且 outcome ∈ ADOPTED_OUTCOMES 时触发推送；
 *    被打回/重抽/作废草稿绝不推给 Telegram；
 * 3) 不阻塞主回复：任何翻译/发送异常全部吞掉并记日志，绝不影响对话和游标。
 */

const path = require('node:path');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');
const { redactSensitiveText } = require('../../../safety/safety.cjs');
const { createThoughtDeliveryConfig, THOUGHT_DELIVERY_FILE_NAME } = require('./thought-delivery-config.js');
const { createThoughtTranslator, THOUGHT_TRANSLATIONS_FILE_NAME, sha256Hex } = require('./thought-translator.js');

const ADOPTED_OUTCOMES = new Set(['agy-accepted', 'agy-redraw-accepted']);
const MIN_PRETRANSLATE_CHARS = 20;

function resolveLane(record, hintLane) {
  if (hintLane === 'dm' || hintLane === 'group' || hintLane === 'heartbeat') return hintLane;
  const entry = record?.entry;
  if (entry === 'heartbeat') return 'heartbeat';
  if (entry === 'group') return 'group';
  return 'dm';
}

function createThoughtDeliveryRuntime({
  stateDir,
  configFile = null,
  cacheFile = null,
  defaults = null,
  host = null,
  candidates = null,
  requestChunk = undefined,
  emit = null,
  signal = null,
  now = Date.now,
  log = () => {},
} = {}) {
  const dir = stateDir || process.cwd();
  const config = createThoughtDeliveryConfig({
    file: configFile || path.join(dir, THOUGHT_DELIVERY_FILE_NAME),
    defaults,
    now,
    log,
  });
  const translator = createThoughtTranslator({
    cacheFile: cacheFile || path.join(dir, THOUGHT_TRANSLATIONS_FILE_NAME),
    host,
    candidates,
    ...(requestChunk ? { requestChunk } : {}),
    now,
    log,
  });
  const pretranslatedShas = new WeakMap();
  const pendingTasks = new Set();

  function track(promise) {
    pendingTasks.add(promise);
    promise.finally(() => pendingTasks.delete(promise));
    return promise;
  }

  function maybePretranslate(record, hintLane = null) {
    try {
      if (typeof emit !== 'function' || signal?.aborted) return false;
      if (!record || typeof record.thought !== 'string') return false;
      const thought = record.thought.trim();
      if (thought.length < MIN_PRETRANSLATE_CHARS) return false;
      const lane = resolveLane(record, hintLane);
      if (!config.isEnabled(lane)) return false;
      const sha = sha256Hex(record.thought);
      let seen = pretranslatedShas.get(record);
      if (!seen) {
        seen = new Set();
        pretranslatedShas.set(record, seen);
      }
      if (seen.has(sha)) return false;
      seen.add(sha);
      track(translator.translate(record.thought, { turnId: record.turnId || null, signal }).catch(() => {}));
      return true;
    } catch (_) {
      return false;
    }
  }

  async function onAdoptedTurn(record, { lane: hintLane = null, chatTitle = null } = {}) {
    try {
      if (typeof emit !== 'function' || signal?.aborted) return { delivered: false, reason: 'no-sink' };
      if (!record || !record.turnId) return { delivered: false, reason: 'no-turn' };
      if (!record.committed || !ADOPTED_OUTCOMES.has(record.outcome)) {
        return { delivered: false, reason: 'not-adopted' };
      }
      const rawThought = typeof record.thought === 'string' ? record.thought : '';
      if (!rawThought.trim()) return { delivered: false, reason: 'empty-thought' };
      const lane = resolveLane(record, hintLane);
      if (!config.isEnabled(lane)) return { delivered: false, reason: `lane-disabled:${lane}` };

      const tr = await translator.translate(rawThought, { turnId: record.turnId, signal });
      const payload = {
        v: 1,
        turnId: record.turnId,
        at: new Date(now()).toISOString(),
        lane,
        chatTitle: record.chatTitle || chatTitle || null,
        model: record.model || null,
        thought: redactSensitiveText(rawThought),
        thoughtChars: rawThought.length,
        translation: tr.translation || null,
        translationStatus: tr.status,
        translationError: tr.error || null,
        sourceSha256: tr.sourceSha256,
        translatedAt: tr.translatedAt || null,
      };
      await Promise.resolve(emit(payload));
      return { delivered: true, payload };
    } catch (error) {
      log(`[thought-delivery] 思考投递失败（不影响回复）：${diagnosticError(error)}`);
      return { delivered: false, reason: 'error' };
    }
  }

  function scheduleAdoptedTurn(record, meta = {}) {
    return track(onAdoptedTurn(record, meta));
  }

  function drain(timeoutMs = 1500) {
    if (!pendingTasks.size) return Promise.resolve();
    const all = Promise.allSettled([...pendingTasks]);
    if (!(timeoutMs > 0)) return all;
    let timer;
    return Promise.race([
      all,
      new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  return {
    config,
    translator,
    getConfig: () => config.get(),
    setConfig: (patch) => config.set(patch),
    describe: () => ({ ...config.get(), translationsFile: translator.cacheFile }),
    maybePretranslate,
    onAdoptedTurn,
    scheduleAdoptedTurn,
    drain,
  };
}

function attachThoughtDelivery(ex) {
  const stateDir = path.dirname(ex.stateFile);
  const tdCfg = ex.config?.thoughtDelivery || null;
  const sink = typeof ex.host?.onThoughtDelivery === 'function' ? (payload) => ex.host.onThoughtDelivery(payload) : null;
  ex.thoughtDelivery = createThoughtDeliveryRuntime({
    stateDir,
    configFile: tdCfg?.file || null,
    cacheFile: tdCfg?.translationsFile || null,
    defaults: tdCfg || null,
    host: ex.host,
    emit: sink,
    signal: ex.lifecycle?.signal || null,
    now: () => ex.now(),
    log: (message) => ex.log(message),
  });
  return ex.thoughtDelivery;
}

module.exports = {
  createThoughtDeliveryRuntime,
  attachThoughtDelivery,
  resolveLane,
};
