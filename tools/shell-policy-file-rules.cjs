// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { insideBoth, isSecretName, isSecretShape } = require('./tool-policy.cjs');
const { Rejection, reject, HINT_TRASH } = require('./shell-policy-diagnostics.cjs');
const { splitOptions } = require('./shell-policy-syntax.cjs');
const { readArgs, lexists } = require('./shell-policy-paths.cjs');

// 归档里点名的成员：按整条路径的形状判（密钥文件名、密钥目录），和读本机文件同一把尺子
function checkArchiveMembers(ctx, tool, members) {
  if (!ctx.policy.secretReadGuard) return;
  const hit = members.find((m) => isSecretShape(`/${String(m).replace(/^\/+/, '')}`));
  if (hit) reject('secret-read', `${tool} 点名的 ${hit} 是密钥类文件，不解出来`, '只解需要的普通文件。');
}

function validateUnzip(ctx, words, args) {
  // -p／-c 把压缩包里的文件内容直接打到输出，绕开「密钥文件不读」：一律不开
  if (args.some((a) => /^-[A-Za-z]*[pc]/.test(a) && !a.startsWith('--'))) {
    reject('secret-read', 'unzip -p／-c 会把压缩包里的文件内容直接打到输出', `解压到作品目录（-d ${ctx.policy.worksDir}/某个新文件夹）再按需读；密钥类文件照旧不读。`);
  }
  const listing = args.some((a) => /^-[lvtZz]+$/.test(a));
  for (const a of args) if (/^-[A-Za-z]*[ofuO]/.test(a) && a.startsWith('-') && !a.startsWith('--')) reject('write-tool', 'unzip 的覆盖类选项（-o/-f/-u）不允许', '解压到作品目录里的新文件夹。');
  let dest = null;
  const rest = [];
  for (let k = 0; k < args.length; k += 1) {
    if (args[k] === '-d') { dest = args[k + 1]; k += 1; continue; }
    if (!args[k].startsWith('-')) rest.push(args[k]);
  }
  readArgs(ctx, rest.slice(0, 1));
  if (listing) return;
  checkArchiveMembers(ctx, 'unzip', rest.slice(1));
  if (!dest) reject('write-tool', 'unzip 解压必须用 -d 指到作品目录里', `例如 unzip 包.zip -d ${ctx.policy.worksDir}/某个新文件夹`);
  const abs = ctx.resolve(dest);
  if (!insideBoth(abs, ctx.policy.worksDir)) reject('protected-write', `解压只能解到作品目录（${ctx.policy.worksDir}）里`, '');
  if (!lexists(abs)) ctx.created.push(abs);
  words.splice(1, 0, '-n'); // 已有文件一律不覆盖
}

function validateTar(ctx, words, args) {
  if (!args.length) reject('unparseable', 'tar 缺参数', '');
  // 不开 -O／--to-stdout：解到输出就绕开了「解压只到作品目录、密钥文件不读」
  const allowedShort = new Set('txvzjJfCk'.split(''));
  const allowedLong = /^--(?:list|extract|get|verbose|gzip|gunzip|bzip2|xz|file=.+|directory=.+|keep-old-files|wildcards|strip-components=\d+|exclude=.+|no-same-owner|no-same-permissions)$/;
  let mode = null;
  let dest = null;
  let archive = null;
  const members = [];
  const first = args[0];
  const items = !first.startsWith('-') ? [`-${first}`, ...args.slice(1)] : [...args];
  for (let k = 0; k < items.length; k += 1) {
    const a = items[k];
    if (a.startsWith('--')) {
      if (!allowedLong.test(a)) reject('write-tool', `tar ${a} 不允许（只开放列目录和解压到作品目录）`, '');
      if (a === '--list') mode = 't';
      if (a === '--extract' || a === '--get') mode = 'x';
      if (a.startsWith('--file=')) archive = a.slice(7);
      if (a.startsWith('--directory=')) dest = a.slice(12);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const letters = a.slice(1);
      for (let j = 0; j < letters.length; j += 1) {
        const c = letters[j];
        if (!allowedShort.has(c)) reject('write-tool', `tar -${c} 不允许（只开放列目录 -t 和解压 -x 到作品目录）`, '');
        if (c === 't' || c === 'x') mode = c;
        if (c === 'f' || c === 'C') {
          const value = j < letters.length - 1 ? letters.slice(j + 1) : items[++k];
          if (c === 'f') archive = value; else dest = value;
          break;
        }
      }
      continue;
    }
    members.push(a);
  }
  if (!mode) reject('write-tool', 'tar 只开放 -t（列目录）和 -x（解压到作品目录）', '');
  if (!archive || archive === '-') reject('unparseable', 'tar 要用 -f 指明压缩包', '');
  ctx.readCheck(archive);
  if (mode === 't') return;
  checkArchiveMembers(ctx, 'tar', members);
  if (!dest) reject('write-tool', 'tar 解压必须用 -C 指到作品目录里', `例如 tar -xzf 包.tgz -C ${ctx.policy.worksDir}/某个文件夹`);
  const abs = ctx.resolve(dest);
  if (!insideBoth(abs, ctx.policy.worksDir) || !lexists(abs)) reject('protected-write', `解压只能解到作品目录（${ctx.policy.worksDir}）里一个已经建好的文件夹`, '先 mkdir -p 建好。');
  words.splice(1, 0, '--keep-old-files');
  if (!first.startsWith('-')) { words.splice(2, 1, `-${first}`); }
}

function validateCp(ctx, args) {
  const { options, positionals } = splitOptions(args);
  for (const o of options) {
    if (!/^-[rRapvn]+$/.test(o) && !['--recursive', '--archive', '--verbose', '--no-clobber', '--preserve'].includes(o)) {
      reject('write-tool', `cp ${o} 不允许`, '只开放 -r -a -p -v -n。');
    }
  }
  if (positionals.length < 2) reject('unparseable', 'cp 至少要一个来源和一个目标', '');
  const dest = positionals[positionals.length - 1];
  const sources = positionals.slice(0, -1);
  readArgs(ctx, sources);
  if (ctx.policy.secretReadGuard) {
    for (const s of sources) {
      const abs = ctx.resolve(s);
      try {
        if (fs.statSync(abs).isDirectory() && fs.readdirSync(abs).some((name) => isSecretName(name))) {
          reject('secret-read', `${s} 里有密钥类文件，整目录复制会把它一起带走`, '只复制需要的文件。');
        }
      } catch (error) { if (error instanceof Rejection) throw error; }
    }
  }
  const destAbs = ctx.resolve(dest);
  let destIsDir = false;
  try { destIsDir = fs.statSync(destAbs).isDirectory(); } catch (_) { destIsDir = false; }
  if (!destIsDir && sources.length > 1) reject('unparseable', '多个来源时目标必须是已有目录', '');
  const targets = destIsDir ? sources.map((s) => path.join(destAbs, path.basename(ctx.resolve(s)))) : [destAbs];
  for (const t of targets) ctx.writeCheck(t, { allowDirExisting: true });
}

function validateMv(ctx, args) {
  const { options, positionals } = splitOptions(args);
  for (const o of options) if (!['-v', '-n', '--verbose', '--no-clobber'].includes(o)) reject('write-tool', `mv ${o} 不允许`, '');
  if (positionals.length !== 2) reject('unparseable', 'mv 只接受一个来源一个目标', '');
  ctx.readCheck(positionals[0]); // 密钥类文件不能靠改名变成普通文件再读
  const src = ctx.resolve(positionals[0]);
  let dest = ctx.resolve(positionals[1]);
  try { if (fs.statSync(dest).isDirectory()) dest = path.join(dest, path.basename(src)); } catch (_) { /* 不存在 */ }
  const works = ctx.policy.worksDir;
  if (!insideBoth(src, works) || !insideBoth(dest, works) || src === works) {
    reject('move', 'mv 只能在作品目录里改名、挪位置；挪走作品目录外的东西等于让它从原处消失', HINT_TRASH);
  }
  if (lexists(dest)) reject('delete', `mv 的目标 ${positionals[1]} 已经存在，会被覆盖`, '换一个新名字。');
  ctx.writeCheck(dest);
}

function validateChmod(ctx, args) {
  const { options, positionals } = splitOptions(args);
  if (options.length) reject('permission', `chmod ${options[0]} 不允许（不开递归）`, '');
  const [mode, ...targets] = positionals;
  if (!mode || !targets.length) reject('unparseable', 'chmod 缺参数', '');
  if (!/^0?[0-7]{3}$/.test(mode) && !/^[ugoa]*[-+=][rwxX]+(?:,[ugoa]*[-+=][rwxX]+)*$/.test(mode)) {
    reject('permission', `chmod ${mode}：只允许普通的读写执行权限（不开 setuid/setgid/粘滞位）`, '例如 chmod 644 文件 或 chmod u+x 脚本。');
  }
  for (const t of targets) {
    const abs = ctx.resolve(t);
    if (!insideBoth(abs, ctx.policy.worksDir)) reject('permission', 'chmod 只能改作品目录里的文件', '');
    ctx.writeCheck(t, { allowDirExisting: true, backup: false });
  }
}

function validateFileCommand(ctx, name, words, args) {
  switch (name) {
    case 'unzip': return validateUnzip(ctx, words, args);
    case 'tar': return validateTar(ctx, words, args);
    case 'cp': return validateCp(ctx, args);
    case 'mv': return validateMv(ctx, args);
    case 'chmod': return validateChmod(ctx, args);
    case 'mkdir': {
      const { options, positionals } = splitOptions(args);
      for (const o of options) if (!['-p', '-v', '--parents', '--verbose', '-pv', '-vp'].includes(o)) reject('permission', `mkdir ${o} 不允许`, '');
      if (!positionals.length) reject('unparseable', 'mkdir 缺目录名', '');
      for (const p of positionals) ctx.writeCheck(p, { allowDirExisting: true, backup: false });
      return undefined;
    }
    case 'touch': {
      const { options, positionals } = splitOptions(args);
      for (const o of options) if (!['-a', '-m', '-c'].includes(o)) reject('write-tool', `touch ${o} 不允许`, '');
      for (const p of positionals) ctx.writeCheck(p, { allowDirExisting: true, backup: false });
      return undefined;
    }
    case 'tee': {
      const { options, positionals } = splitOptions(args);
      for (const o of options) if (!['-a', '--append', '-i', '-p'].includes(o)) reject('write-tool', `tee ${o} 不允许`, '');
      for (const p of positionals) ctx.writeCheck(p);
      return undefined;
    }
  }
}

module.exports = { validateFileCommand };
