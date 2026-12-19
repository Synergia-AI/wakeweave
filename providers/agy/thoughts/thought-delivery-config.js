// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * thought-delivery-config.js —— AGY 思考链推到 Telegram 私聊的三路独立开关持久化。
 *
 * 三条车道各自独立：dm（私聊）、heartbeat（心跳）、group（群聊）。
 * 默认值：dm=true、heartbeat=true、group=false（可在 config.agyMain.thoughtDelivery 调整基线，
 * 磁盘上的 .agy-thought-delivery.json 覆盖基线，权限 0600，tmp+rename 原子写）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

const THOUGHT_LANES = Object.freeze(['dm', 'heartbeat', 'group']);
const DEFAULT_THOUGHT_DELIVERY = Object.freeze({ dm: true, heartbeat: true, group: false });
const THOUGHT_DELIVERY_FILE_NAME = '.agy-thought-delivery.json';

function normalizeBaseDefaults(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    dm: typeof src.dm === 'boolean' ? src.dm : DEFAULT_THOUGHT_DELIVERY.dm,
    heartbeat: typeof src.heartbeat === 'boolean' ? src.heartbeat : DEFAULT_THOUGHT_DELIVERY.heartbeat,
    group: typeof src.group === 'boolean' ? src.group : DEFAULT_THOUGHT_DELIVERY.group,
  };
}

function readPersistedState(file, defaults, log) {
  const base = { ...defaults, updatedAt: null };
  if (!file) return base;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
    for (const lane of THOUGHT_LANES) {
      if (typeof parsed[lane] === 'boolean') base[lane] = parsed[lane];
    }
    if (typeof parsed.updatedAt === 'string' && parsed.updatedAt) base.updatedAt = parsed.updatedAt;
    return base;
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log(`[thought-delivery] 开关文件读取失败，回退默认配置：${diagnosticError(error)}`);
    }
    return base;
  }
}

function saveStateAtomic(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const body = JSON.stringify({ v: 1, dm: state.dm, heartbeat: state.heartbeat, group: state.group, updatedAt: state.updatedAt }, null, 2) + '\n';
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch (_) { /* ignore */ }
  fs.renameSync(tmp, file);
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('思考推送开关参数必须是对象');
  }
  const keys = Object.keys(patch);
  if (!keys.length) throw new Error('至少要指定一条车道（dm / heartbeat / group）');
  const next = {};
  for (const key of keys) {
    if (!THOUGHT_LANES.includes(key)) {
      throw new Error(`思考推送车道只能是 ${THOUGHT_LANES.join(' / ')}，收到 ${key}`);
    }
    if (typeof patch[key] !== 'boolean') {
      throw new Error(`车道 ${key} 的开关值必须是布尔值`);
    }
    next[key] = patch[key];
  }
  return next;
}

function createThoughtDeliveryConfig({ file, defaults = null, now = Date.now, log = () => {} } = {}) {
  const baseDefaults = normalizeBaseDefaults(defaults);
  let state = readPersistedState(file, baseDefaults, log);

  function get() {
    return { dm: state.dm, heartbeat: state.heartbeat, group: state.group, updatedAt: state.updatedAt };
  }

  function isEnabled(lane) {
    if (!THOUGHT_LANES.includes(lane)) return false;
    return Boolean(state[lane]);
  }

  function set(patch) {
    const clean = validatePatch(patch);
    const previous = get();
    const next = {
      ...state,
      ...clean,
      updatedAt: new Date(now()).toISOString(),
    };
    if (file) saveStateAtomic(file, next);
    state = next;
    return { previous, ...get() };
  }

  return {
    file,
    get,
    isEnabled,
    set,
    describe: get,
  };
}

module.exports = {
  THOUGHT_LANES,
  DEFAULT_THOUGHT_DELIVERY,
  THOUGHT_DELIVERY_FILE_NAME,
  createThoughtDeliveryConfig,
};
