// SPDX-License-Identifier: AGPL-3.0-only
'use strict';

// 出站脱敏：把文字里的密钥、令牌遮掉（按形态认，加上本服务实际持有的密钥值原文照遮）。
// 桥、引擎、工具、心跳、provider 的错误诊断都要用它，是最底层的通用件；
// 原来写在 safety/safety.cjs 里，和危险命令判定、路径白名单混在一个文件，provider 为了脱敏得依赖 safety。
// 正文从 safety.cjs 原样搬来（来源和用途见那里的文件头）；safety.cjs 照旧导出 redactSensitiveText。

const fs = require('node:fs');
const { deployPath } = require('../config/deploy-root.js');

// ---------- 出站脱敏（L3） ----------
// 覆盖：Telegram bot token（含 URL bot<ID>:<token> 嵌入式）/ OpenAI/Anthropic key /
//       GitHub PAT / AWS access key / HTTP Bearer / 通用 key=value（.env / curl -H 等）
// 形态规则只能覆盖已知格式，所以还要按完整密钥值精确遮挡。
// token 等已知格式，key 单独出现（没有 XXX_KEY= 前缀）时智谱/首选中转站/opencode 这类
// 格式会漏。这里把本服务实际持有的密钥值（同目录 .env/.env.openrouter + 进程环境变量中
// 名字带 KEY/TOKEN/SECRET/PASS 的值）收集起来，出现原文就遮。缓存 60 秒，读不到就跳过。
const SECRET_NAME_PATTERN = /(KEY|TOKEN|SECRET|PASS)/i;
const SECRET_MIN_LENGTH = 12;
let secretValueCache = { at: 0, values: [] };
function readSafeSmallFile(filePath, maxBytes = 512 * 1024) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function collectJsonSecrets(node, consider, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonSecrets(item, consider, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string') consider(k, v);
    else if (v && typeof v === 'object') collectJsonSecrets(v, consider, depth + 1);
  }
}

function collectSecretValues() {
  const now = Date.now();
  if (now - secretValueCache.at < 60_000) return secretValueCache.values;
  const values = new Set();
  const consider = (name, raw) => {
    if (!SECRET_NAME_PATTERN.test(String(name || ''))) return;
    const value = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
    // 防误伤：路径、纯数字、URL 不当作密钥值
    if (value.length < SECRET_MIN_LENGTH || /\s/.test(value)) return;
    if (value.startsWith('/') || /^\d+$/.test(value) || /^[a-z]+:\/\//i.test(value)) return;
    values.add(value);
  };
  for (const file of ['.env', '.env.openrouter']) {
    const content = readSafeSmallFile(deployPath(file));
    if (!content) continue;
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) consider(m[1], m[2]);
    }
  }
  const stationsJson = readSafeSmallFile(deployPath('secrets', 'stations.json'));
  if (stationsJson) {
    try { collectJsonSecrets(JSON.parse(stationsJson), consider); } catch (_) {}
  }
  const setupCode = readSafeSmallFile(deployPath('console', 'setup-code'), 4096);
  if (setupCode) {
    const trimmed = setupCode.trim();
    if (trimmed.length >= SECRET_MIN_LENGTH && !/\s/.test(trimmed)) values.add(trimmed);
  }
  for (const [name, value] of Object.entries(process.env)) consider(name, value);
  // 长的先换，避免一个值是另一个值的子串时只遮掉一半
  secretValueCache = { at: now, values: [...values].sort((a, b) => b.length - a.length) };
  return secretValueCache.values;
}

function redactKnownSecretValues(text) {
  let out = text;
  for (const secret of collectSecretValues()) {
    if (out.includes(secret)) out = out.split(secret).join('[secret-value-redacted]');
  }
  return out;
}

function redactSensitiveText(value) {
  return redactKnownSecretValues(String(value || ''))
    // 任意长度数字配长尾部的规则会误判带哈希的作品回执，导致整条心跳被丢弃。
    // 按 Telegram bot token 的数字段和字母数字尾部形状匹配，避免误报。
    //（留 33–40 的余量，宁可多认几个真 token）；64 位的回执哈希、前面接着别的冒号段的，都不算。
    .replace(/(?<![0-9A-Za-z_:-])(?:bot)?\d{8,10}:[A-Za-z0-9_-]{33,40}(?![A-Za-z0-9_-])/g, '[telegram-token-redacted]')
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, '[openai-anthropic-key-redacted]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[github-token-redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[github-pat-redacted]')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '[aws-access-key-redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{20,}/gi, 'Bearer [token-redacted]')
    // 智谱 id.secret 形态（不以 sk- 开头，靠下面的键名规则兜不住裸值）
    .replace(/\b[0-9a-f]{32}\.[A-Za-z0-9]{16}\b/g, '[zhipu-key-redacted]')
    // JSON 风格 "apiKey": "..."：键名后紧跟引号，下面的 key=value 规则匹配不到
    .replace(/("[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|token|_key)"\s*:\s*)"[^"]*"/gi,
      (_m, prefix) => `${prefix}"[secret-redacted]"`)
    // 通用 key=value：双引号 / 单引号 / 无引号三分支（允许 value 内嵌另一种引号）
    // 键名允许任意 [A-Za-z0-9_] 前缀并补 *_KEY——旧写法的 \b 在
    // NEWAPI_KEY / FOLD_API_KEY 的下划线后不成立，ZHIPU_KEY 等也不在列表里，原样放行。
    .replace(/(\b[A-Za-z0-9_]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|token|_key)\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s'"]+))/gi,
      (m, prefix, dq, sq, unq) => {
        // 前面的专用规则已经换成 [xxx-redacted] 标记的值保持原样，保留更具体的类别
        if (/^\[[a-z-]+-redacted\]$/.test(dq ?? sq ?? unq ?? '')) return m;
        if (dq !== undefined) return `${prefix}"[secret-redacted]"`;
        if (sq !== undefined) return `${prefix}'[secret-redacted]'`;
        return `${prefix}[secret-redacted]`;
      });
}

module.exports = { redactSensitiveText };
