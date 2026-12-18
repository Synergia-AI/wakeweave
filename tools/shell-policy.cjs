// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
/*
 * shell-policy.cjs —— run_command 的命令判定（用户第 5 条）
 *
 * 做法不是「黑名单上继续打补丁」，而是：
 *   1. 把命令按 shell 的规则自己切成「简单命令」：引号、反斜杠在这里就解开，所以 r\m、"rm"、'/'
 *      和裸写是同一个词；变量展开、$( )、反引号、<( )、here-doc、后台 &、子 shell ( )、{ } 一律拒绝；
 *   2. 每一段只按允许清单判：认识的命令、认识的选项、每个路径参数都过一遍（密钥不读、受保护的不写）；
 *   3. 通过的命令由这里重新拼一遍（每个词都单引号包好、通配符这里先展开），交给
 *      bash --noprofile --norc -c 跑。真正执行的就是判过的那一串，不会出现「我们这样理解、bash 那样理解」。
 * 拿不准的一律拒绝，并给一句他看得懂的原因和能换的做法。
 */

const { Rejection, reject } = require('./shell-policy-diagnostics.cjs');
const { parse, tokenize, expandTilde, expandGlob, hasGlob, wordText, quote } = require('./shell-policy-syntax.cjs');
const { makeCtx } = require('./shell-policy-paths.cjs');
const { validateSegment } = require('./shell-policy-command-rules.cjs');

/**
 * 判定一条命令。通过：{ ok:true, canonical, writes:[{abs}], created:[abs] }；
 * 不通过：{ ok:false, rule, reason, hint }
 * curl 要访问域名时先返回 { ok:false, rule:'needs-resolve', resolveHosts:[{host,port}] }：
 * 调用方解析并确认这些域名全是公网地址，再带上 curlPins（"host:port" → 地址列表）重判一次，
 * 判过的命令会把这组地址用 --resolve 钉给 curl，连接时不再另查 DNS。
 */
function evaluateCommand(command, { cwd, policy, curlPins = null }) {
  try {
    const { segments, ops } = parse(String(command || ''));
    const ctx = makeCtx(policy, cwd);
    ctx.curlPins = curlPins;
    ctx.unresolvedHosts = [];
    const rendered = [];
    segments.forEach((segment) => {
      const words = [];
      segment.words.forEach((token, position) => {
        const word = expandTilde(token, policy.home);
        if (hasGlob(word)) {
          if (position === 0) reject('glob', '命令名里不能有通配符', '');
          const expanded = expandGlob(word, cwd);
          if (expanded) { words.push(...expanded); return; }
        }
        words.push(wordText(word));
      });
      if (!words.length) reject('unparseable', '有一段只有重定向没有命令', '');
      validateSegment(ctx, words);
      const redirs = [];
      for (const r of segment.redirs) {
        if (r.op === 'dup') {
          if (![1, 2].includes(r.fd) || ![1, 2].includes(r.to)) reject('unparseable', '只认 1 和 2 之间的输出合并（2>&1、>&2）', '');
          redirs.push(`${r.fd}>&${r.to}`);
          continue;
        }
        const target = wordText(expandTilde(r.target, policy.home));
        if (hasGlob(r.target)) reject('glob', '重定向的文件名里不能有通配符', '');
        if (r.fd !== null && r.fd !== 'both' && ![0, 1, 2].includes(r.fd)) reject('unparseable', '只支持 0、1、2 三个文件描述符', '');
        if (r.op === '<') {
          ctx.readCheck(target);
          redirs.push(`${r.fd ?? ''}< ${quote(target)}`);
        } else {
          ctx.writeCheck(target);
          redirs.push(`${r.fd === 'both' ? '&' : (r.fd ?? '')}${r.op} ${quote(target)}`);
        }
      }
      rendered.push([...words.map(quote), ...redirs].join(' '));
    });
    if (ctx.unresolvedHosts.length) {
      return { ok: false, rule: 'needs-resolve', reason: 'curl 要访问的域名还没核对是不是公网地址', hint: '', resolveHosts: ctx.unresolvedHosts };
    }
    let canonical = rendered[0];
    for (let k = 1; k < rendered.length; k += 1) canonical += ` ${ops[k - 1]} ${rendered[k]}`;
    const seen = new Set();
    const writes = ctx.writes.filter((w) => !seen.has(w.abs) && seen.add(w.abs));
    return { ok: true, canonical, writes, created: [...new Set(ctx.created)] };
  } catch (error) {
    if (error instanceof Rejection) return { ok: false, rule: error.rule, reason: error.reason, hint: error.hint };
    return { ok: false, rule: 'unparseable', reason: `命令解析出错：${error.message}`, hint: '' };
  }
}

module.exports = { evaluateCommand, parse, tokenize, Rejection };
