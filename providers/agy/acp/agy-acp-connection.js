// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-acp-connection.js —— 和 agy 的 ACP 连接与 agy 进程生命周期（从 agy-main-executor.js 拆出，行为不变）
 *
 * 这一块管：起客户端（同一时刻至多一个在起，起到一半被停机/切走就自己停掉）、断开、agy 进程退出、
 * 闲置一段时间停客户端省内存、agy 版本变了标脏、额度用完后的冷却（quotaCooldownUntil）、
 * 模型拥挤或限流后的短暂缓（busyUntil）、
 * 一轮失败后按错误类型对连接做的事（额度 → 冷却；拥挤 → 短暂缓；起不来、断了、超时 → 停掉客户端，下一轮重起；认证失败由执行器先判）。
 *
 * 状态（都只放内存）：client、clientPromise、attachedSessionId（这个客户端上已经 session/load 过的会话）、
 *   clientGeneration、idleTimer、idleStoppedAt、quotaCooldownUntil、busyUntil。执行器上同名的字段是转发到这里的读写口。
 * 依赖（构造时注入，都是函数，用到时才调）：config、clientFactory、log、now、onPermission(toolCall, turnContext)、
 *   isStopped()、isBusy()（有回合或换窗在途）、interruptedError()、agyVersion()（状态文件里记的版本）、save(patch)。
 *
 * 对外接口：ensureClient() → 活的客户端；dispose(reason) → 停客户端并清掉 attachedSessionId（下一轮会重新续接会话）；
 *   armIdleTimer() / clearIdleTimer()；isQuotaCooling(now)、clearQuotaCooldown()、setQuotaCooldown(until)、holdQuotaCooldown(until)；
 *   isBusyPaused(now)、pauseForBusy(error)（拥挤：不换号、不冷却账号，整条 agy 线短暂缓，到点自己恢复）；
 *   isAuthFailure(error)、handleFailure(error)（额度报错先问 onQuota：号池开着就由号池换号，不设全局冷却）。
 * 续接会话（session/load）、切模型由调用方在拿到客户端后做（见 agy-turn-run.js attach、agy-reseed.js）。
 */

const {
  AgyAcpClient,
  AgyAuthError,
  AgyQuotaError,
  AgyBusyError,
  AgyTimeoutError,
  AgyUnavailableError,
  AgyProtocolError,
} = require('./agy-acp-client.js');
const { DEFAULTS } = require('../executor/agy-main-config.js');
const { parseQuotaRecovery } = require('../accounts/agy-quota-retry.js');

// 拥挤或限流后整条 agy 线暂缓多久：报错里读得出重试时间就用它，读不出按 BUSY_PAUSE_MS，最多 BUSY_PAUSE_MAX_MS
const BUSY_PAUSE_MS = 2 * 60 * 1000;
const BUSY_PAUSE_MAX_MS = 10 * 60 * 1000;

function errorKind(error) {
  if (error instanceof AgyAuthError) return 'auth';
  if (error instanceof AgyQuotaError) return 'quota';
  if (error instanceof AgyBusyError) return 'busy';
  if (error instanceof AgyTimeoutError) return 'timeout';
  if (error instanceof AgyUnavailableError) return 'unavailable';
  if (error instanceof AgyProtocolError) return 'protocol';
  return 'other';
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AgyTimeoutError(`${label} ${ms}ms 没有完成`, { code: 'AGY_EXECUTOR_TIMEOUT' })), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * 默认的客户端工厂：按 transport 起一个 AgyAcpClient。测试和以后别的接法通过 agyClientFactory 注入。
 * unix：服务端，systemd socket 激活的 `agy acp`（每条连接一个进程），用 agy-acp-client.js 自带的 unix 传输。
 */
function defaultAgyClientFactory({ config, log, onPermission }) {
  const transport = config.transport || {};
  // 带工具的轮时限更长（阶段 2），兜底也要比它长，不然客户端会先把它掐掉
  const backstopMs = Math.max(config.turnTimeoutMs, config.handoffTimeoutMs, config.toolTurnTimeoutMs || 0) + 30_000;
  const common = {
    log,
    onPermission,
    startTimeoutMs: config.startTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    turnTimeoutMs: backstopMs, // 每轮的真正时限由执行器自己的截止信号管，这里只是兜底
  };
  if (transport.type === 'unix') {
    if (!transport.path) throw new AgyUnavailableError('agyMain.transport.path 没配', { code: 'AGY_CONFIG', phase: 'start' });
    return new AgyAcpClient({
      ...common,
      // session/new 的 cwd 是 agy 独立工作区，生产使用空目录以隔离引擎状态。
      cwd: transport.cwd || '/',
      transport: { type: 'unix', path: transport.path, connectTimeoutMs: transport.connectTimeoutMs || DEFAULTS.connectTimeoutMs },
    });
  }
  if (!transport.agyBin) throw new AgyUnavailableError('agyMain.transport.agyBin 没配', { code: 'AGY_CONFIG', phase: 'start' });
  // 子进程不继承引擎的环境（里面可能有各站的 key），只给最少的几样，再叠上配置里写明的 env。
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: transport.home || process.env.HOME || '/',
    LANG: process.env.LANG || 'C.UTF-8',
    ...(transport.env && typeof transport.env === 'object' ? transport.env : {}),
  };
  return new AgyAcpClient({
    ...common,
    agyBin: transport.agyBin,
    agyArgs: Array.isArray(transport.agyArgs) ? transport.agyArgs : ['acp'],
    cwd: transport.cwd || process.cwd(),
    env,
  });
}

class AgyAcpConnection {
  constructor({ config, clientFactory, log, now, onPermission, isStopped, isBusy, interruptedError, agyVersion, save, onQuota = null, onDispose = null }) {
    this.config = config;
    this.clientFactory = typeof clientFactory === 'function' ? clientFactory : defaultAgyClientFactory;
    this.log = log;
    this.now = now;
    this.onPermission = onPermission;
    this.isStopped = isStopped;
    this.isBusy = isBusy;
    this.interruptedError = interruptedError;
    this.agyVersion = agyVersion;
    this.save = save;
    this.onQuota = onQuota; // 多号自动换号（agy-account-switch.js）：额度报错交给号池；返回 true = 号池接管，不设全局冷却
    this.onDispose = typeof onDispose === 'function' ? onDispose : null;
    this.client = null;
    this.clientPromise = null;
    this.attachedSessionId = null;
    this.quotaCooldownUntil = 0;
    this.busyUntil = 0; // 模型拥挤或限流后的全线暂缓（只放内存）
    // （只放内存）
    this.clientGeneration = 0;      // 每停一次客户端加一；起到一半的客户端发现代数变了就自己停掉，不留孤儿
    this.idleTimer = null;
    this.idleStoppedAt = null;
  }

  clearIdleTimer() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  /** 一轮（或一次换窗）结束后调：idleStopMs 内没有新的 agy 活动就停掉客户端。会话和状态文件都不动。 */
  armIdleTimer() {
    this.clearIdleTimer();
    if (this.isStopped() || !this.client) return;
    const timer = setTimeout(() => {
      if (this.idleTimer !== timer) return;
      this.idleTimer = null;
      if (this.isStopped() || this.isBusy() || !this.client) return;
      this.log(`agy 闲置超过 ${Math.round(this.config.idleStopMs / 60000)} 分钟，先停掉客户端省内存（会话留着，下一轮续接）`);
      this.idleStoppedAt = this.now();
      void this.dispose('闲置');
    }, this.config.idleStopMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  async dispose(reason) {
    const client = this.client;
    this.client = null;
    this.clientPromise = null;
    this.attachedSessionId = null;
    this.clientGeneration += 1; // 正在起的客户端起好后会发现代数变了，自己停掉
    if (!client) return;
    try {
      await withTimeout(Promise.resolve().then(() => client.stop()), this.config.stopTimeoutMs, '停 agy 客户端');
      this.log(`客户端已停（${reason}）`);
    } catch (error) {
      this.log(`停客户端没在时限内完成（${reason}）：${diagnosticError(error)}`);
    } finally {
      if (this.onDispose) {
        try { await this.onDispose(reason); } catch (_) {}
      }
    }
  }

  async ensureClient() {
    if (this.client && this.client.isAlive()) return this.client;
    if (this.clientPromise) return this.clientPromise;
    const promise = (async () => {
      if (this.isStopped()) throw this.interruptedError();
      if (this.client) await this.dispose('客户端不在了，重起');
      const generation = this.clientGeneration;
      const client = this.clientFactory({
        config: this.config,
        log: (line) => this.log(String(line)),
        onPermission: ({ toolCall, turnContext }) => this.onPermission(toolCall, turnContext),
      });
      if (client && typeof client.on === 'function') {
        client.on('exit', (info) => {
          try {
            if (this.client === client) {
              this.attachedSessionId = null;
              this.log(`agy 进程退出 code=${info?.code || '?'} exit=${info?.exitCode ?? '?'}${info?.expected ? '（预期内）' : ''}`);
            }
          } catch (_) { /* 'exit' 绝不让引擎崩 */ }
        });
      }
      try {
        await withTimeout(client.start(), this.config.startTimeoutMs + 5000, '起 agy');
      } catch (error) {
        try { await withTimeout(Promise.resolve().then(() => client.stop()), this.config.stopTimeoutMs, '停 agy'); } catch (_) { /* ignore */ }
        throw error;
      }
      if (this.isStopped() || generation !== this.clientGeneration) {
        // 起的过程中被停机、切回 api 或闲置停掉了：这个客户端不要了，别留孤儿进程
        try { await withTimeout(Promise.resolve().then(() => client.stop()), this.config.stopTimeoutMs, '停 agy'); } catch (_) { /* ignore */ }
        throw this.interruptedError();
      }
      const version = client.agentInfo?.version || null;
      if (version && this.agyVersion() && version !== this.agyVersion()) {
        this.log(`agy 版本变了 ${this.agyVersion()} → ${version}，这扇窗标脏，空闲时换窗`);
        this.save({ dirty: true, dirtyReason: 'agy-version-changed', agyVersion: version });
      } else if (version && !this.agyVersion()) {
        this.save({ agyVersion: version });
      }
      this.client = client;
      this.attachedSessionId = null;
      this.idleStoppedAt = null;
      return client;
    })();
    this.clientPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.clientPromise === promise) this.clientPromise = null;
    }
  }

  /** 按执行器接好依赖。执行器的字段构造后可能被换掉（测试会换 now），所以都包成函数，用到时才读。 */
  static forExecutor(ex, clientFactory) {
    return new AgyAcpConnection({
      config: ex.config,
      clientFactory,
      log: (message) => ex.log(message),
      now: () => ex.now(),
      onPermission: (toolCall, turnContext) => ex.permissionHook(toolCall, turnContext),
      isStopped: () => ex.stopped,
      isBusy: () => ex.turnInFlight || ex.reseeder.task,
      interruptedError: () => ex._interruptedError(),
      agyVersion: () => ex.state.agyVersion,
      save: (patch) => ex._save(patch),
      onQuota: (error) => (ex.accounts ? ex.accounts.onQuota(error) : false),
      onDispose: (reason) => {
        if (reason === '闲置') return ex._closeToolBridge?.('闲置');
      },
    });
  }

  /** 额度冷却期内（AgyQuotaError 之后 quotaCooldownMs）这一轮不交给 agy。 */
  isQuotaCooling(now) {
    return this.quotaCooldownUntil > now;
  }

  /** 切回 agy 时清掉冷却。 */
  clearQuotaCooldown() {
    this.quotaCooldownUntil = 0;
  }

  /** 号池换号用：定死冷却到 until（可以缩短），或只在原来的更早时延长（占住 agy 一小段时间）。 */
  setQuotaCooldown(until) { this.quotaCooldownUntil = until; }
  holdQuotaCooldown(until) { if (this.quotaCooldownUntil < until) this.quotaCooldownUntil = until; }

  /** 拥挤暂缓期内这一轮不交给 agy（各车道直接走 API），到点自己恢复。 */
  isBusyPaused(now) {
    return this.busyUntil > now;
  }

  /** 拥挤或限流：整条 agy 线暂缓（不延长已经更晚的暂缓）。返回暂缓到的时刻。 */
  pauseForBusy(error) {
    const now = this.now();
    const parsed = parseQuotaRecovery(error, now);
    const wait = parsed ? Math.min(Math.max(parsed.until - now, 0), BUSY_PAUSE_MAX_MS) : BUSY_PAUSE_MS;
    const until = now + (wait > 0 ? wait : BUSY_PAUSE_MS);
    if (until > this.busyUntil) this.busyUntil = until;
    return this.busyUntil;
  }

  /** 认证失败（agy 登录失效）是整条线的事：由执行器切回 API、通知、停客户端（号池开着且有别的号时改为换号，见 agy-turn-settle.js）。 */
  isAuthFailure(error) {
    return error instanceof AgyAuthError;
  }

  /** 模型拥挤或限流（换号没用）。 */
  isBusyFailure(error) {
    return error instanceof AgyBusyError;
  }

  /** 一轮失败后按错误类型对连接做的事（认证失败之外）：额度 → 冷却；拥挤 → 全线短暂缓；起不来、断了、超时 → 停掉客户端，下一轮重起。 */
  handleFailure(error) {
    if (error instanceof AgyBusyError) {
      const until = this.pauseForBusy(error);
      this.log(`模型拥挤或限流（不换号、不冷却账号），agy 暂缓到 ${new Date(until).toISOString()}，这期间走 API`);
    }
    if (error instanceof AgyQuotaError) {
      // 号池开着：标这个号冷却、换下一个号都由号池做，这里不设全局冷却；没开（或号池不接管）照旧
      if (this.onQuota && this.onQuota(error)) {
        this.log('额度用完，交给号池换号');
      } else {
        this.quotaCooldownUntil = this.now() + this.config.quotaCooldownMs;
        this.log(`额度用完，${Math.round(this.config.quotaCooldownMs / 60000)} 分钟内不走 agy`);
      }
    }
    if (error instanceof AgyUnavailableError || error instanceof AgyTimeoutError) {
      void this.dispose(`出错后重起：${error.code || 'error'}`);
    }
  }
}

module.exports = {
  BUSY_PAUSE_MS,
  BUSY_PAUSE_MAX_MS,
  AgyAcpConnection,
  defaultAgyClientFactory,
  errorKind,
  withTimeout,
};
