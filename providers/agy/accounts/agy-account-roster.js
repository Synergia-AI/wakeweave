// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../../core/contracts/diagnostic-error.cjs');

/*
 * agy-account-roster.js —— 运行中加号：引擎不重启，就把配置里号池名单新加的号收进号池
 *
 * 起因：小号登好、收进号仓库、写进 config.json 以后，原来还要等角色空闲时重启引擎，因为号池名单只在启动时读。
 * 做法：号池（agy-account-pool.js）在列号、挑号、描述号池之前调 check()；这里隔至少 minIntervalMs 看一眼配置文件的
 *   修改时间、大小、inode，变了才重读，并且只取 agyMain.accounts 那一段（规则和启动时同一套：agy-main-config.js normalizePoolList）。
 * 只认两种变化：
 *   · 新增：原有的号原样都在、相对顺序不变，多出来的号按名单里的位置插进去（号池给它建空白记录）；
 *   · 标签变化：只更新内存里的配置（面板和描述本来就只显示号的 id，不显示 label）。
 * 别的一概不热更：删号、调顺序、把号池关掉，记一条「号池名单有删改，要重启才生效」，号池原样；同一份配置只说一次。
 * 配置读坏了（不是 JSON、读不了）也只记一条日志，号池原样，等文件下次变了再读。文件不存在（本地测试）就安静地什么都不做。
 * 不碰正在进行的回合、现役号、冷却记录；号池状态文件仍只由号池自己写。
 * 依赖：fs（可替换，测试用）、agy-main-config.js 的 normalizePoolList；时钟和日志由调用方注入。
 */

const fs = require('node:fs');
const { normalizePoolList } = require('../executor/agy-main-config.js');

const RESTART_TEXT = '号池名单有删改，要重启才生效';

/**
 * 纯函数：现有的号（[{id,label}]）对比配置里的新名单（[{id,label}]）。
 * 返回 { added: [{id,label}], labels: [{id,label}], removed: [id], reordered: bool }。
 */
function diffRoster(current, next) {
  const curIds = current.map((a) => a.id);
  const nextIds = next.map((a) => a.id);
  const removed = curIds.filter((id) => !nextIds.includes(id));
  const kept = nextIds.filter((id) => curIds.includes(id));
  const reordered = !removed.length && kept.some((id, i) => id !== curIds[i]);
  const byId = new Map(current.map((a) => [a.id, a]));
  return {
    added: next.filter((a) => !byId.has(a.id)),
    labels: next.filter((a) => byId.has(a.id) && byId.get(a.id).label !== a.label),
    removed,
    reordered,
  };
}

class AgyAccountRoster {
  /**
   * file：配置文件；cfg：执行器内存里的 accounts 配置（cfg.pool 是现在认的名单，标签变化时换成新的）；
   * pool：号池（只用 accounts 和 adoptRoster）；minIntervalMs：两次看文件之间至少隔多久。
   */
  constructor({ file, cfg, pool = null, minIntervalMs, now = () => Date.now(), log = () => {}, fsImpl = fs }) {
    this.file = file;
    this.cfg = cfg;
    this.pool = pool;
    this.minIntervalMs = minIntervalMs;
    this.now = now;
    this.log = log;
    this.fs = fsImpl;
    this.lastCheckAt = null;
    this.fingerprint = null; // 上一次处理过的那份文件（修改时间:大小:inode）；null = 还没看过
    this.running = false;
  }

  attach(pool) { this.pool = pool; }

  has(id) { return this.cfg.pool.some((account) => account.id === id); }

  accepts(next) {
    const diff = diffRoster(this.cfg.pool, next);
    return !diff.removed.length && !diff.reordered;
  }

  /** 号池在列号、挑号、描述之前调。返回这一次做了什么（测试和日志用）：{ checked, changed, added, labels, refused, error }。 */
  check({ force = false } = {}) {
    const now = this.now();
    if (!this.pool || this.running) return { checked: false };
    if (!force && this.lastCheckAt !== null && now - this.lastCheckAt < this.minIntervalMs) return { checked: false };
    this.lastCheckAt = now;
    this.running = true;
    try {
      return this.checkFile();
    } finally {
      this.running = false;
    }
  }

  checkFile() {
    let st;
    try {
      st = this.fs.statSync(this.file);
    } catch (error) {
      const fp = `missing:${error?.code || 'error'}`;
      if (fp !== this.fingerprint && error?.code !== 'ENOENT') this.log(`运行中加号：配置文件看不了（${diagnosticError(error)}），号池照旧`);
      this.fingerprint = fp;
      return { checked: true, changed: false };
    }
    const fp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    if (fp === this.fingerprint) return { checked: true, changed: false };
    this.fingerprint = fp;
    const read = this.readPool();
    if (read.error) {
      this.log(`运行中加号：配置文件读坏了（${read.error}），号池照旧，等文件下次变了再读`);
      return { checked: true, changed: true, error: read.error };
    }
    return this.apply(read);
  }

  /** 只取 agyMain.accounts 那一段。返回 { enabled, pool } 或 { error }。 */
  readPool() {
    let raw;
    try {
      raw = JSON.parse(this.fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      return { error: error?.code || (error instanceof SyntaxError ? '不是合格的 JSON' : String(error?.message || error)).slice(0, 120) };
    }
    const accounts = raw && typeof raw === 'object' && raw.agyMain && typeof raw.agyMain === 'object' ? raw.agyMain.accounts : null;
    const enabled = Boolean(raw?.agyMain?.enabled === true && accounts && typeof accounts === 'object' && accounts.enabled === true);
    return { enabled, pool: enabled ? normalizePoolList(accounts.pool) : [] };
  }

  apply({ enabled, pool: next }) {
    const current = Array.isArray(this.cfg.pool) ? this.cfg.pool : [];
    const diff = diffRoster(current, next);
    if (!enabled || !next.length || diff.removed.length || diff.reordered) {
      const why = !enabled || !next.length ? '号池被关掉或名单空了' : diff.removed.length ? `少了 ${diff.removed.join('、')}` : '顺序变了';
      this.log(`${RESTART_TEXT}（${why}），这次什么都没改`);
      return { checked: true, changed: true, refused: why, added: [], labels: [] };
    }
    if (!diff.added.length && !diff.labels.length) return { checked: true, changed: true, added: [], labels: [] };
    if (diff.added.length) {
      const out = this.pool.adoptRoster(next.map((a) => a.id));
      if (!out.ok) {
        this.log(`${RESTART_TEXT}（号池不收：${out.reason}），这次什么都没改`);
        return { checked: true, changed: true, refused: out.reason, added: [], labels: [] };
      }
    }
    this.cfg.pool = next.map((a) => ({ ...a }));
    for (const a of diff.added) {
      const at = next.findIndex((b) => b.id === a.id);
      this.log(`运行中加号：${a.id} 进池了，${at > 0 ? `排在 ${next[at - 1].id} 后面` : '排在最前面'}（空白起步，没重启）`);
    }
    if (diff.labels.length) this.log(`号池名单标签有变化（${diff.labels.map((a) => a.id).join('、')}），只更新了内存里的配置`);
    return { checked: true, changed: true, added: diff.added.map((a) => a.id), labels: diff.labels.map((a) => a.id) };
  }
}

module.exports = { AgyAccountRoster, diffRoster, RESTART_TEXT };
