// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');
/*
 * tool-policy.cjs —— 角色本机工具（read_file / write_file / run_command / move_to_trash / search_code）的权限规则
 *
 * 本机工具按读、写和执行分别判断权限。
 *   读全放开（密钥类文件除外，开关 secretReadGuard，默认开，人类已同意定为正式规则）；
 *   新建文件放开，改已有文件先自动备份，备份失败就不写；受保护的路径不写；
 *   删一律不行，要「删」就挪进回收目录（不自动清）；
 * 作品目录（默认作品目录）里随便建、随便改（改也留备份）。
 * API 线和 agy 线调的是同一个工具实现，所以这里一处生效、两条线同一套。
 *
 * 这个文件只管「路径」：密钥判定、受保护路径、备份、回收、拒绝日志、他新建过的文件登记。
 * 命令的切分和逐段判定在 shell-policy.cjs。
 */
const { requireDeploySection } = require('../core/contracts/deploy-profile.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { redactSensitiveText, resolveRealPath } = require('../safety/safety.cjs');
const { deployRoot, deployPath, codeRoot } = require('../core/config/deploy-root.js');
const { DEFAULTS } = require('../core/config/tool-policy-defaults.js');

// ---------- 密钥类文件 ----------
const SECRET_EXACT_NAMES = new Set([
  '.env', '.netrc', '.pgpass', '.npmrc', '.pypirc', '.git-credentials', '.dockercfg', '.mcp.json', '.htpasswd',
  'login data', 'cookies', 'shadow', 'gshadow', 'setup-code',
]);
const SECRET_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i;
const SECRET_PREFIX = /^id_(?:rsa|dsa|ecdsa|ed25519)/i;
// 文件名里出现这些词（按 . _ - 空格 和驼峰切开后整词比对）就当密钥类。代码和文档文件不按词判，
// 免得 heartbeat-credentials.js、token-budget.js 这种他自己的代码读不了。
const SECRET_WORDS = new Set([
  'key', 'keys', 'apikey', 'apikeys', 'privkey', 'secret', 'secrets', 'token', 'tokens',
  'credential', 'credentials', 'creds', 'cred', 'auth', 'oauth', 'password', 'passwords', 'passwd',
]);
const CODE_OR_DOC_EXT = /\.(?:js|cjs|mjs|ts|tsx|jsx|py|go|rs|java|rb|php|c|h|cc|cpp|hpp|md|html|css|scss|vue|svelte|sql|sh|swift|kt)$/i;
// 目录名：整个目录都算密钥区
const SECRET_DIR_NAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', 'keychains', '.password-store', 'tdata', 'telegram desktop',
  'secrets', 'credentials', 'creds',
]);

function splitWords(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function isSecretName(name) {
  const base = String(name || '');
  const lower = base.toLowerCase();
  if (!lower) return false;
  if (SECRET_EXACT_NAMES.has(lower)) return true;
  if (lower.startsWith('.env.') || (lower.endsWith('.env') && lower !== '.env' && !lower.endsWith('/.env'))) return true;
  if (SECRET_EXT.test(lower) || SECRET_PREFIX.test(lower)) return true;
  if (CODE_OR_DOC_EXT.test(lower)) return false;
  return splitWords(base).some((word) => SECRET_WORDS.has(word));
}

function secretByShape(abs) {
  const segments = abs.split(path.sep).filter(Boolean);
  const lower = segments.map((segment) => segment.toLowerCase());
  for (let i = 0; i < lower.length; i += 1) {
    if (SECRET_DIR_NAMES.has(lower[i])) return true;
    if (lower[i] === '.config' && ['gcloud', 'gh', 'rclone'].includes(lower[i + 1])) return true;
  }
  if (/^\/proc\/[^/]+\/(?:environ|mem|maps)$/.test(abs)) return true;
  if (/\/ssl\/private(?:\/|$)/.test(abs)) return true;
  return segments.length > 0 && isSecretName(segments[segments.length - 1]);
}

/** 词法路径和 realpath 两边都看：符号链接不能把密钥「洗」成普通名字。 */
function isSecretPath(target) {
  if (!target) return false;
  const abs = path.resolve(String(target));
  if (secretByShape(abs)) return true;
  let real = abs;
  try { real = resolveRealPath(abs); } catch (_) { /* 解析不了就只看词法 */ }
  return real !== abs && secretByShape(real);
}

// 给 grep -r 注入的排除名单，和给 search_code 的 exclude（形状判断的近似；精确的过滤在结果上再做一次）
const SECRET_FILE_GLOBS = Object.freeze([
  '.env', '.env.*', '*.env', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.ppk', '*.kdbx',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.netrc', '.pgpass', '.npmrc', '.pypirc', '.git-credentials',
  '.dockercfg', '.mcp.json', '.htpasswd', '*secret*', '*credential*', '*creds*', '*password*', '*passwd*',
  '*apikey*', '*api_key*', '*api-key*', '*auth*', '*privkey*', '*token.*', '*tokens.*', '*token.json', '*tokens.json',
  '*_token', '*-token', '*.token', 'oauth*', 'setup-code',
]);
const SECRET_DIR_GLOBS = Object.freeze([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', 'Keychains', 'tdata', 'secrets', 'credentials',
]);

// ---------- 路径小工具 ----------
function real(p) {
  try { return resolveRealPath(path.resolve(String(p))); } catch (_) { return path.resolve(String(p)); }
}
function within(child, parent) {
  if (!child || !parent) return false;
  const c = path.resolve(child);
  const p = path.resolve(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : `${p}${path.sep}`);
}
/** 词法或 realpath 任一落在 parent 里就算 */
function insideEither(target, parent) {
  if (!parent) return false;
  const abs = path.resolve(String(target));
  return within(abs, parent) || within(real(abs), real(parent)) || within(abs, real(parent));
}
/** 词法和 realpath 都必须落在 parent 里才算（判断「是不是在作品目录里」用这个，防符号链接逃逸） */
function insideBoth(target, parent) {
  if (!parent) return false;
  const abs = path.resolve(String(target));
  return (within(abs, parent) || within(abs, real(parent))) && within(real(abs), real(parent));
}

function otherUserHomes(ownHome, platform) {
  const homes = new Set(['/root', requireDeploySection('paths').otherServiceHome, requireDeploySection('paths').agyServiceData]);
  try {
    if (platform === 'darwin') {
      for (const name of fs.readdirSync('/Users')) {
        if (name === 'Shared' || name.startsWith('.')) continue;
        homes.add(path.join('/Users', name));
      }
    } else {
      for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const fields = line.split(':');
        if (fields.length < 7) continue;
        const uid = Number(fields[2]);
        const home = fields[5];
        if (!home || home === '/' || !path.isAbsolute(home)) continue;
        if (uid === 0 || (uid >= 1000 && uid !== 65534)) homes.add(home);
      }
    }
  } catch (_) { /* 读不到就只用上面那几个固定的 */ }
  const own = path.resolve(ownHome || '/');
  return [...homes].filter((home) => {
    const h = path.resolve(home);
    return h !== '/' && !within(own, h); // 自己的家、自己家的上级不算「别人的家」
  });
}

const SYSTEM_DIRS = ['/etc', '/private/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/boot',
  '/dev', '/proc', '/sys', '/run', '/var/lib', '/var/spool', '/var/log', '/var/cache', '/opt', '/snap', '/root',
  '/System', '/Library'];
const UNIT_EXT = /\.(?:service|timer|socket|mount|automount|path|target|slice|scope)$/i;
const DATA_EXT = /\.(?:db|sqlite|sqlite3|db-journal|db-wal|db-shm|jsonl)$|-(?:wal|shm)$/i;
const MEMORY_SEGMENTS = new Set(['memory-cards', 'semantic-memory', runtimeName('semanticMemoryDir').toLowerCase(), 'fold-logs', 'status-card']);
// 规则本身和引擎配置：改了等于他给自己改权限
const POLICY_FILE_NAMES = new Set(['safety.cjs', 'agent-tools.js', 'tool-policy.cjs', 'shell-policy.cjs', 'search-code-tool.cjs']);

const CONTROL_PLANE_FILES = new Set(['selection.json', 'stations.json', 'bot-limits.json']);
const CONTROL_PLANE_DIRS = new Set(['console', 'secrets', 'memory']);
const FORBIDDEN_WORKS_DIRS = new Set(['/', '/home', '/Users', '/srv', '/opt', '/var', '/tmp', '/private/tmp']);

function isDangerousWorksDir(candidate, { home, bridgeDir, codeDir }) {
  const abs = path.resolve(candidate);
  const r = real(abs);
  if (FORBIDDEN_WORKS_DIRS.has(abs) || FORBIDDEN_WORKS_DIRS.has(r) || r === real(os.tmpdir())) return true;
  // worksDir 绝不能是 home / bridgeDir / codeDir 本身或其上级祖先（否则放行整个系统或整套运行/代码目录）
  return within(real(home), r) || within(real(bridgeDir), r) || within(real(codeDir), r);
}

function createToolPolicy(options = {}) {
  const platform = options.platform || process.platform;
  const home = path.resolve(options.home || os.homedir() || '/');
  const bridgeDir = path.resolve(options.bridgeDir || deployRoot());
  const codeDir = path.resolve(options.codeDir || codeRoot());
  const rawWorksDir = path.resolve(options.worksDir || DEFAULTS.worksDir);
  const worksDir = isDangerousWorksDir(rawWorksDir, { home, bridgeDir, codeDir })
    ? path.join(bridgeDir, 'worksDir') : rawWorksDir;
  const trashDir = path.resolve(options.trashDir || DEFAULTS.trashDir);
  const backupDir = path.resolve(options.backupDir || DEFAULTS.backupDir);
  const denyLogFile = path.resolve(options.denyLogFile
    || path.join(options.usageLogFile ? path.dirname(options.usageLogFile) : bridgeDir, runtimeName('toolDenialsFile')));
  const createdLedgerFile = path.resolve(options.createdLedgerFile || path.join(path.dirname(denyLogFile), runtimeName('toolCreatedFile')));
  // 状态/记忆目录：不能是桥目录本身、它的上级、家目录或根（本机开发时历史文件就放在桥目录里，那种情况只靠点文件规则护着）
  // 重叠判断按真实路径比较，部署目录可能通过符号链接指向桥代码树。
  // 按显示路径比较会漏掉重叠，误把整棵桥目录当成应保护的状态目录。
  const realBridge = real(bridgeDir);
  const realHome = real(home);
  const realWorks = real(worksDir);
  const stateDirs = [...new Set((options.stateDirs || []).filter(Boolean).map((dir) => path.resolve(String(dir))))]
    .filter((dir) => {
      const r = real(dir);
      return r !== '/' && !within(realBridge, r) && !within(realHome, r)
        // 作品目录和状态目录重叠时（例如测试里日记目录就是作品目录）以作品目录为准
        && !within(realWorks, r) && !within(r, realWorks);
    });
  const extraProtected = [...new Set([
    requireDeploySection('paths').protectedServiceDir1, requireDeploySection('paths').protectedServiceDir2, requireDeploySection('paths').protectedServiceDir3,
    ...(Array.isArray(options.extraProtectedPaths) ? options.extraProtectedPaths : []),
  ].map((p) => path.resolve(String(p))))];
  const policy = {
    platform,
    home,
    bridgeDir,
    codeDir,
    worksDir,
    trashDir,
    backupDir,
    denyLogFile,
    createdLedgerFile,
    stateDirs,
    extraProtected,
    otherHomes: Array.isArray(options.otherHomes) ? options.otherHomes.map((h) => path.resolve(h)) : otherUserHomes(home, platform),
    secretReadGuard: options.secretReadGuard !== false,
    allowScriptsInWorks: options.allowScriptsInWorks === true,
    readAnywhere: options.readAnywhere !== false,
    trashAllowedRoots: [worksDir, ...(Array.isArray(options.tempDirs) ? options.tempDirs : [os.tmpdir(), '/tmp']),
      ...(Array.isArray(options.trashAllowedRoots) ? options.trashAllowedRoots : [])].map((p) => path.resolve(p)),
    backupMaxBytes: Number(options.backupMaxBytes) > 0 ? Number(options.backupMaxBytes) : DEFAULTS.backupMaxBytes,
    log: typeof options.log === 'function' ? options.log : () => {},
    now: typeof options.now === 'function' ? options.now : () => Date.now(),
  };
  return policy;
}

/** 写之前问：这个路径能不能写？返回 null 是能写，否则是一句他看得懂的原因。 */
function protectedWriteReason(target, policy) {
  const abs = path.resolve(String(target));
  // 真实路径排第一：同一个文件走链接还是走真实路径，先命中的是同一条规则、同一句原因
  const candidates = [...new Set([real(abs), abs])];
  for (const c of candidates) {
    if (isSecretPath(c)) return '这是密钥类文件，不写';
    if (c.split(path.sep).includes('.git')) return '这是 git 仓库内部文件（.git/），不写';
    for (const dir of [policy.trashDir, policy.backupDir]) {
      if (insideEither(c, dir)) return '这是回收目录或备份目录，里面的东西只能读，不能改';
    }
    if ([policy.denyLogFile, policy.createdLedgerFile].some((f) => c === f || c === real(f))) return '这是工具权限的日志，不写';
  }
  if (insideBoth(abs, policy.worksDir)) return null; // 作品目录里随便建随便改（改也会先备份）
  // 目标的「名字路径」和「真实路径」都拿来比，目录也取名字和真实两种：走符号链接还是走真实路径，判定一样
  const forms = (dir) => [...new Set([path.resolve(dir), real(dir)])];
  const relSegmentsUnder = (c, dir) => {
    for (const base of forms(dir)) {
      if (within(c, base) && c !== base) return path.relative(base, c).split(path.sep);
    }
    return null;
  };
  const firstSegmentUnder = (c, dir) => relSegmentsUnder(c, dir)?.[0] || null;
  for (const c of candidates) {
    for (const dir of SYSTEM_DIRS) if (within(c, dir)) return `这是系统目录（${dir}）里的东西，不写`;
    if (UNIT_EXT.test(c) || /\/systemd\//.test(c)) return '这是 systemd 服务单元文件，不写';
    for (const home of policy.otherHomes) if (forms(home).some((h) => within(c, h))) return '这是别的系统用户的家目录，不写';
    if (firstSegmentUnder(c, policy.home)?.startsWith('.')) {
      return '这是家目录里的点文件或配置目录（shell 启动脚本、git/curl 配置、人设都在这类地方），不写';
    }
    if (firstSegmentUnder(c, policy.bridgeDir)?.startsWith('.')) {
      return '这是桥的状态文件（对话历史、会话、锁、账本都是这类点文件），不写';
    }
    // 家里各座桥的历史、会话、锁、密钥、git 配置几乎都是点文件或点目录：作品目录外一律不写
    if (c.split(path.sep).some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..')) {
      return '这是点文件或点目录（各座桥的状态、会话、配置、凭据多半住在这类地方），不写';
    }
    for (const dir of [...policy.stateDirs, ...policy.extraProtected]) {
      if (forms(dir).some((d) => within(c, d))) return '这是对话历史、记忆卡或状态目录，不写';
    }
    if (new RegExp(String.raw`${RegExp.escape(runtimeName('conversationHistoryFile').replace(/\.json$/, ''))}|transcript[^/]*\.jsonl$`, 'i').test(c)) return '这是对话历史，不写';
    if (DATA_EXT.test(c)) return '这是数据库或账本类文件（.db/.sqlite/.jsonl），不写';
    if (c.split(path.sep).some((segment) => MEMORY_SEGMENTS.has(segment.toLowerCase()))) return '这是记忆数据目录，不写';
    const base = path.basename(c);
    const parentName = path.basename(path.dirname(c));
    for (const rootDir of [...new Set([policy.bridgeDir, policy.codeDir].filter(Boolean))]) {
      const bridgeRel = relSegmentsUnder(c, rootDir);
      if (!bridgeRel) continue;
      const lowerRel = bridgeRel.map((segment) => segment.toLowerCase());
      if (rootDir === policy.codeDir && real(policy.codeDir) !== real(policy.bridgeDir)) {
        return '这是程序代码目录里的源码与资源，不写';
      }
      if (lowerRel.length === 1 && (POLICY_FILE_NAMES.has(lowerRel[0]) || CONTROL_PLANE_FILES.has(lowerRel[0]) || /^config.*\.json$/i.test(lowerRel[0]))) {
        return '这是工具权限规则、部署控制面或引擎配置，改了等于给自己改权限，不写';
      }
      if (CONTROL_PLANE_DIRS.has(lowerRel[0])) {
        return '这是控制台、凭据或记忆运行目录，不写';
      }
      if (lowerRel[0] === 'tools' || lowerRel[0] === 'safety') {
        return '这是工具权限规则本身或安全护栏模块，改了等于给自己改权限，不写';
      }
      if (lowerRel[0] === 'core' && ['config', 'contracts', 'transport'].includes(lowerRel[1])) {
        return '这是安全护栏或部署核心模块，改了等于给自己改权限，不写';
      }
      if (lowerRel[0] === 'core' && lowerRel[1] === 'text' && lowerRel[2] === 'sensitive-text-redaction.js') {
        return '这是出站脱敏核心模块，改了等于给自己改权限，不写';
      }
      if (lowerRel[0] === 'apps' && lowerRel[1] === 'engine') {
        return '这是引擎核心入口或装配模块，不写';
      }
      if (lowerRel[0] === 'providers' && (
        (lowerRel[1] === 'agy' && lowerRel[2] === 'tools')
        || (lowerRel[1] === 'openai-compatible' && lowerRel[2] === 'openrouter-runtime-assembly.js')
      )) {
        return '这是工具通道或运行时装配核心模块，不写';
      }
      if (lowerRel[0] === 'deploy') {
        return '这是 agy 的工具闸或部署护栏配置，不写';
      }
    }
    if (parentName === 'deploy' && ['guard.py', 'hooks.json'].includes(base)) return '这是 agy 的工具闸配置，不写';
  }
  return null;
}

// ---------- 备份 ----------
function treeBytes(target, cap) {
  let total = 0;
  const visit = (p) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) { visit(path.join(p, name)); if (total > cap) return; }
    } else {
      total += st.size;
    }
  };
  visit(target);
  return total;
}

function stampFor(policy) {
  return new Date(policy.now()).toISOString().replace(/[:.]/g, '-');
}

/** 改已有文件/目录前完整复制一份。失败就抛错，调用方必须拒绝这次写入。 */
function backupExisting(target, policy) {
  const abs = path.resolve(String(target));
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw new Error('目标是符号链接，不改');
  const size = treeBytes(abs, policy.backupMaxBytes);
  if (size > policy.backupMaxBytes) {
    throw new Error(`原文件太大（超过 ${Math.round(policy.backupMaxBytes / 1024 / 1024)}MB），备份不了，所以不改`);
  }
  const bucket = path.join(policy.backupDir, `${stampFor(policy)}-${crypto.randomBytes(3).toString('hex')}`);
  const dest = path.join(bucket, abs.replace(/^[/\\]+/, ''));
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (st.isDirectory()) {
    fs.cpSync(abs, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
  } else if (st.isFile()) {
    fs.copyFileSync(abs, dest, fs.constants.COPYFILE_EXCL);
    if (fs.statSync(dest).size !== st.size) throw new Error('备份大小对不上');
  } else {
    throw new Error('只备份普通文件和目录');
  }
  return dest;
}

// ---------- 他新建过的文件（回收时用：他自己建的东西可以挪走） ----------
function recordCreated(policy, target, context = null) {
  try {
    fs.mkdirSync(path.dirname(policy.createdLedgerFile), { recursive: true, mode: 0o700 });
    fs.appendFileSync(policy.createdLedgerFile, `${JSON.stringify({
      at: new Date(policy.now()).toISOString(), path: path.resolve(target), turn: turnOf(context),
    })}\n`, { mode: 0o600 });
  } catch (error) {
    policy.log(`[tool-policy] 新建文件登记失败：${error.message}`);
  }
}
function createdByAgent(policy, target) {
  try {
    const st = fs.statSync(policy.createdLedgerFile);
    if (st.size > 8 * 1024 * 1024) return false;
    const mine = [...new Set([path.resolve(String(target)), real(target)])];
    return fs.readFileSync(policy.createdLedgerFile, 'utf8').split('\n').some((line) => {
      if (!line) return false;
      try {
        const p = JSON.parse(line).path;
        const recorded = [...new Set([p, real(p)])];
        return mine.some((m) => recorded.some((r) => within(m, r)));
      } catch (_) { return false; }
    });
  } catch (_) { return false; }
}

// ---------- 回收 ----------
function trashReason(target, policy) {
  const abs = path.resolve(String(target));
  if (!path.isAbsolute(String(target))) return '需要绝对路径';
  let st;
  try { st = fs.lstatSync(abs); } catch (_) { return '这个路径不存在'; }
  if (!st.isFile() && !st.isDirectory() && !st.isSymbolicLink()) return '只挪普通文件、目录或链接';
  for (const root of policy.trashAllowedRoots) if (real(abs) === real(root)) return '不能把整个作品目录或临时目录挪走';
  const protectedReason = protectedWriteReason(abs, policy);
  if (protectedReason) return protectedReason;
  const allowed = policy.trashAllowedRoots.some((root) => insideBoth(abs, root)) || createdByAgent(policy, abs);
  if (!allowed) {
    return '只能挪作品目录里的、/tmp 里的，或你自己用工具新建的东西；别的东西挪走会让它原来的地方消失（同步树里还会同步成删除）';
  }
  return null;
}

function moveToTrash(target, policy, context = null, note = '') {
  const abs = path.resolve(String(target));
  const bucket = path.join(policy.trashDir, `${stampFor(policy)}-${crypto.randomBytes(3).toString('hex')}`);
  const dest = path.join(bucket, abs.replace(/^[/\\]+/, ''));
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(bucket, '_trash-info.json'), `${JSON.stringify({
    from: abs, to: dest, at: new Date(policy.now()).toISOString(), note: String(note || '').slice(0, 500), turn: turnOf(context),
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(abs, dest);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // 跨盘：先完整复制、核对，再把原处移走。复制没成功原处一个字节都不动。
    fs.cpSync(abs, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    const srcBytes = treeBytes(abs, Number.MAX_SAFE_INTEGER);
    const destBytes = treeBytes(dest, Number.MAX_SAFE_INTEGER);
    if (srcBytes !== destBytes) throw new Error('跨盘复制后大小对不上，原处没动');
    fs.rmSync(abs, { recursive: true, force: false });
  }
  return dest;
}

// ---------- 拒绝日志 ----------
function turnOf(context) {
  if (!context || typeof context !== 'object') return null;
  return {
    trustZone: context.trustZone || null,
    source: context.source || null,
    chatId: context.chatId ?? null,
    sourceMessageId: context.sourceMessageId ?? null,
    causalIds: Array.isArray(context.causalIds) ? context.causalIds.slice(0, 10) : [],
  };
}

function recordDenial(policy, { tool, rule, reason, subject, context }) {
  const entry = {
    at: new Date(policy.now()).toISOString(),
    tool: String(tool || ''),
    rule: String(rule || ''),
    reason: String(reason || ''),
    subject: redactSensitiveText(String(subject ?? '')).slice(0, 4000),
    turn: turnOf(context),
  };
  policy.log(`[tool-deny] tool=${entry.tool} rule=${entry.rule} zone=${entry.turn?.trustZone || '-'} `
    + `causal=${(entry.turn?.causalIds || []).join(',') || '-'} subject=${JSON.stringify(entry.subject.slice(0, 300))} reason=${entry.reason}`);
  try {
    fs.mkdirSync(path.dirname(policy.denyLogFile), { recursive: true, mode: 0o700 });
    fs.appendFileSync(policy.denyLogFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    policy.log(`[tool-policy] 拒绝日志写入失败：${error.message}`);
  }
  return entry;
}

function denied(policy, { tool, rule, reason, hint = '', subject, context }) {
  recordDenial(policy, { tool, rule, reason, subject, context });
  return { error: `没执行：${reason}。${hint}`.trim(), blocked: true, rule };
}

/** config.json 里 toolPolicy 那一块（引擎不转传新键，这里自己读同一份配置） */
function readToolPolicyConfig(configPath = deployPath('config.json')) {
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return { toolPolicy: config.toolPolicy && typeof config.toolPolicy === 'object' ? config.toolPolicy : {}, searchCodeCwd: config.searchCodeCwd };
  } catch (_) {
    return { toolPolicy: {}, searchCodeCwd: undefined };
  }
}

module.exports = {
  DEFAULTS,
  NEW_FILE_MODE: 0o644, // write_file 新建文件的权限；覆盖时保留原权限

  SECRET_FILE_GLOBS,
  SECRET_DIR_GLOBS,
  createToolPolicy,
  readToolPolicyConfig,
  isSecretName,
  isSecretPath,
  isSecretShape: (p) => secretByShape(path.resolve(String(p || '/'))),
  protectedWriteReason,
  backupExisting,
  recordCreated,
  createdByAgent,
  trashReason,
  moveToTrash,
  recordDenial,
  denied,
  insideBoth,
  insideEither,
  within,
  real,
};
