// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { requirePersonaSection } = require('../../core/contracts/persona-pack.js');

// 记录会话中尚未完成的事项，供后续轮次接续。
//
// 每项事项独立记录，以后文更新或确认结束。关闭后不复活。这里只给角色待办提示，不另做调度或到期催问。
// 变化由每次 30 轮折叠在同一次调用里顺手给出（<followup>{json}</followup> 尾块），
// 零额外模型调用；两次折叠之间办完的事最晚下一次折叠关掉。
//
// 存储：append-only jsonl，一行一个 open/close/standing 事件；当前状态 = 重放。平常只有 memory worker
// （折叠所在进程）写，聊天进程只读；人工核账（applyReview）也只追加，不改旧行。
//
// 长期承诺单列并随轮次提供，以免与可完成事项混为一类，
// 但不算待办、不会勾掉；明确不用了或换成别的约定才关（cancelled / superseded）。
// open 事件带 standing:true 的直接进长期约定；standing 事件把一张未关的单挪进长期约定。
//
// 折叠只给候选。没有逐字证据或主体不属于用户、角色或家庭时，
// 关一张不存在或已关的单，一律不收。拿不准就不建单——叙事里照样留着那件事。

const fs = require('node:fs');
const path = require('node:path');

// 主体限用户、当前桥的角色与家里其他成员构成的家庭主体。agentName 由构造参数提供。
const ownersFor = (agentName, names) => new Set([names.owner, agentName, '家里']);
const CLOSE_KINDS = new Set(['done', 'cancelled', 'superseded']);
const MAX_OPEN_PER_FOLD = 5;
const BLOCK_RE = /<followup>([\s\S]*?)<\/followup>/g;

function foldFollowupRule(agentName) {
  const names = requirePersonaSection('names');
  const agent = agentName === undefined ? names.agent : agentName;
  return '9. 摘要正文写完后，另起一行输出事项账变化，格式固定为 <followup>{"open":[...],"close":[...]}</followup>，'
  + '这一块会被程序取走，不进摘要。\n'
  + `· open：这批对话里**新出现**的真实事项——${names.owner}、我（${agent}）或家里明确答应、指派或接受了要去做的一件具体的事。`
  + `每条写 {"title":"一句话说清要做什么","owner":"${names.owner}|${agent}|家里","evidence":"答应那一刻的原话，逐字"}。`
  + requirePersonaSection('memory').FOLLOWUP_EXCLUSIONS
  + '已经在【当前还欠着】或【长期约定】里的事不要换个说法再开一张。\n'
  + '· 以后一直要这样做的约定（不是做完就了的一件事，而是「以后……都……」这种往后一直照着做的），'
  + 'open 里那条加 "standing":true，它会记进【长期约定】：不算待办，不会勾掉。\n'
  + '· close：【当前还欠着】里哪一张在这批对话里办完了、明确不用了、或换成了别的方案，'
  + '写 {"id":"FU-编号","how":"done|cancelled|superseded","evidence":"能证明的原话，逐字"}。没有新证据不关。'
  + '【长期约定】里的约定不会「办完」，只有明确不用了或换成了别的约定，才写 cancelled 或 superseded。\n'
  + '没有变化就输出 <followup>{"open":[],"close":[]}</followup>。拿不准算不算事项时，不建。'
  + 'FU 编号只写在这一块里，摘要正文不提编号，照常用事情本身来写。';
}

function normalizeTitle(title) {
  return String(title || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

class FollowupLedger {
  constructor({ file, agentName = requirePersonaSection('names').agent, now = () => Date.now(), log = () => {} } = {}) {
    if (!file) throw new Error('FollowupLedger 需要 file');
    this.file = file;
    this.owners = ownersFor(agentName, requirePersonaSection('names'));
    this.agentName = agentName;
    this.now = now;
    this.log = log;
  }

  _events(strict = false) {
    let raw = '';
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const events = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { const event = JSON.parse(line); if (!event || typeof event !== 'object' || Array.isArray(event)) throw Error('invalid record'); events.push(event); } catch (e) { if (strict) throw new Error('跟进账存在损坏记录，保留原件，暂停追加', { cause: e }); /* 半行（写到一半断电）跳过，不让整张账读不出来 */ }
    }
    return events;
  }

  state(strict = false) {
    const items = new Map();
    let seq = 0;
    const live = (id) => ['open', 'standing'].includes(items.get(id)?.status);
    for (const event of this._events(strict)) {
      if (event.type === 'open') {
        seq = Math.max(seq, Number(String(event.id).replace(/^FU-/, '')) || 0);
        items.set(event.id, { ...event, status: event.standing === true ? 'standing' : 'open' });
      } else if (event.type === 'standing' && items.get(event.id)?.status === 'open') {
        items.set(event.id, { ...items.get(event.id), status: 'standing', standingAt: event.at, standingEvidence: event.evidence });
      } else if (event.type === 'close' && live(event.id)) {
        items.set(event.id, { ...items.get(event.id), status: event.how, closedAt: event.at, closeEvidence: event.evidence });
      }
    }
    return { items: [...items.values()], seq };
  }

  openItems() {
    return this.state().items.filter((item) => item.status === 'open');
  }

  standingItems() {
    return this.state().items.filter((item) => item.status === 'standing');
  }

  renderOpen({ empty = '无' } = {}) {
    const open = this.openItems();
    if (!open.length) return empty;
    // 日期是折叠记账那天，不一定是答应那天，所以写「记」。
    return open.map((item) => `${item.id} ${item.title}（${item.owner}，${String(item.at).slice(5, 10).replace('-', '/')} 记）`).join('\n');
  }

  renderStanding({ empty = '无' } = {}) {
    const standing = this.standingItems();
    if (!standing.length) return empty;
    return standing.map((item) => `${item.id} ${item.title}（${item.owner}）`).join('\n');
  }

  _append(events) {
    if (!events.length) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(this.file, 'a+', 0o600);
    try {
      const separator = require('../../core/durable/jsonl-append-separator').jsonlAppendSeparator(fd);
      fs.writeFileSync(fd, separator + events.map(event => JSON.stringify(event) + '\n').join(''));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }

  // 校验并落账一份折叠给出的变化；返回实际收了哪些、拒了哪些（拒的写原因，只进日志）。
  apply(change, { range = null } = {}) {
    const result = { opened: [], closed: [], rejected: [] };
    const { items, seq: startSeq } = this.state(true);
    let seq = startSeq;
    const at = new Date(this.now()).toISOString();
    const openByTitle = new Map(items.filter((i) => ['open', 'standing'].includes(i.status)).map((i) => [normalizeTitle(i.title), i]));
    const byId = new Map(items.map((i) => [i.id, i]));
    const events = [];
    for (const item of Array.isArray(change?.close) ? change.close : []) {
      const id = String(item?.id || '').trim();
      const how = String(item?.how || '').trim();
      const evidence = String(item?.evidence || '').trim();
      const target = byId.get(id);
      if (!target || !['open', 'standing'].includes(target.status)) { result.rejected.push({ id, reason: '没有这张未关的单' }); continue; }
      if (!CLOSE_KINDS.has(how)) { result.rejected.push({ id, reason: `关单方式不认识：${how}` }); continue; }
      if (target.status === 'standing' && how === 'done') { result.rejected.push({ id, reason: '长期约定不会办完，只能 cancelled 或 superseded' }); continue; }
      if (!evidence) { result.rejected.push({ id, reason: '没有原话证据' }); continue; }
      target.status = how;
      openByTitle.delete(normalizeTitle(target.title));
      events.push({ type: 'close', id, how, evidence: evidence.slice(0, 500), at, range });
      result.closed.push(id);
    }
    for (const item of (Array.isArray(change?.open) ? change.open : []).slice(0, MAX_OPEN_PER_FOLD)) {
      const title = String(item?.title || '').trim().slice(0, 120);
      const owner = String(item?.owner || '').trim();
      const evidence = String(item?.evidence || '').trim();
      if (!title) { result.rejected.push({ title, reason: '没有标题' }); continue; }
      if (!this.owners.has(owner)) { result.rejected.push({ title, reason: `主体不是 ${[...this.owners].join('/')}：${owner}` }); continue; }
      if (!evidence) { result.rejected.push({ title, reason: '没有原话证据' }); continue; }
      if (openByTitle.has(normalizeTitle(title))) { result.rejected.push({ title, reason: '已经有这张单' }); continue; }
      seq += 1;
      const event = { type: 'open', id: `FU-${seq}`, title, owner, evidence: evidence.slice(0, 500), at, range,
        ...(item?.standing === true ? { standing: true } : {}) };
      openByTitle.set(normalizeTitle(title), event);
      events.push(event);
      result.opened.push(event.id);
    }
    this._append(events);
    return result;
  }

  // 人工对账可凭证据关闭已经做完的事项、把持续承诺转入长期栏。只追加；
  // 每一条都要有证据，单不存在、已经关了、方式不对的一律不收。by 写是谁核的。
  applyReview({ close = [], standing = [] } = {}, { by } = {}) {
    if (!String(by || '').trim()) throw new Error('applyReview 需要 by');
    const result = { closed: [], standing: [], rejected: [] };
    const byId = new Map(this.state(true).items.map((i) => [i.id, i]));
    const at = new Date(this.now()).toISOString();
    const events = [];
    const touched = new Set();
    for (const item of standing) {
      const id = String(item?.id || '').trim();
      const evidence = String(item?.evidence || '').trim();
      if (byId.get(id)?.status !== 'open' || touched.has(id)) { result.rejected.push({ id, reason: '不是一张未关的单' }); continue; }
      if (!evidence) { result.rejected.push({ id, reason: '没有理由' }); continue; }
      events.push({ type: 'standing', id, evidence: evidence.slice(0, 500), at, by });
      touched.add(id); result.standing.push(id);
    }
    for (const item of close) {
      const id = String(item?.id || '').trim();
      const how = String(item?.how || '').trim();
      const evidence = String(item?.evidence || '').trim();
      const target = byId.get(id);
      if (!target || !['open', 'standing'].includes(target.status) || touched.has(id)) { result.rejected.push({ id, reason: '不是一张未关的单' }); continue; }
      if (!CLOSE_KINDS.has(how)) { result.rejected.push({ id, reason: `关单方式不认识：${how}` }); continue; }
      if (target.status === 'standing' && how === 'done') { result.rejected.push({ id, reason: '长期约定不会办完' }); continue; }
      if (!evidence) { result.rejected.push({ id, reason: '没有证据' }); continue; }
      events.push({ type: 'close', id, how, evidence: evidence.slice(0, 500), at, range: null, by });
      touched.add(id); result.closed.push(id);
    }
    this._append(events);
    return result;
  }

  // 折叠回包的后处理：把 <followup> 尾块从摘要里取走（不论能不能读懂都取走，摘要里不留），
  // 只有正常结束（finish_reason=stop）的回包才落账——被截断的回包本来就会被拒收重折。
  consumeFoldResponse(json, { range = null } = {}) {
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string') return json;
    if (!content.includes('<followup>')) {
      this.log('[followup] 这次折叠没带事项块，账不动');
      return json;
    }
    const blocks = [...content.matchAll(BLOCK_RE)].map((m) => m[1]);
    const cleaned = content.replace(BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
    const finish = choice.finish_reason;
    if (blocks.length && (finish === 'stop' || finish == null)) {
      try {
        const raw = blocks.at(-1);
        const parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
        const result = this.apply(parsed, { range });
        if (!result.opened.length && !result.closed.length && !result.rejected.length) {
          this.log('[followup] 这次折叠：事项账无变化');
        } else {
          this.log(`[followup] 新开 ${result.opened.join(',') || '无'}｜关掉 ${result.closed.join(',') || '无'}`
            + (result.rejected.length ? `｜没收 ${result.rejected.map((r) => `${r.id || r.title}（${r.reason}）`).join('；')}` : ''));
        }
      } catch (error) {
        this.log(`[followup] 这次折叠的事项块读不懂，跳过（摘要照常）：${diagnosticError(error)}`);
      }
    }
    return {
      ...json,
      choices: [{ ...choice, message: { ...choice.message, content: cleaned } }, ...(json.choices.slice(1))],
    };
  }
}

module.exports = {
  FollowupLedger,
  get FOLD_FOLLOWUP_RULE() { return foldFollowupRule(); },
  foldFollowupRule,
  normalizeTitle,
};
