// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

/*
 * agy-turn-quota.js —— 一轮里撞上额度：号池开着就换号，预算够就在新号上把这一轮重发一次（多号自动换号）
 *
 * sendWithAccountSwitch(run)：run 是这一轮的 AgyTurnRun（agy-turn-run.js）。包住 run.sendTurn()：
 *   · 没开号池、不是额度报错、这一轮已经经 MCP 执行过引擎工具（重发会重复副作用）→ 原样把错误往上抛，和以前一样；
 *   · 开了：交给 ex.accounts.switchInTurn 标冷却、挑下一个号、（预算够就在这一轮里）换号。没换成 → 原样抛，这一轮走 API；
 * 额度读数开着、核实下来这个组其实还够→ 改抛拥挤报错（busyError），这一轮走 API、按拥挤落账；
 *   · 换成了：整轮预算还剩 accounts.minBudgetMs（新号缓存是冷的，第一轮会慢）以上才重发，只重发一次（再撞额度就照旧抛，
 *     由 handleFailure 交给号池继续往下一个号换）；不够就抛原来的错误，这一轮走 API，下一轮起用新号。
 * 重发 = 接回会话（新号的新进程，续接同一个会话）、把 run.sends 里那几条原样再送一遍（前置资料连同本轮，一个字不改）。
 * 失败的那条 prompt 有没有已经留在 agy 的会话里，没有实测过；重发可能让窗里多一份重复的前置资料或原话（不影响这一稿，也不更新游标）。
 * 给主人的通知（换了、这一轮有没有重发）也在这里发，因为只有这里知道有没有重发。
 */

const { AgyQuotaError } = require('../acp/agy-acp-client.js');
const { runAttempts, throwIfAborted } = require('../executor/agy-turn-attempt.js');

/** 在新号上把这一轮重发一次：续接、切模型（attach 里做）、前置资料和本轮原样再送。返回值同 run.sendTurn。tell(true)：确定重发了。 */
async function resendTurn(run, tell) {
  run.note({ outcome: 'resend', reason: 'account-switched' });
  if (!(await run.attach())) return { value: null }; // 新号没有选中的模型之类：这一轮走 API，attach 里已记原因
  tell(true);
  throwIfAborted(run);
  return runAttempts(run);
}

async function sendWithAccountSwitch(run) {
  try {
    return await run.sendTurn();
  } catch (error) {
    const ex = run.ex;
    const accounts = ex.accounts;
    if (!accounts || !(error instanceof AgyQuotaError)) throw error;
    if (run.toolTurn && run.toolTurn.calls.length) throw error; // 引擎工具已经执行过：不重发，走原来的 API 续写
    const out = await accounts.switchInTurn(error, () => run.remaining(), { lane: run.lane, roundId: run.rec.turnId });
    if (!out.switched) throw out.busyError || error;
    // 通知只发一次，等知道这一轮到底有没有在新号上重发
    let told = false;
    const tell = (resent) => {
      if (told) return;
      told = true;
      accounts.announce({ ...out.info, to: out.out.to, reason: 'quota', resent });
    };
    // 换号占了时间，预算按换完之后的剩余算；停机、心跳让位也不重发（照原来的中止路径抛）
    const resend = run.remaining() >= accounts.cfg.minBudgetMs && !ex.lifecycle.signal.aborted && !run.input.abortSignal?.aborted;
    if (!resend) { tell(false); throw error; }
    run.client = null; // 换号时连接已断，attach 会起新号的客户端
    run.rec.account = accounts.activeId();
    try {
      // 还没拼过要送的文字（续接或切模型时就撞了额度）：整条路重走；拼过了：原样再送
      if (!run.sends) { tell(true); return await run.sendTurn(); }
      return await resendTurn(run, tell);
    } finally {
      tell(false);
    }
  }
}

module.exports = { sendWithAccountSwitch, resendTurn };
