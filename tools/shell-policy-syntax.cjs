// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { reject, HINT_QUOTE, HINT_WRITE_FILE } = require('./shell-policy-diagnostics.cjs');

// ---------- 1. 切词 ----------
function tokenize(src) {
  const tokens = [];
  let word = null;
  let i = 0;
  const n = src.length;
  const ensure = () => { if (!word) word = { chars: [], quoted: [] }; };
  const push = (ch, quoted) => { ensure(); word.chars.push(ch); word.quoted.push(quoted); };
  const endWord = () => { if (word) { tokens.push({ type: 'word', ...word }); word = null; } };
  const dollar = (at, inDouble) => {
    const next = src[at + 1];
    if (next === undefined) return;
    if (next === '(') reject('substitution', '命令里有 $( ) 命令替换', '先单独跑里面那条命令，看到结果后再把结果写进下一条命令。');
    if (next === '{' || /[A-Za-z_0-9@*#?$!-]/.test(next)) {
      reject('expansion', '命令里有 $变量 展开', '把变量的实际值直接写进命令；要原样输出 $ 就用单引号括起来。');
    }
    if (!inDouble && (next === "'" || next === '"')) reject('expansion', "命令里有 $'…' 或 $\"…\" 这类特殊引号", HINT_QUOTE);
  };
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') { endWord(); i += 1; continue; }
    if (ch === '\n') { endWord(); tokens.push({ type: 'op', op: ';' }); i += 1; continue; }
    if (ch === '\r' || ch === '\0' || ch === '\f' || ch === '\v') reject('unparseable', '命令里有控制字符', '只用普通的空格和换行。');
    if (ch === '#' && !word) { while (i < n && src[i] !== '\n') i += 1; continue; }
    if (ch === '\\') {
      if (i + 1 >= n) reject('unparseable', '命令以反斜杠结尾', '');
      if (src[i + 1] === '\n') { i += 2; continue; }
      push(src[i + 1], true); i += 2; continue;
    }
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) reject('unparseable', '单引号没有配对', '检查引号是不是成对。');
      ensure();
      for (const c of src.slice(i + 1, end)) push(c, true);
      i = end + 1; continue;
    }
    if (ch === '"') {
      ensure();
      i += 1;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '"') { closed = true; i += 1; break; }
        if (c === '\\') {
          const next = src[i + 1];
          if (next !== undefined && '$`"\\\n'.includes(next)) { if (next !== '\n') push(next, true); i += 2; continue; }
          push('\\', true); i += 1; continue;
        }
        if (c === '`') reject('substitution', '命令里有反引号命令替换', '先单独跑里面那条命令，再把结果写进下一条。');
        if (c === '$') dollar(i, true);
        push(c, true); i += 1;
      }
      if (!closed) reject('unparseable', '双引号没有配对', '检查引号是不是成对。');
      continue;
    }
    if (ch === '`') reject('substitution', '命令里有反引号命令替换', '先单独跑里面那条命令，再把结果写进下一条。');
    if (ch === '$') { dollar(i, false); push(ch, false); i += 1; continue; }
    if (ch === '(' || ch === ')') reject('subshell', '命令里有括号（子 shell 或进程替换）', `一条一条写，用 && 或 ; 串起来。${HINT_QUOTE}`);
    if (ch === '{' || ch === '}') reject('subshell', '命令里有花括号（代码块或花括号展开）', HINT_QUOTE);
    if (ch === ';') {
      endWord();
      if (src[i + 1] === ';') reject('unparseable', '命令里有 ;;', '');
      tokens.push({ type: 'op', op: ';' }); i += 1; continue;
    }
    if (ch === '&') {
      endWord();
      if (src[i + 1] === '&') { tokens.push({ type: 'op', op: '&&' }); i += 2; continue; }
      if (src[i + 1] === '>') {
        const append = src[i + 2] === '>';
        tokens.push({ type: 'redir', op: append ? '>>' : '>', fd: 'both' }); i += append ? 3 : 2; continue;
      }
      reject('background', '命令里有 &（放到后台跑）', '后台进程桥管不住，去掉 &，需要长跑就调大 timeoutMs。');
    }
    if (ch === '|') {
      endWord();
      if (src[i + 1] === '|') { tokens.push({ type: 'op', op: '||' }); i += 2; continue; }
      if (src[i + 1] === '&') reject('unparseable', '命令里有 |&', '写成 2>&1 |。');
      tokens.push({ type: 'op', op: '|' }); i += 1; continue;
    }
    if (ch === '>' || ch === '<') {
      let fd = null;
      if (word && word.chars.length && word.chars.every((c, k) => /[0-9]/.test(c) && !word.quoted[k])) {
        fd = Number(word.chars.join(''));
        word = null;
      } else endWord();
      const next = src[i + 1];
      if (ch === '>') {
        if (next === '>') { tokens.push({ type: 'redir', op: '>>', fd }); i += 2; continue; }
        if (next === '|') reject('unparseable', '命令里有 >|（强制覆盖）', HINT_WRITE_FILE);
        if (next === '&') {
          let j = i + 2;
          let digits = '';
          while (j < n && /[0-9]/.test(src[j])) { digits += src[j]; j += 1; }
          if (!digits) reject('unparseable', '只认 2>&1、>&2 这类把输出并到另一个输出的写法', '要写文件就用 > 文件名。');
          tokens.push({ type: 'dup', fd: fd ?? 1, to: Number(digits) }); i = j; continue;
        }
        if (next === '(') reject('subshell', '命令里有 >( ) 进程替换', '一条一条写。');
        tokens.push({ type: 'redir', op: '>', fd }); i += 1; continue;
      }
      if (next === '<') reject('heredoc', '命令里有 here-doc / here-string（<< 或 <<<）', '要写多行内容先用 write_file 写进文件，再用命令读它。');
      if (next === '>' || next === '&') reject('unparseable', '命令里有 <> 或 <& 这类重定向', '');
      if (next === '(') reject('subshell', '命令里有 <( ) 进程替换', '一条一条写。');
      tokens.push({ type: 'redir', op: '<', fd }); i += 1; continue;
    }
    push(ch, false);
    i += 1;
  }
  endWord();
  return tokens;
}

function parse(src) {
  const tokens = tokenize(src);
  const segments = [];
  const ops = [];
  let current = { words: [], redirs: [] };
  const empty = () => !current.words.length && !current.redirs.length;
  for (let k = 0; k < tokens.length; k += 1) {
    const token = tokens[k];
    if (token.type === 'word') current.words.push(token);
    else if (token.type === 'redir') {
      const target = tokens[k + 1];
      if (!target || target.type !== 'word') reject('unparseable', '重定向符号后面没有文件名', '');
      current.redirs.push({ op: token.op, fd: token.fd, target });
      k += 1;
    } else if (token.type === 'dup') current.redirs.push({ op: 'dup', fd: token.fd, to: token.to });
    else if (token.type === 'op') {
      if (empty()) {
        // 空行、多余的分号、&& / | 后面换行接着写：跳过；别的空段是语法错
        if (token.op === ';') continue;
        reject('unparseable', `${token.op} 前面缺命令`, '');
      }
      segments.push(current);
      current = { words: [], redirs: [] };
      ops.push(token.op);
    }
  }
  if (!empty()) segments.push(current);
  else if (ops.length) {
    if (ops[ops.length - 1] !== ';') reject('unparseable', `命令以 ${ops[ops.length - 1]} 结尾`, '');
    ops.pop();
  }
  if (!segments.length) reject('unparseable', '没有可执行的命令', '');
  return { segments, ops };
}

// ---------- 2. 词的展开（~ 和通配符，在这里做，不留给 bash） ----------
const GLOB_LIMIT = 2000;

function wordText(word) { return word.chars.join(''); }
function hasGlob(word) { return word.chars.some((c, k) => !word.quoted[k] && (c === '*' || c === '?' || c === '[')); }

function expandTilde(word, home) {
  if (word.chars[0] !== '~' || word.quoted[0]) return word;
  if (word.chars.length === 1 || word.chars[1] === '/') {
    const chars = [...home, ...word.chars.slice(1)];
    return { chars, quoted: [...Array.from(home, () => true), ...word.quoted.slice(1)] };
  }
  return reject('expansion', '命令里有 ~用户名 这种写法', '直接写绝对路径。');
}

function componentRegex(chars, quoted) {
  let out = '';
  for (let k = 0; k < chars.length; k += 1) {
    const c = chars[k];
    if (!quoted[k] && c === '*') out += '[^/]*';
    else if (!quoted[k] && c === '?') out += '[^/]';
    else if (!quoted[k] && c === '[') {
      let j = k + 1;
      let body = '';
      if (chars[j] === '!' || chars[j] === '^') { body += '^'; j += 1; }
      if (chars[j] === ']') { body += '\\]'; j += 1; }
      while (j < chars.length && chars[j] !== ']') { body += chars[j] === '\\' ? '\\\\' : chars[j]; j += 1; }
      if (j >= chars.length) { out += '\\['; continue; }
      out += `[${body}]`;
      k = j;
    } else out += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'u');
}

function expandGlob(word, cwd) {
  const chars = word.chars;
  const quoted = word.quoted;
  const isAbs = chars[0] === '/';
  const comps = [];
  let cur = { c: [], q: [] };
  for (let k = 0; k < chars.length; k += 1) {
    if (chars[k] === '/') { comps.push(cur); cur = { c: [], q: [] }; } else { cur.c.push(chars[k]); cur.q.push(quoted[k]); }
  }
  comps.push(cur);
  const parts = comps.filter((comp, index) => comp.c.length || (index === comps.length - 1 ? false : index > 0));
  let results = [{ abs: isAbs ? '/' : cwd, shown: isAbs ? '/' : '' }];
  for (const comp of parts) {
    const globbed = comp.c.some((c, k) => !comp.q[k] && (c === '*' || c === '?' || c === '['));
    const next = [];
    for (const r of results) {
      const join = (name) => ({ abs: path.join(r.abs, name), shown: r.shown ? (r.shown.endsWith('/') ? r.shown + name : `${r.shown}/${name}`) : name });
      if (!globbed) { next.push(join(comp.c.join(''))); continue; }
      let names = [];
      try { names = fs.readdirSync(r.abs); } catch (_) { continue; }
      const re = componentRegex(comp.c, comp.q);
      const dotOk = comp.c[0] === '.';
      for (const name of names.sort()) {
        if (name.startsWith('.') && !dotOk) continue;
        if (re.test(name)) next.push(join(name));
      }
    }
    results = next;
    if (results.length > GLOB_LIMIT) reject('glob', `通配符匹配了太多文件（超过 ${GLOB_LIMIT} 个）`, '把范围写窄一点。');
  }
  results = results.filter((r) => { try { fs.lstatSync(r.abs); return true; } catch (_) { return false; } });
  return results.length ? results.map((r) => r.shown) : null;
}

function splitOptions(args) {
  const options = [];
  const positionals = [];
  let ended = false;
  for (const arg of args) {
    if (!ended && arg === '--') { ended = true; continue; }
    if (!ended && arg.startsWith('-') && arg !== '-') options.push(arg); else positionals.push(arg);
  }
  return { options, positionals };
}
const shortCluster = (arg, letter) => /^-[A-Za-z0-9]+$/.test(arg) && !arg.startsWith('--') && arg.slice(1).includes(letter);

// ---------- 4. 拼回去 ----------
function quote(word) {
  const text = String(word);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

module.exports = { tokenize, parse, wordText, hasGlob, expandTilde, expandGlob, quote, splitOptions, shortCluster };
