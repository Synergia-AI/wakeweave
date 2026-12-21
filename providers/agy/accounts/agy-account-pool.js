// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { accountFailure } = require('./agy-account-client.js');
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-account-pool.js —— agy 的小号池：池里有哪些号、现役是哪个、每个号在每个模型组冷却到什么时候、要不要重新登录、
 * 每个号看到过哪些模型、最近一次额度读数、最近一次换号
 * （多个 Gemini 小号自动换号；人类的大号不进池。 冷却改成按「号 × 模型组」记，加登录失效标记和额度读数）
 *
 * 状态归这里，落盘到引擎数据目录下的 .agy-account-pool.json（0600，临时文件加 rename 原子写）。格式（v2）：
 *   { v: 2, active: "acct1" | null,
 *     accounts: { "<id>": { cooldowns: { "<模型组>": { until: 毫秒, reason: 文字|null, basis: "retry-after"|"reset-at"|"default"|"usage"|"auth"|null } },
 *                           needsLogin: { at: 毫秒, reason: 文字|null } | null,
 *                           models: [模型 id]|null, modelsAt: ISO|null,
 *                           usage: { at: 毫秒|null（最近一次读成功的时刻）, groups: [规范化的组], error: 文字|null, errorAt: 毫秒|null } | null } },
 *     lastSwitch: { at: 毫秒, from: id|null, to: id, reason: "quota"|"early"|"auth"|"manual"|"model-missing", ok: bool, detail: 文字|null, ms: 数字|null } | null }
 * 旧格式（v1：每号一个 cooldownUntil，lastSwitch.at 是 ISO）照样能读，冷却当作对所有模型组生效；写回一律用新格式。
 * 池里有哪些号、顺序来自配置（accounts.pool），文件里没有的号按「没事过」起步，配置里没有的号读盘时丢掉。
 * 运行中加号：构造时可以给 beforeRead（列号、挑号、描述号池之前调一次，由 agy-account-roster.js 去看配置有没有新号），
 *   新号经 adoptRoster 进池：只许在原有顺序里插入新号，原有的号、现役、冷却、读数一概不动；删号、调顺序不归这里（要重启）。
 * active 可以是池外的 id（例如大号 _main，由小帮手报上来）：它不会被标冷却，也不会被 pickNext 选中。
 *
 * 规矩：粘住——当前号没出事就不换，冷却结束也不往回跳（只有出事之后才会 pickNext）；
 *   下一个号 = 现役之后按配置顺序轮着找（到头回到开头），跳过「当前模型所在组」冷却中的、跳过「已知没有当前模型」的；模型列表没见过的号不排除。
 * 给人类看的号名一律是 id（_main 是「大号」），配置里的 label 不显示（里面可能有邮箱）。
 * 依赖：fs 和 path；时钟和日志由调用方注入。没有别的依赖，不碰网络、不碰执行器。
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseQuotaRecovery } = require('./agy-quota-retry.js');
const { MODEL_GROUPS, modelGroupOf } = require('./agy-model-groups.js');
const { formatShanghai, formatShanghaiClock } = require('../../../core/time/shanghai-clock-format.js');

const POOL_FILE_NAME = '.agy-account-pool.json';
const POOL_VERSION = 2;
const ACCOUNT_ID_RE = /^[a-z0-9_-]{1,32}$/;
const GROUP_KEY_RE = /^[a-z0-9-]{1,32}$/;
// 登录失效的号冷却多久（之后照常可选；「需要重新登录」的标记留着，直到读数成功或人类手动选它）
const AUTH_COOLDOWN_MS = 3600 * 1000;

/** 给人类看的号名：池外的 _main 就是人类的大号，其余就是 id。 */
const accountName = (id) => (id === '_main' ? '大号' : id || null);

const blankAccount = () => ({ cooldowns: {}, needsLogin: null, models: null, modelsAt: null, usage: null });
const positive = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : 0; };
const msOf = (value) => (typeof value === 'string' ? Date.parse(value) : Number(value));
const text200 = (value) => (typeof value === 'string' ? value.slice(0, 200) : null);

function loadCooldowns(s) {
  const out = {};
  if (s.cooldowns && typeof s.cooldowns === 'object' && !Array.isArray(s.cooldowns)) {
    for (const [group, c] of Object.entries(s.cooldowns)) {
      if (!GROUP_KEY_RE.test(group) || !c || typeof c !== 'object') continue;
      const until = positive(c.until);
      if (until) out[group] = { until, reason: text200(c.reason), basis: typeof c.basis === 'string' ? c.basis : null };
    }
    return out;
  }
  // v1：一个号一个冷却，当作对所有模型组生效
  const until = positive(s.cooldownUntil);
  if (until) {
    for (const group of MODEL_GROUPS) {
      out[group] = { until, reason: text200(s.cooldownReason), basis: typeof s.cooldownBasis === 'string' ? s.cooldownBasis : null };
    }
  }
  return out;
}

function loadUsage(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    at: positive(u.at) || null,
    groups: Array.isArray(u.groups) ? u.groups : [],
    error: text200(u.error),
    errorAt: positive(u.errorAt) || null,
  };
}

class AgyAccountPool {
  constructor({ file, accounts, cooldownMs, now = () => Date.now(), log = () => {}, beforeRead = null }) {
    this.file = file;
    this.accounts = accounts.map((a) => ({ id: a.id, label: accountName(a.id) }));
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.log = log;
    this.beforeRead = typeof beforeRead === 'function' ? beforeRead : null;
    this.state = this.load();
  }

  /** 列号、挑号、描述号池之前：给运行中加号一个机会。出错只记日志，号池照旧。 */
  touch() {
    if (!this.beforeRead) return;
    try { this.beforeRead(); } catch (error) { this.log(`检查号池名单出错（号池照旧）：${diagnosticError(error)}`); }
  }

  /**
   * 运行中加号：ids 是配置里号池名单的新顺序。原有的号必须原样都在、相对顺序不变，否则什么都不做，返回 { ok:false, reason }；
   * 新号建空白记录（没冷却、没读数、不需要登录），排在名单里的位置，落盘。返回 { ok:true, added:[id] }。
   */
  adoptRoster(ids) {
    const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && ACCOUNT_ID_RE.test(id) && id !== '_main') : [];
    if (new Set(list).size !== list.length) return { ok: false, reason: 'duplicate' };
    const current = this.accounts.map((a) => a.id);
    if (current.some((id) => !list.includes(id))) return { ok: false, reason: 'removed' };
    const kept = list.filter((id) => current.includes(id));
    if (kept.some((id, i) => id !== current[i])) return { ok: false, reason: 'reordered' };
    const added = list.filter((id) => !current.includes(id));
    if (!added.length) return { ok: true, added };
    for (const id of added) this.state.accounts[id] = blankAccount();
    this.accounts = list.map((id) => ({ id, label: accountName(id) }));
    this.save();
    return { ok: true, added };
  }

  load() {
    const state = { v: POOL_VERSION, active: null, accounts: {}, lastSwitch: null };
    for (const a of this.accounts) state.accounts[a.id] = blankAccount();
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error && error.code !== 'ENOENT') this.log(`号池状态文件读不了（${diagnosticError(error)}），按空池起步`);
      return state;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
    if (typeof raw.active === 'string' && ACCOUNT_ID_RE.test(raw.active)) state.active = raw.active;
    const saved = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {};
    for (const a of this.accounts) {
      const s = saved[a.id];
      if (!s || typeof s !== 'object') continue;
      const login = s.needsLogin && typeof s.needsLogin === 'object' ? s.needsLogin : null;
      state.accounts[a.id] = {
        cooldowns: loadCooldowns(s),
        needsLogin: login ? { at: positive(login.at) || null, reason: text200(login.reason) } : null,
        models: Array.isArray(s.models) ? [...new Set(s.models.filter((m) => typeof m === 'string' && m))] : null,
        modelsAt: typeof s.modelsAt === 'string' ? s.modelsAt : null,
        usage: loadUsage(s.usage),
      };
    }
    const sw = raw.lastSwitch;
    if (sw && typeof sw === 'object' && typeof sw.to === 'string') {
      state.lastSwitch = {
        at: positive(msOf(sw.at)) || null,
        from: typeof sw.from === 'string' ? sw.from : null,
        to: sw.to,
        reason: typeof sw.reason === 'string' ? sw.reason : null,
        ok: sw.ok === true,
        detail: text200(sw.detail),
        ms: sw.ms !== null && Number.isFinite(Number(sw.ms)) ? Number(sw.ms) : null,
      };
    }
    return state;
  }

  /** 原子写：同目录临时文件（0600）加 rename。失败只记日志，状态还在内存里。 */
  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try { fs.chmodSync(this.file, 0o600); } catch (_) { /* ignore */ }
      return true;
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
      this.log(`号池状态落盘失败（不影响这一轮）：${diagnosticError(error)}`);
      return false;
    }
  }

  ids() { this.touch(); return this.accounts.map((a) => a.id); }
  has(id) { this.touch(); return typeof id === 'string' && Boolean(this.state.accounts[id]); }
  label(id) { return accountName(id); }
  active() { return this.state.active; }

  /** 小帮手报上来的现役号（可以是池外的 _main）。和记着的不一样就改。 */
  adoptActive(id) {
    if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id) || this.state.active === id) return false;
    this.state.active = id;
    this.save();
    return true;
  }

  // ── 冷却（按号 × 模型组）──

  /** 这个号在 group 组冷却到什么时候（没在冷却返回 0）。 */
  cooldownUntil(id, group, now = this.now()) {
    const c = this.state.accounts[id]?.cooldowns?.[group];
    return c && c.until > now ? c.until : 0;
  }

  /** group 给了：这个组在不在冷却；没给：有没有任何一个组在冷却。 */
  inCooldown(id, now = this.now(), group = null) {
    const a = this.state.accounts[id];
    if (!a) return false;
    if (group) return this.cooldownUntil(id, group, now) > 0;
    return Object.values(a.cooldowns).some((c) => c.until > now);
  }

  /** 定死：这个号在 group 组冷却到 until。池外的号不记，返回 null。 */
  markUntil(id, group, until, { reason = null, basis = null } = {}) {
    const a = this.state.accounts[id];
    if (!a || !positive(until)) return null;
    a.cooldowns[group] = { until: Number(until), reason: reason ? String(reason).slice(0, 200) : null, basis };
    this.save();
    return { until: Number(until), basis, group };
  }

  /**
   * 额度用完了（读数没有核实的那条路）：这个号在 group 组冷却。恢复时间读得出来就按它，读不出来用 accountCooldownMs，不猜。
   * 池外的号（_main 或没记着）不记，返回 null。
   */
  markQuota(id, error, now = this.now(), group = modelGroupOf(null)) {
    if (!this.state.accounts[id]) return null;
    const parsed = parseQuotaRecovery(error, now);
    return this.markUntil(id, group, parsed ? parsed.until : now + this.cooldownMs, {
      reason: String(error && error.message || error || 'quota'),
      basis: parsed ? parsed.basis : 'default',
    });
  }

  /** 登录失效：标「需要重新登录」，所有模型组冷却 AUTH_COOLDOWN_MS（已有更晚的冷却不缩短）。池外的号不记，返回 null。 */
  markAuth(id, error, now = this.now()) {
    const a = this.state.accounts[id];
    if (!a) return null;
    const until = now + AUTH_COOLDOWN_MS;
    const reason = String(error && error.message || error || 'auth').slice(0, 200);
    for (const group of MODEL_GROUPS) {
      if (!a.cooldowns[group] || a.cooldowns[group].until < until) a.cooldowns[group] = { until, reason, basis: 'auth' };
    }
    a.needsLogin = { at: now, reason };
    this.save();
    return { until };
  }

  needsLogin(id) { return Boolean(this.state.accounts[id]?.needsLogin); }

  /** 证明这个号的登录是好的（读数成功）：清掉「需要重新登录」和登录失效那段冷却。 */
  clearNeedsLogin(id) {
    const a = this.state.accounts[id];
    if (!a || !a.needsLogin) return false;
    a.needsLogin = null;
    for (const [group, c] of Object.entries(a.cooldowns)) if (c.basis === 'auth') delete a.cooldowns[group];
    this.save();
    return true;
  }

  // ── 模型 ──

  /** 记下这个号最近一次看到的可用模型列表。空列表不算（agy 没报）；池外的号不记。 */
  noteModels(id, models, now = this.now()) {
    const a = this.state.accounts[id];
    if (!a || !Array.isArray(models) || !models.length) return false;
    const list = [...new Set(models.map(String))].sort();
    const same = Array.isArray(a.models) && a.models.length === list.length && a.models.every((m, i) => m === list[i]);
    a.modelsAt = new Date(now).toISOString();
    if (same) return false;
    a.models = list;
    this.save();
    return true;
  }

  /** true / false / 'unknown'：这个号已知的模型列表里有没有 modelId；没见过列表就是 unknown。 */
  modelFit(id, modelId) {
    const a = this.state.accounts[id];
    if (!a || !Array.isArray(a.models) || !a.models.length || !modelId) return 'unknown';
    return a.models.includes(modelId);
  }

  // ── 额度读数 ──

  /** 记下这个号的一次读数。成功：{ at, groups }；失败：{ at, error }（之前那次成功的读数和它的时刻留着）。池外的号不记。 */
  noteUsage(id, { at, groups = null, error = null }) {
    const a = this.state.accounts[id];
    if (!a) return false;
    const prev = a.usage || { at: null, groups: [], error: null, errorAt: null };
    a.usage = error
      ? { ...prev, error: String(error).slice(0, 200), errorAt: at }
      : { at, groups: Array.isArray(groups) ? groups : [], error: null, errorAt: null };
    this.save();
    return true;
  }

  usageOf(id) {
    const u = this.state.accounts[id]?.usage;
    return u ? { ...u, groups: u.groups.slice() } : null;
  }

  // ── 挑号 ──

  /**
   * 下一个能用的号：现役之后按配置顺序轮着找，跳过现役自己、当前模型所在组冷却中的、已知没有 modelId 的。没有返回 null。
   * 现役不在池里（_main、没记着）就从池头开始。
   */
  pickNext(modelId, now = this.now()) {
    const group = modelGroupOf(modelId);
    const ids = this.ids();
    const from = ids.indexOf(this.state.active);
    for (let step = 1; step <= ids.length; step += 1) {
      const id = ids[(from + step + ids.length) % ids.length];
      if (id === this.state.active) continue;
      if (this.inCooldown(id, now, group)) continue;
      if (this.modelFit(id, modelId) === false) continue;
      return id;
    }
    return null;
  }

  /** 全都不能用时，最早哪个号恢复（只算有这个模型的、当前模型所在组正在冷却的）；没有这样的号返回 null。 */
  earliestRecovery(modelId, now = this.now()) {
    const group = modelGroupOf(modelId);
    let best = null;
    for (const id of this.ids()) {
      if (id === this.state.active || this.modelFit(id, modelId) === false) continue;
      const until = this.cooldownUntil(id, group, now);
      if (!until) continue;
      if (best === null || until < best) best = until;
    }
    return best;
  }

  /** 人类手动选了这个号：这是人类的决定，冷却照换，同时清掉它所有组的冷却和「需要重新登录」。不在池里返回 { ok: false }。 */
  manualSelect(id) {
    if (!this.has(id)) return { ok: false, reason: 'not-in-pool' };
    const a = this.state.accounts[id];
    if (Object.keys(a.cooldowns).length || a.needsLogin) {
      a.cooldowns = {};
      a.needsLogin = null;
      this.save();
    }
    return { ok: true, id };
  }

  /** 换号的结局：成功就把现役改成 to；失败现役不动。两种都记成「最近一次换号」（ok 区分）。 */
  recordSwitch({ at = this.now(), from = null, to, reason, ok, detail = null, ms = null }) {
    this.state.lastSwitch = { at: Number(at), from, to, reason, ok: Boolean(ok), detail: detail ? String(detail).slice(0, 200) : null, ms };
    if (ok) this.state.active = to;
    this.save();
  }

  /** 一个号此刻的状态（面板、配电室用）：需要重新登录 > 现役 > 当前模型所在组冷却中 > 没有当前模型 > 可用。 */
  stateOf(id, now, modelId) {
    if (this.needsLogin(id)) return 'needs-login';
    if (this.state.active === id) return 'active';
    if (this.inCooldown(id, now, modelGroupOf(modelId))) return 'cooling';
    if (this.modelFit(id, modelId) === false) return 'no-model';
    return 'ready';
  }

  /**
   * 给面板和 describe() 用。modelId 是此刻选中的模型，用来判每个号满不满足、看哪个组的冷却。
   * pool 是定下的统一形状（每个号另带一份上次的读数 usage）；
   * accounts 保持旧格式兼容，cooldownUntil 使用当前模型所在组的 ISO 时间。
   */
  describe(now = this.now(), modelId = null) {
    this.touch();
    const group = modelGroupOf(modelId);
    const sw = this.state.lastSwitch;
    const activeCooldowns = (id) => {
      const out = {};
      for (const [g, c] of Object.entries(this.state.accounts[id].cooldowns)) if (c.until > now) out[g] = c.until;
      return out;
    };
    return {
      active: this.state.active,
      pool: this.accounts.map((a) => {
        const u = this.state.accounts[a.id].usage;
        return {
          id: a.id,
          label: a.label,
          state: this.stateOf(a.id, now, modelId),
          cooldowns: activeCooldowns(a.id),
          usage: u ? { at: u.at, error: u.error ? accountFailure(u.error) : null, errorAt: u.errorAt, groups: u.groups.slice() } : null,
        };
      }),
      accounts: this.accounts.map((a) => {
        const s = this.state.accounts[a.id];
        const c = s.cooldowns[group];
        const cooling = Boolean(c && c.until > now);
        return {
          id: a.id,
          label: a.label,
          active: this.state.active === a.id,
          cooldownUntil: cooling ? new Date(c.until).toISOString() : null,
          cooldownBasis: cooling ? c.basis : null,
          cooldownReason: cooling && c.reason ? accountFailure(c.reason) : null,
          needsLogin: Boolean(s.needsLogin),
          modelFit: this.modelFit(a.id, modelId),
          models: s.models ? s.models.slice() : null,
          modelsAt: s.modelsAt,
        };
      }),
      lastSwitch: sw ? { ...sw, detail: sw.detail ? accountFailure(sw.detail) : null } : null,
    };
  }
}

module.exports = { AgyAccountPool, POOL_FILE_NAME, ACCOUNT_ID_RE, AUTH_COOLDOWN_MS, accountName, formatShanghai, formatShanghaiClock };
