// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

const { requirePersonaSection } = require('../core/contracts/persona-pack.js');

const fs = require('node:fs');
const path = require('node:path');
const { redactSensitiveText, isPathWithinRoots } = require('../safety/safety.cjs');
const { isSecretPath, denied: toolDenied } = require('./tool-policy.cjs');

const READ_FILE_MAX_BYTES = 200 * 1024;

// ---------- read_file 拒绝清单（广泛只读之外的最后一道门） ----------
const READ_FILE_DENY_PATTERNS = [
  /\.env(\..*)?$/i,
  /\.ssh\//i,
  /\.gnupg\//i,
  /\/Keychains\//i,
  /Login Data$/i,
  /\/Telegram\b/i,
  /\.mcp\.json$/i,
  /openrouter/i,
  /credential/i,
  /\.pem$|\.key$|id_rsa|id_ed25519/i,
];
function isDeniedPath(resolvedPath) {
  return READ_FILE_DENY_PATTERNS.some((re) => re.test(resolvedPath));
}

// ---------- 工具：read_file（五.2：广泛只读 + denylist + 大小上限 + realpath 防 symlink + 出站脱敏） ----------
// 读整机放开；只有密钥类文件不读（开关 toolPolicy.secretReadGuard，默认开，主人已同意定为规则）。
// 判定用 tool-policy.cjs 的 isSecretPath，与 run_command、search_code 同一把尺子。不传 policy 时保持旧行为（只读 roots）。
function buildReadFileTool(allowedRoots = [], policy = null) {
  const readAnywhere = Boolean(policy?.readAnywhere);
  const secretGuard = policy ? policy.secretReadGuard : true;
  const isSecret = (p) => (policy ? isSecretPath(p) : isDeniedPath(p));
  return {
    definition: {
      type: 'function',
      function: {
        name: 'read_file',
        description: readAnywhere
          ? '读取本机任意文本文件；传目录路径则列出该目录下的文件名（仅文本，有大小上限；.env、私钥、token/凭据这类密钥文件不读）'
          : '读取本地磁盘上的文本文件内容；传目录路径则列出该目录下的文件名（仅文本，有大小上限，敏感凭证类文件禁止读取）',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '要读取的文件绝对路径，或要列出内容的目录绝对路径' } },
          required: ['path'],
        },
      },
    },
    async execute(args, requestContext = null) {
      const rawPath = String(args?.path || '');
      if (!rawPath) return { error: '缺少 path 参数' };
      let resolved;
      try {
        resolved = fs.realpathSync(rawPath); // realpath 先行，防 symlink 绕过 denylist
      } catch (error) {
        return { error: `文件不存在或路径无法解析：${error.message}` };
      }
      if (secretGuard && (isSecret(resolved) || isSecret(path.resolve(rawPath)))) {
        const reason = '这个文件在禁止读取范围内（.env、私钥、token/凭据这类密钥文件）';
        return policy
          ? toolDenied(policy, { tool: 'read_file', rule: 'secret-read', reason, subject: rawPath, context: requestContext,
            hint: requirePersonaSection('dm').readConfigOwnerHint(requirePersonaSection('names')) })
          : { error: reason };
      }
      if (!readAnywhere && (!allowedRoots.length || !isPathWithinRoots(resolved, allowedRoots, process.cwd()))) {
        return { error: '这个文件不在 read_file 明确允许的目录范围内' };
      }
      let stat;
      try {
        stat = fs.statSync(resolved);
      } catch (error) {
        return { error: `无法访问文件：${error.message}` };
      }
      if (stat.isDirectory()) {
        // 目录不再一律报错，改为返回文件名列表——
        // 角色靠角色笔记/折叠日志找回记忆时，日记文件名带自由标题，跨会话
        // 猜不出来，列不了目录等于进不去。只返回名字不返回任何内容；每个条目
        // 拼回完整路径过一遍 denylist，命中的名字直接不出现在列表里；真正读取
        // 仍走单文件路径上的全部检查（realpath / denylist / roots / 大小上限）。
        const DIR_LIST_MAX = 200;
        let dirents;
        try {
          dirents = fs.readdirSync(resolved, { withFileTypes: true });
        } catch (error) {
          return { error: `无法列出目录：${error.message}` };
        }
        const entries = dirents
          // 点开头的隐藏条目一律不列（.git/ .DS_Store .env…）——找记忆用不上它们，
          // 而 .git/config 这类路径又不在 denylist 正则覆盖里，不列出=不引导去读
          .filter((entry) => !entry.name.startsWith('.'))
          .filter((entry) => !(secretGuard && isSecret(path.join(resolved, entry.name))))
          .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
        const truncated = entries.length > DIR_LIST_MAX;
        return {
          directory: resolved,
          entries: truncated ? entries.slice(0, DIR_LIST_MAX) : entries,
          ...(truncated ? { note: `目录共 ${entries.length} 项，只显示前 ${DIR_LIST_MAX} 项` } : {}),
        };
      }
      if (!stat.isFile()) {
        return { error: '这个路径不是普通文件（设备文件、管道或套接字不能读取）' };
      }
      if (stat.size > READ_FILE_MAX_BYTES) {
        return { error: `文件过大（${(stat.size / 1024).toFixed(0)}KB），超过 ${READ_FILE_MAX_BYTES / 1024}KB 上限` };
      }
      let content;
      let fd = null;
      try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
        fd = fs.openSync(resolved, flags);
        const fstat = fs.fstatSync(fd);
        if (!fstat.isFile()) return { error: '这个路径不是普通文件（设备文件、管道或套接字不能读取）' };
        if (fstat.size > READ_FILE_MAX_BYTES) {
          return { error: `文件过大（${(fstat.size / 1024).toFixed(0)}KB），超过 ${READ_FILE_MAX_BYTES / 1024}KB 上限` };
        }
        const buf = Buffer.alloc(READ_FILE_MAX_BYTES + 1);
        let offset = 0;
        while (offset < buf.length) {
          const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
          if (n <= 0) break;
          offset += n;
        }
        if (offset > READ_FILE_MAX_BYTES) {
          return { error: `文件过大，超过 ${READ_FILE_MAX_BYTES / 1024}KB 上限` };
        }
        content = buf.subarray(0, offset).toString('utf8');
      } catch (error) {
        return { error: `读取失败（可能是二进制文件，本工具只支持文本）：${error.message}` };
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
      }
      // 出站脱敏兜底：denylist 万一漏了什么，这是最后一道网
      return { content: redactSensitiveText(content) };
    },
  };
}

module.exports = { buildReadFileTool };
