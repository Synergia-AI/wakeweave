// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { isSecretPath, protectedWriteReason, insideBoth } = require('./tool-policy.cjs');
const { reject } = require('./shell-policy-diagnostics.cjs');

function lexists(p) { try { fs.lstatSync(p); return true; } catch (_) { return false; } }

function makeCtx(policy, cwd) {
  const resolve = (p) => path.resolve(cwd, p);
  const ctx = {
    policy,
    cwd,
    resolve,
    writes: [],
    created: [],
    /** 读一个（可能是）路径的参数：存在且是密钥类就拒绝 */
    readCheck(arg) {
      if (!policy.secretReadGuard || typeof arg !== 'string' || !arg || arg === '-') return;
      const candidates = [arg];
      const eq = arg.indexOf('=');
      if (arg.startsWith('-') && eq > 0) candidates.push(arg.slice(eq + 1));
      else if (arg.startsWith('-')) return;
      for (const c of candidates) {
        if (!c) continue;
        const abs = resolve(c);
        // 存在的路径按形状和 realpath 判；不存在的只在写成路径样子（带 /）时按形状判（/proc/self/environ 这类），
        // 免得 grep token 这种普通词被当成文件名误拦
        if ((lexists(abs) || c.includes('/')) && isSecretPath(abs)) {
          reject('secret-read', `${c} 是密钥类文件（.env、私钥、token/凭据这类），不读`, `要知道里面有哪些配置项，请 ${runtimeName('ownerDisplay')} 告诉你；需要用到密钥的事交给她。`);
        }
      }
    },
    /** 要写的路径：受保护的拒绝；已有的记下来先备份 */
    writeCheck(arg, { allowDirExisting = false, backup = true } = {}) {
      if (!arg) reject('unparseable', '缺少要写的文件名', '');
      if (arg === '/dev/null' || arg === '/dev/stdout' || arg === '/dev/stderr') return null;
      const abs = resolve(arg);
      if (/[*?[]/.test(arg) && !lexists(abs)) reject('glob', '写入目标里不能用通配符', '把目标文件名写全。');
      const reason = protectedWriteReason(abs, policy);
      if (reason) reject('protected-write', `${arg}：${reason}`, '作品目录（' + policy.worksDir + '）里可以随便建、随便改。');
      let st = null;
      try { st = fs.lstatSync(abs); } catch (_) { st = null; }
      if (st?.isSymbolicLink()) reject('protected-write', `${arg} 是符号链接，不通过链接写`, '直接写它指向的真实路径。');
      if (st && st.isDirectory() && !allowDirExisting) reject('protected-write', `${arg} 是目录，不能当文件写`, '');
      if (st && !st.isFile() && !st.isDirectory()) reject('protected-write', `${arg} 不是普通文件`, '');
      if (st && backup && !insideBoth(abs, policy.worksDir)) {
        reject('overwrite', `${arg} 已经存在，命令不覆盖、不改写作品目录外的已有文件（> 会先把它清空）`,
          '要改它，先 read_file 读原文，再用 write_file 写完整的新版本（桥会自动先备份）；或者写成一个新文件。');
      }
      if (st && backup) ctx.writes.push({ abs, existed: true });
      if (!st) ctx.created.push(abs);
      return { abs, existed: Boolean(st), isDir: Boolean(st?.isDirectory()) };
    },
  };
  return ctx;
}

function readArgs(ctx, args) { for (const arg of args) ctx.readCheck(arg); }

module.exports = { makeCtx, readArgs, lexists };
