// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');
/*
 * safety.cjs —— 角色桥安全模块
 *
 * 该模块从共享的桥安全逻辑移植。命令写入目标解析和危险命令判定沿用移植时的语义。
 * 路径白名单按真实路径校验，以免符号链接让词法路径误判。当前调用方用写入目标判断做事后审计，
 * 用路径白名单做日记写入校验，出站文本统一走脱敏。两份实现分别维护，改动时应核对双方测试。
 * 两份实现独立演进，改动时手动同步并跑双方 smoke。
 */
const fs = require('node:fs');
const path = require('node:path');
const { redactSensitiveText } = require('../core/text/sensitive-text-redaction.js');

// ---------- 事后审计（L4）：命令痕迹分析 ----------
function commandText(command) {
  if (Array.isArray(command)) return command.join(' ');
  return String(command || '');
}

// 从命令字符串提取写入目标路径（best-effort 静态分析，宁可多报不漏报）
function extractWriteTargets(command) {
  const text = commandText(command);
  const targets = [];
  // > file / >> file（排除 >&2 fd 重定向，/dev/null 由下方 filter 排除）
  for (const match of text.matchAll(/(?:^|[\s;&|])>{1,2}\s*([^\s;&|<>]+)/g)) {
    targets.push(match[1]);
  }
  // cp src... dest / mv src... dest —— 取最后一个非 flag token 当 dest
  for (const match of text.matchAll(/\b(?:cp|mv)\s+([^;&|]+)/gi)) {
    const tokens = match[1].trim().split(/\s+/).filter((t) => !t.startsWith('-'));
    if (tokens.length >= 2) targets.push(tokens[tokens.length - 1]);
  }
  // tee file / tee -a file
  for (const match of text.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|]+)/gi)) {
    targets.push(match[1]);
  }
  // dd of=file
  for (const match of text.matchAll(/\bof=([^\s;&|]+)/gi)) {
    targets.push(match[1]);
  }
  return targets
    .map((t) => t.replace(/^['"]|['"]$/g, ''))
    .filter((t) => t && t !== '/dev/null' && t !== '&1' && t !== '&2');
}

// 危险命令黑名单
function isDangerousCommand(command) {
  const text = commandText(command);
  return [
    /\brm\s+[^;&|]*(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/i,
    /\bsudo\b/i,
    /\bgit\s+clean\b[^;&|]*(?:-[a-zA-Z]*[fx]|--force)/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bgit\s+checkout\s+--\s/i,
    /\bgit\s+push\b[^;&|]*(?:--force-with-lease|--force|\s-f\b)/i,
    /\bchmod\s+[^;&|]*(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b/i,
    /\bchown\s+[^;&|]*(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b/i,
    /\bdd\s+[^;&|]*(?:if=|of=)/i,
    /\bdiskutil\b/i,
    /\bmkfs\b/i,
    /\blaunchctl\s+(?:bootout|remove|unload|kickstart|stop|disable|kill)\b/i,
    /\b(?:killall|pkill)\b/i,
    /(?:^|\s|\/)kill\s+(?:-|\d)/i,
    /\|\s*(?:sh|bash|zsh|fish|ksh|tcsh|dash)\b/i,
    /\b(?:node|python|python3|ruby|perl)\s+-[ec]\b/i,
    /\bshred\b/i,
    /\btruncate\s+-s\s+0\b/i,
    /\bfind\s+[^;&|]*-delete\b/i,
    /\bxargs\s+[^;&|]*\brm\b/i,
    />\s*\/dev\/(?:sd[a-z]|disk\d|rdisk\d)/,
    /\b\d+:[A-Za-z0-9_-]{30,}\b/,   // telegram token 出现在命令里
  ].some((pattern) => pattern.test(text));
}

// ---------- 日记写入校验（修复版） ----------
// 对"最深存在的祖先"做 realpath，再拼回不存在的尾部（要写的文件可能还不存在）
function resolveRealPath(target) {
  let current = target;
  const missingTail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missingTail);
    } catch (_) {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missingTail); // 连根都不存在，原样返回
      missingTail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function normalizeAllowedRoots(roots, fallbackRoot) {
  const values = Array.isArray(roots) && roots.length ? roots : [fallbackRoot];
  return [...new Set(values.map((root) => path.resolve(root)))];
}

// 修复版：filePath 与 roots 双侧 realpath 后再比对。
// 原版只做词法 startsWith——日记目录里放一个指向外部的
// symlink 就能把写入"洗"进白名单。
function isPathWithinRoots(filePath, roots, cwd) {
  // 安全谓词的空输入必须 fail-closed：空路径不是"在白名单内"，是"没有路径"。
  // 当前调用点都不会传空，这是防御未来调用方的默认方向。
  if (!filePath) return false;
  const resolved = resolveRealPath(path.resolve(path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath)));
  return roots.some((root) => {
    const realRoot = resolveRealPath(path.resolve(root));
    return resolved === realRoot || resolved.startsWith(`${realRoot}${path.sep}`);
  });
}


// 只拦灾难级命令，保留常规操作的可用性。
// 只拦执行了就收不回来、或会连累全体其他桥/机器的命令。普通 rm、git、systemctl status、
// 重启单个非项目服务、kill 某个 PID 都不拦。引号里的文字（echo/写文档/commit message）
// 不参与匹配，避免把「讨论这条命令」当成「执行这条命令」；但 bash -c / sh -c / eval
// 后面的引号内容会被当作命令再查一遍。
const CATASTROPHIC_RULES = [
  { re: /\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-[a-zA-Z-]+\s+)*(?:--\s+)?(?:\/|\/\*|~|~\/|\$HOME|\/(?:srv|etc|usr|var|home|root|boot|bin|sbin|lib|lib64|opt))\/?(?:\s|$|;|&|\|)/,
    reason: `递归删除根目录或系统/${runtimeName('collectiveLabel')}顶层目录` },
  { re: new RegExp(String.raw`\brm\s+[^;&|]*(?:${RegExp.escape(runtimeName('conversationHistoryFile'))}|transcript\.jsonl|\/srv\/${RegExp.escape(runtimeName('agentKey'))}\/state(?:\/|\s|$)|semantic-memory\/|memory-cards\/)`),
    reason: `删除 ${runtimeName('agentDisplay')} 的对话历史或记忆` },
  { re: new RegExp(String.raw`(?:^|[;&|]\s*|\s)(?:>|:\s*>|truncate\s+-s\s*0)\s*[^\s;&|]*(?:${RegExp.escape(runtimeName('conversationHistoryFile'))}|transcript\.jsonl)`),
    reason: `清空 ${runtimeName('agentDisplay')} 的对话历史或记忆库` },
  { re: /\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+[^;&|]*\bof=\/dev\/(?!null\b)|\bshred\s+[^;&|]*\/dev\/|>\s*\/dev\/(?:sd|vd|nvme|xvd)/,
    reason: '格式化或直接写块设备' },
  { re: /(?:^\s*|[;&|(]\s*|\bsudo\s+)(?:shutdown|poweroff|halt|reboot)(?=\s|$|;|&|\|)|(?:^\s*|[;&|(]\s*|\bsudo\s+)init\s+[06]\b|\bsystemctl\s+(?:poweroff|reboot|halt|kexec|emergency|rescue)\b/m,
    reason: '关机或重启整台机器' },
  { re: new RegExp(String.raw`\bsystemctl\s+(?:--[a-z-]+\s+)*(?:stop|disable|mask|kill)\s+[^;&|]*\b(?:${runtimeName('protectedUnits')})`),
    reason: `停掉${runtimeName('collectiveLabel')}桥、记忆服务、同步或 SSH 服务` },
  { re: /\btmux\s+(?:-[A-Za-z]\s+\S+\s+)*kill-server\b/, reason: `kill tmux server（${runtimeName('allMembersLabel')} session 一起死）` },
  { re: /\bkill\s+(?:-[A-Z0-9]+\s+)*-1\b|\b(?:pkill|killall)\s+(?:-[A-Za-z0-9]+\s+)*(?:-u\s+\S+|node|python3?|tmux|sshd|syncthing|systemd)\b/,
    reason: '批量杀进程（会连带同机其他服务的进程）' },
  // 同用户自杀（pkill -f 引擎）、删角色自己的代码树、整块挪走同步树都没拦住。
  { re: new RegExp(String.raw`\b(?:pkill|killall)\s+[^;&|]*\b(?:${runtimeName('protectedProcesses')})\b`),
    reason: `按名字杀${runtimeName('collectiveLabel')}桥或同步进程` },
  { re: new RegExp(String.raw`\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+[^;&|]*\/srv\/(?:${runtimeName('protectedTree')})(?:\/(?:current|tree|state)?)?\/?(?:\s|$|;|&|\|)`),
    reason: `递归删除${runtimeName('collectiveLabel')}桥代码树、状态目录或同步树` },
  { re: new RegExp(String.raw`\bmv\s+[^;&|]*\/srv\/${RegExp.escape(runtimeName('projectNamespace'))}\/[^\s;&|\/]+\/?\s+\S+`),
    reason: '整块挪走部署目录，同步工具可能把删除传到其他机器' },
  { re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'fork 炸弹' },
  { re: /\bjournalctl\s+[^;&|]*--vacuum-(?:time|size|files)\b/, reason: '清空系统日志' },
  { re: /\bcrontab\s+(?:-u\s+\S+\s+)?-r\b/, reason: '删除整张 crontab' },
  { re: /\b(?:chmod|chown)\s+(?:-[a-zA-Z]*R[a-zA-Z]*\s+)\S+\s+\/(?:\s|$|srv\b|etc\b|usr\b|home\b|root\b)/, reason: '递归改根目录或系统目录的权限/属主' },
  { re: /\bgit\s+(?:-C\s+\S+\s+)?(?:push\s+[^;&|]*(?:--force\b|-f\b|--force-with-lease\b)|reset\s+--hard\b|clean\s+-[a-zA-Z]*f[a-zA-Z]*d|clean\s+-[a-zA-Z]*d[a-zA-Z]*f)/,
    reason: 'git 强推 / reset --hard / clean -fd（会抹掉未提交的改动）' },
];

// Only lexical execution contexts are inspected here, not a complete shell parser.
// A literal quoted command stays data; command substitution and shell stdin do not.
function substitutionBodies(text, { quoteAware = true } = {}) {
  const bodies = [];
  let quote = '';
  function closingParen(start) {
    let depth = 1;
    let q = '';
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\' && q !== "'") { i += 1; continue; }
      if (q === "'") { if (ch === q) q = ''; continue; }
      if (ch === '"') { q = q === '"' ? '' : '"'; continue; }
      if (ch === "'" && !q) { q = ch; continue; }
      if (ch === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
        const end = closingParen(i + 2);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (q) continue;
      if (ch === '(') depth += 1;
      if (ch === ')' && --depth === 0) return i;
    }
    return -1;
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && quote !== "'") { i += 1; continue; }
    if (quoteAware && quote === "'") { if (ch === quote) quote = ''; continue; }
    if (quoteAware && ch === "'" && !quote) { quote = ch; continue; }
    if (quoteAware && ch === '"') { quote = quote === '"' ? '' : '"'; continue; }
    if (ch === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      const end = closingParen(i + 2);
      if (end < 0) continue;
      bodies.push(text.slice(i + 2, end));
      i = end;
    } else if (ch === '`') {
      let end = i + 1;
      for (; end < text.length; end += 1) {
        if (text[end] === '\\') end += 1;
        else if (text[end] === '`') break;
      }
      if (end < text.length) { bodies.push(text.slice(i + 1, end)); i = end; }
    }
  }
  return bodies;
}

function unquotedOperatorAt(text, end) {
  let quote = '';
  for (let i = 0; i < end; i += 1) {
    if (text[i] === '\\' && quote !== "'") { i += 1; continue; }
    if (quote) { if (text[i] === quote) quote = ''; }
    else if (text[i] === "'" || text[i] === '"') quote = text[i];
  }
  return !quote;
}

function stripQuotedForScan(command) {
  const text = String(command || '');
  const inner = [];
  const noHeredoc = text.replace(/([^\n]*)<<-?\s*(['"]?)(\w+)\2[^\n]*\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/g,
    (_match, header, delimiterQuote, _delimiter, body, offset) => {
      if (!unquotedOperatorAt(text, offset + header.length)) return _match;
      // A shell reads stdin as executable code even with a quoted delimiter.
      if (/(?:^|[\s;&|])(?:\/\S*\/)?(?:bash|sh|zsh|dash)(?:\s|$)/.test(header)) {
        inner.push(...stripQuotedForScan(body));
      } else if (!delimiterQuote) {
        // Non-shell unquoted heredoc: only substitutions execute, not its prose.
        for (const source of substitutionBodies(body, { quoteAware: false })) inner.push(...stripQuotedForScan(source));
      }
      return `${header}\n`;
    });
  for (const m of noHeredoc.matchAll(/\b(?:bash|sh|zsh|dash)\s+(?:-[a-z]*\s+)*-[a-z]*c[a-z]*\s+(['"])([\s\S]*?)\1|\beval\s+(['"])([\s\S]*?)\3/g)) {
    if (unquotedOperatorAt(noHeredoc, m.index)) inner.push(...stripQuotedForScan(m[2] ?? m[4] ?? ''));
  }
  for (const source of substitutionBodies(noHeredoc)) inner.push(...stripQuotedForScan(source));
  // 引号与转义写法先归一化，再按同一套命令规则判断。
  // 引号里没有空白的是「被引起来的一个词」（路径、命令名），解开引号原样参与匹配；
  // 有空白的才当成一段话（echo/commit message）换成空格。引号外的反斜杠转义也先解开。
  const outer = noHeredoc
    .replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_m, single, double) => {
      const body = single ?? String(double).replace(/\\(.)/g, '$1');
      return /\s/.test(body) ? ' ' : body;
    })
    .replace(/\\(.)/g, '$1');
  return [outer, ...inner];
}

function catastrophicCommandReason(command) {
  for (const segment of stripQuotedForScan(command)) {
    for (const rule of CATASTROPHIC_RULES) {
      if (rule.re.test(segment)) return rule.reason;
    }
  }
  return null;
}

module.exports = {
  catastrophicCommandReason,
  redactSensitiveText,
  extractWriteTargets,
  isDangerousCommand,
  isPathWithinRoots,
  normalizeAllowedRoots,
  resolveRealPath,
};
