// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');
const { SECRET_FILE_GLOBS, SECRET_DIR_GLOBS, isSecretName, isSecretShape, insideBoth } = require('./tool-policy.cjs');
const { isPublicAddress, isLocalHostname, bareHost } = require('../core/transport/public-address.js');
const { reject, HINT_TRASH, HINT_ASK_HUMAN, HINT_NO_WRAP, HINT_WRITE_FILE } = require('./shell-policy-diagnostics.cjs');
const { splitOptions, shortCluster } = require('./shell-policy-syntax.cjs');
const { readArgs } = require('./shell-policy-paths.cjs');
const { validateFileCommand, directoryContainsSecret, checkFileFlagValues } = require('./shell-policy-file-rules.cjs');

// ---------- 3. 逐段判定 ----------
const STD_BIN_DIRS = new Set(['/bin', '/usr/bin', '/usr/local/bin', '/sbin', '/usr/sbin']);

const DENY = new Map();
const denyAll = (names, rule, reason, hint) => { for (const name of names) DENY.set(name, { rule, reason, hint }); };
denyAll(['rm', 'rmdir', 'unlink', 'shred', 'truncate', 'dd', 'srm', 'wipe'], 'delete', '删除、清空类命令一律不执行', HINT_TRASH);
denyAll(['kill', 'pkill', 'killall', 'skill', 'xkill', 'service', 'reboot', 'shutdown', 'halt', 'poweroff', 'init',
  'telinit', 'at', 'atrm', 'batch', 'launchctl', 'systemd-run', 'loginctl'], 'process-system', '停/起服务、杀进程、关机、定时任务一律不由桥执行', HINT_ASK_HUMAN);
denyAll(['apt-get', 'aptitude', 'snap', 'gem', 'cargo', 'brew', 'make', 'cmake', 'yarn', 'pnpm', 'npx', 'pipx', 'conda', 'go'],
  'install', '安装、卸载、构建软件不由桥执行', HINT_ASK_HUMAN);
denyAll(['sudo', 'su', 'doas', 'pkexec', 'runuser', 'chroot', 'setpriv', 'capsh', 'nsenter', 'unshare', 'newgrp', 'sg'],
  'privilege', '提权、换用户的命令不执行', `引擎用户没有也不会给提权；需要 root 的事请找 ${runtimeName('ownerDisplay')}。`);
denyAll(['chown', 'chgrp', 'chattr', 'setfacl', 'umask'], 'permission', '改属主/属性的命令不执行', '只有作品目录里能用 chmod 改单个文件的权限。');
denyAll(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'busybox', 'env', 'xargs', 'eval', 'exec', 'source', '.',
  'command', 'builtin', 'nohup', 'nice', 'ionice', 'timeout', 'time', 'watch', 'script', 'stdbuf', 'setsid', 'flock',
  'parallel', 'strace', 'ltrace', 'gdb', 'chrt', 'taskset', 'expect', 'sshpass', 'su-exec', 'tmux', 'screen'],
'wrapper', '这是「替别的命令跑命令」的外壳（shell、xargs、env、eval…），里面的命令桥判不了', HINT_NO_WRAP);
denyAll(['cd', 'pushd', 'popd', 'export', 'set', 'unset', 'alias', 'unalias', 'shopt', 'declare', 'typeset', 'local',
  'read', 'ulimit', 'trap', 'hash', 'enable', 'history', 'fc', 'bind', 'complete', 'printenv'],
'shell-state', '改 shell 状态、设变量、切目录的命令不支持', '切目录请用 run_command 的 cwd 参数。');
denyAll(['wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'tftp', 'mail', 'sendmail',
  'mutt', 'aria2c', 'lftp', 'smbclient', 'openssl', 'gpg', 'ssh-keygen', 'ssh-add', 'ssh-agent'],
'network', '这个网络/加密工具可能往外传数据或碰密钥，不执行', '读网页用 web_fetch；要请求公开 API 用 curl 的 GET。');
denyAll(['perl', 'ruby', 'php', 'lua', 'Rscript', 'deno', 'bun', 'irb', 'tclsh', 'wish', 'osascript', 'pwsh'],
  'interpreter', '解释器能执行任意代码（包括删改文件），桥判不了它会做什么', `能用普通命令做的就用普通命令；写好的脚本交给 ${runtimeName('ownerDisplay')} 决定要不要跑。`);
denyAll(['ln', 'link'], 'link', '不建链接（符号链接会让「写到哪」判不准）', '直接复制文件（cp）。');
denyAll(['vi', 'vim', 'nvim', 'nano', 'emacs', 'ed', 'ex', 'pico', 'less', 'more', 'most', 'man'], 'interactive', '交互式程序在桥里跑不了', `看文件用 cat/head/tail/read_file；${HINT_WRITE_FILE}`);
denyAll(['install', 'patch', 'split', 'csplit', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zip', '7z', 'zstd',
  'mkfifo', 'mknod', 'mktemp', 'sync', 'fallocate', 'rename'], 'write-tool', '这个命令会就地改写或替换文件，桥没法先备份', HINT_WRITE_FILE);
denyAll(['mount', 'umount', 'swapon', 'swapoff', 'mkfs', 'fdisk', 'parted', 'sfdisk', 'losetup', 'cryptsetup', 'iptables',
  'nft', 'ufw', 'sysctl', 'modprobe', 'insmod', 'rmmod', 'useradd', 'userdel', 'usermod', 'groupadd', 'passwd', 'chpasswd',
  'visudo'], 'process-system', '改系统配置的命令不执行', HINT_ASK_HUMAN);

// 纯读：参数只当路径或文字看
const READ_SIMPLE = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df', 'free', 'uptime', 'uname',
  'whoami', 'id', 'groups', 'date', 'pwd', 'true', 'false', 'which', 'basename', 'dirname', 'realpath', 'readlink', 'cut',
  'tr', 'nl', 'column', 'diff', 'cmp', 'comm', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'b2sum', 'cksum', 'base64',
  'od', 'hexdump', 'strings', 'jq', 'ps', 'pgrep', 'w', 'who', 'last', 'lsblk', 'findmnt', 'ss', 'netstat', 'getent',
  'nproc', 'lscpu', 'vmstat', 'iostat', 'sleep', 'seq', 'rev', 'fold', 'fmt', 'expand', 'unexpand', 'paste', 'join', 'tac',
  'numfmt', 'tree', 'locale', 'dig', 'nslookup', 'host', 'lsof', 'pidof', 'zcat', 'bzcat', 'xzcat', 'zipinfo', 'echo',
  'printf', 'sort', 'uniq', 'xxd', 'dpkg-query', 'hostname', 'test', 'cal', 'nstat', 'ip', 'arch', 'tty', 'timedatectl', 'hostnamectl']);
const NO_SECRET_ARG_CHECK = new Set(['echo', 'printf', 'test', 'seq', 'sleep', 'date', 'cal']);

// 会打印文件内容的 git 子命令：路径没写出来（git show HEAD、git log -p、git grep）也可能把跟踪过的密钥文件带出来，
// 所以追加一组排除密钥文件和密钥目录的路径规格（路径规格以 :( 开头，git 不会把它当成提交号）；输出脱敏不是主防线。
// 目录部分对齐 tool-policy.cjs 的 secretByShape（SECRET_DIR_NAMES、.config/gcloud|gh|rclone、ssl/private）。
const GIT_DIFF_SUBS = new Set(['show', 'diff', 'diff-tree', 'diff-index', 'diff-files', 'grep']);
const GIT_PATCH_OPTION = /^(?:-p|-u|-\d+[pu]|-U\d*|--patch(?:-with-(?:stat|raw))?|--unified(?:=\d+)?|--word-diff(?:=.*)?|--word-diff-regex=.*|--color-words(?:=.*)?|--cc|-c|--binary|--full-diff)$/;
const GIT_SECRET_DIRS = [...new Set([...SECRET_DIR_GLOBS, 'creds', 'telegram desktop', '.config/gcloud', '.config/gh', '.config/rclone', 'ssl/private'])];
const GIT_SECRET_PATHSPECS = Object.freeze([
  ...SECRET_FILE_GLOBS.map((g) => `:(exclude,glob,icase)**/${g}`),
  ...GIT_SECRET_DIRS.map((d) => `:(exclude,glob,icase)**/${d}/**`),
]);
const secretPathArg = (arg) => {
  const rel = String(arg || '').replace(/^\/+|\/+$/g, '');
  return Boolean(rel) && (isSecretShape(`/${rel}`) || isSecretName(path.basename(rel)));
};
// 内容类子命令里，参数位置上的修订号：对象号只认提交（<号>^{commit}），子树、文件对象由 git 报错；
// 子树一旦能当根用，读出来的路径是相对子树的，按目录判、按排除规格挡都会失手。
// 后面单独跟一个值的选项（值不当修订号看）；grep 和其余子命令各一份，同一个字母意思不一样（grep -n 是显示行号）
const GIT_VALUE_OPTIONS = {
  grep: new Set(['-e', '-f', '-A', '-B', '-C', '-m', '--max-count', '--max-depth', '--threads', '--context', '--before-context',
    '--after-context', '--regexp', '--file']),
  other: new Set(['-n', '-S', '-G', '--max-count']),
};
function pinGitRevision(sub, arg) {
  return arg.split(/(\.\.\.?)/).map((part) => {
    if (!part || part === '..' || part === '...') return part;
    if (/\^\{(?!commit\}|\/)/.test(part)) reject('secret-read', `${part}：只按提交看（^{tree}、^{blob}、^{tag}、^{} 这类剥壳写法不支持）`, '看提交用 git show <提交号>。');
    if (part.includes(':')) {
      if (sub !== 'show') reject('secret-read', `git ${sub} 不接受「修订:路径」这种子树写法`, `按提交看并用 -- 限定路径，例如 git ${sub} … <提交> -- 路径。`);
      return part.replace(/^([0-9a-f]{4,64})(?=:)/i, '$1^{commit}');
    }
    return /^[0-9a-f]{4,64}$/i.test(part) ? `${part}^{commit}` : part;
  }).join('');
}

// git 的 rev:path 也算读文件
function gitRevPathCheck(ctx, args) {
  if (!ctx.policy.secretReadGuard) return;
  for (const arg of args) {
    const m = /^[^:\s-][^:\s]*:(.+)$/.exec(arg) || /^:(?:[0-3]:)?(.+)$/.exec(arg);
    if (m && secretPathArg(m[1])) reject('secret-read', `${arg} 指向密钥类文件或密钥目录`, '');
  }
}

function guardGitContent(ctx, words, subIndex, sub, rest) {
  if (!ctx.policy.secretReadGuard) return;
  if (sub === 'cat-file') {
    if (rest.length === 2 && ['-t', '-s', '-e'].includes(rest[0])) return;
    reject('secret-read', 'git cat-file 只能用 -t / -s / -e 看对象的类型、大小、在不在（按对象号取内容会绕过密钥文件检查）', '看提交用 git show <提交号>；看文件用 cat 或 read_file。');
  }
  const dashdash = rest.indexOf('--');
  const revs = dashdash < 0 ? rest : rest.slice(0, dashdash);
  const paths = dashdash < 0 ? [] : rest.slice(dashdash + 1);
  // -L 起止:文件 会把文件的那几行原样打出来；-- 后面、blame 的文件参数按名字判（文件可能只在历史里，工作区已经没有）
  for (let i = 0; i < revs.length; i += 1) {
    const value = revs[i] === '-L' ? revs[i + 1] : (revs[i].startsWith('-L') ? revs[i].slice(2) : null);
    if (value && secretPathArg(value.slice(value.lastIndexOf(':') + 1))) reject('secret-read', `git ${sub} -L 指向密钥类文件`, '');
  }
  const named = [...paths];
  if (sub === 'blame' || sub === 'annotate') named.push(...revs.filter((a) => !a.startsWith('-')).slice(-1));
  const hit = named.find(secretPathArg);
  if (hit) reject('secret-read', `git ${sub} 的 ${hit} 是密钥类文件，不读`, '');
  if (GIT_DIFF_SUBS.has(sub) && sub !== 'diff-files') {
    // 按对象号能直接取到文件内容（git show <对象号>、git grep 词 <对象号>）：位置上的修订号一律当提交解析
    // grep：搜索词用 -e／-f 给过（含 -eX、-ie 这类粘连写法）就没有位置上的搜索词，否则第一个位置参数是搜索词
    const patternGiven = revs.some((a) => /^--(?:regexp|file)(?:=|$)/.test(a) || /^-[A-Za-z0-9]*[ef]/.test(a));
    const valueOptions = GIT_VALUE_OPTIONS[sub === 'grep' ? 'grep' : 'other'];
    let patternSkipped = sub !== 'grep' || patternGiven;
    for (let i = 0; i < revs.length; i += 1) {
      const arg = revs[i];
      if (arg.startsWith('-')) { if (valueOptions.has(arg)) i += 1; continue; }
      if (!patternSkipped) { patternSkipped = true; continue; }
      const pinned = pinGitRevision(sub, arg);
      if (pinned !== arg) words[subIndex + 1 + i] = pinned;
    }
  }
  const patching = GIT_DIFF_SUBS.has(sub) ? !rest.includes('--no-index')
    : ['log', 'whatchanged', 'reflog'].includes(sub) && rest.some((a) => GIT_PATCH_OPTION.test(a));
  if (patching) words.push(...GIT_SECRET_PATHSPECS);
}

const GIT_READ_SUBS = new Set(['status', 'log', 'diff', 'show', 'blame', 'annotate', 'shortlog', 'describe', 'rev-parse',
  'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'grep', 'count-objects', 'whatchanged', 'show-ref', 'for-each-ref',
  'merge-base', 'name-rev', 'cherry', 'version', 'diff-tree', 'diff-index', 'diff-files', 'show-branch', 'var', 'check-ignore']);

function validateGit(ctx, words, args) {
  let k = 0;
  let gitCwd = ctx.cwd;
  while (k < args.length && args[k].startsWith('-')) {
    const a = args[k];
    if (a === '-C') {
      const target = path.resolve(gitCwd, args[k + 1] || '');
      ctx.readCheck(target);
      gitCwd = target;
      k += 2;
      continue;
    }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) {
      ctx.readCheck(path.resolve(gitCwd, a.slice(a.indexOf('=') + 1)));
      k += 1;
      continue;
    }
    if (a === '--no-pager' || a === '-P' || a === '--no-optional-locks' || a === '--literal-pathspecs') { k += 1; continue; }
    reject('git', `git 全局选项 ${a} 不支持（-c、--exec-path 这类能让 git 去执行别的程序）`, '只用 -C <目录>。');
  }
  const sub = args[k];
  const rest = args.slice(k + 1);
  if (!sub) return;
  const restStr = rest.join(' ');
  const has = (...names) => rest.some((a) => names.some((name) => a === name || a.startsWith(`${name}=`)));
  if (has('--output', '--ext-diff', '--open-files-in-pager', '--exec', '--upload-pack', '--receive-pack')) {
    reject('git', `git ${sub} 的这个选项会写文件或执行外部程序`, '');
  }
  if (sub === 'grep' && rest.some((a) => /^-O/.test(a))) reject('git', 'git grep -O 会启动外部程序', '');
  if (GIT_READ_SUBS.has(sub)) {
    if (sub === 'diff' && rest.includes('--no-index') && ctx.policy.secretReadGuard) {
      for (const arg of rest) {
        if (arg.startsWith('-')) continue;
        const resolved = path.resolve(gitCwd, arg);
        ctx.readCheck(resolved);
        try {
          if (fs.statSync(resolved).isDirectory()) {
            reject('secret-read', `git diff --no-index 作用于目录 ${arg} 会绕过密钥路径排除`, '只对单个普通文件做对比。');
          }
        } catch (error) { if (error?.name === 'Rejection' || error?.rule) throw error; }
      }
    }
    gitRevPathCheck(ctx, rest);
    readArgs(ctx, rest.filter((a) => !a.includes(':')).map((a) => (a.startsWith('-') ? a : path.resolve(gitCwd, a))));
    guardGitContent(ctx, words, k + 1, sub, rest);
    return;
  }
  const listOnly = (allowed) => rest.every((a) => allowed.includes(a) || /^--(?:contains|no-contains|merged|no-merged|sort|format|points-at)(?:=|$)/.test(a));
  if (sub === 'branch') {
    const listing = rest.includes('--list') || rest.includes('-l');
    const ok = rest.every((a) => ['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '-l', '--show-current', '--no-color', '--color'].includes(a)
      || /^--(?:contains|no-contains|merged|no-merged|sort|format|points-at)(?:=|$)/.test(a) || (listing && !a.startsWith('-')));
    if (ok) return;
    reject('git', 'git branch 只能列分支，不能建、删、改名', '');
  }
  if (sub === 'tag') { if (rest.length === 0 || rest.includes('-l') || rest.includes('--list')) { if (rest.every((a) => !/^-[adfsum]$|^--(?:delete|force|sign|annotate|message)/.test(a))) return; } reject('git', 'git tag 只能列标签', ''); }
  if (sub === 'remote') { if (rest.length === 0 || listOnly(['-v', '--verbose']) || ['show', 'get-url'].includes(rest[0])) return; reject('git', 'git remote 只能看，不能改', ''); }
  if (sub === 'config') {
    if (has('--blob')) reject('secret-read', 'git config --blob 会绕过密钥文件检查', '');
    checkFileFlagValues(ctx, rest);
    if (rest.some((a) => ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin', '--show-scope', '--name-only'].includes(a))
      && rest.every((a) => !['--add', '--unset', '--unset-all', '--replace-all', '--rename-section', '--remove-section', '--edit', '-e'].includes(a))) return;
    reject('git', 'git config 只能读（--get / --list）', '');
  }
  if (sub === 'stash') {
    if (!['list', 'show'].includes(rest[0])) reject('git', 'git stash 只能 list / show', '');
    // stash show 不收路径规格，带补丁的写法没法排除密钥文件：只看改了哪些文件
    if (ctx.policy.secretReadGuard && rest.slice(1).some((a) => GIT_PATCH_OPTION.test(a))) {
      reject('secret-read', `git stash ${rest[0]} 带补丁会把暂存里的密钥文件改动原样打出来`, '看改了哪些文件用 git stash show（不加 -p）；看内容用 git show stash@{0}（会排除密钥文件）。');
    }
    return;
  }
  if (sub === 'reflog') {
    if (rest.length === 0 || rest[0] === 'show' || rest[0].startsWith('-')) {
      if (!['expire', 'delete'].includes(rest[0])) { gitRevPathCheck(ctx, rest); guardGitContent(ctx, words, k + 1, sub, rest); return; }
    }
    reject('git', 'git reflog 只能看', '');
  }
  if (sub === 'worktree') { if (rest[0] === 'list') return; reject('git', 'git worktree 只能 list', ''); }
  const deleting = ['rm', 'clean', 'reset', 'checkout', 'restore', 'switch', 'stash', 'gc', 'prune', 'filter-branch', 'filter-repo', 'update-ref', 'branch'].includes(sub);
  reject(deleting ? 'delete' : 'git', `git ${sub}${restStr ? ' …' : ''} 会改动仓库或工作区，不执行`,
    deleting ? '这类命令会丢掉改动或删文件。' : `看仓库用 status / log / diff / show；提交、推送、拉取请找 ${runtimeName('ownerDisplay')} 或 ${runtimeName('peerBDisplay')}。`);
}

const SYSTEMCTL_READ = new Set(['status', 'show', 'cat', 'list-units', 'list-unit-files', 'list-timers', 'list-sockets',
  'list-dependencies', 'list-jobs', 'is-active', 'is-enabled', 'is-failed', 'is-system-running', 'get-default', 'help']);
function validateSystemctl(ctx, args) {
  const valueOpts = new Set(['-p', '--property', '-t', '--type', '-n', '--lines', '-o', '--output', '--state', '-H', '--host', '-M', '--machine']);
  let sub = null;
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (valueOpts.has(a)) { k += 1; continue; }
    if (a.startsWith('-')) continue;
    sub = a; break;
  }
  if (!sub || SYSTEMCTL_READ.has(sub)) return;
  reject('process-system', `systemctl ${sub} 会改服务状态，不由桥执行`, HINT_ASK_HUMAN);
}

function validateJournalctl(ctx, args) {
  const bad = args.find((a) => /^--(?:vacuum|rotate|flush|sync|relinquish-var|smart-relinquish-var|setup-keys|update-catalog)/.test(a));
  if (bad) reject('process-system', `journalctl ${bad} 会清理或改动系统日志`, '只读日志：journalctl -u 服务名 -n 200 --no-pager。');
}

function validateGrep(ctx, words, args) {
  if (args.some((a) => /^--(?:devices|directories)(?:=|$)|^-[dD]$/.test(a))) reject('not-allowed', 'grep 的 -d/-D 不支持', '递归用 -r。');
  const recursive = args.some((a) => a === '--recursive' || a === '--dereference-recursive' || shortCluster(a, 'r') || shortCluster(a, 'R'));
  const { options, positionals } = splitOptions(args);
  const patternGiven = options.some((a) => a === '-e' || a === '-f' || a.startsWith('--regexp') || a.startsWith('--file') || /^-[A-Za-z]*[ef]/.test(a) && !a.startsWith('--'));
  readArgs(ctx, patternGiven ? positionals : positionals.slice(1));
  checkFileFlagValues(ctx, args);
  if (recursive && ctx.policy.secretReadGuard) {
    words.splice(1, 0, ...SECRET_FILE_GLOBS.map((g) => `--exclude=${g}`), ...SECRET_DIR_GLOBS.map((g) => `--exclude-dir=${g}`));
  }
}

function validateFind(ctx, args) {
  const bad = args.find((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(a));
  if (bad === '-delete') reject('delete', 'find -delete 会删文件', HINT_TRASH);
  if (bad) reject('wrapper', `find ${bad} 会替你执行别的命令或写文件`, 'find 只用来列文件；拿到列表后再一条条处理。');
  if (args.some((a) => a === '-files0-from' || a.startsWith('-files0-from='))) {
    reject('secret-read', 'find -files0-from 会从外部文件读路径清单，绕过密钥路径检查', '');
  }
  const starts = [];
  let i = 0;
  // 跳过 POSIX 前置选项（-H/-L/-P/-O*/-D <arg>）与 --，再收集起始路径。
  while (i < args.length) {
    const a = args[i];
    if (a === '-H' || a === '-L' || a === '-P' || /^-O\d*$/.test(a)) { i += 1; continue; }
    if (a === '-D') { i += 2; continue; }
    if (a === '--') { i += 1; break; }
    break;
  }
  for (; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('-') || a === '!' || a === '(') break;
    starts.push(a);
  }
  readArgs(ctx, starts);
}

function validateSed(ctx, words, args) {
  if (args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(a) && !a.startsWith('--'))) {
    reject('write-tool', 'sed -i 会就地改文件，桥没法先备份', HINT_WRITE_FILE);
  }
  if (ctx.policy.platform !== 'linux') reject('not-allowed', '这台机器的 sed 没有沙盒模式，不执行', '读文件片段用 head/tail/grep。');
  const { options, positionals } = splitOptions(args);
  const scriptGiven = options.some((a) => a === '-e' || a === '-f' || /^--(?:expression|file)/.test(a) || (/^-[A-Za-z]*[ef]/.test(a) && !a.startsWith('--')));
  checkFileFlagValues(ctx, args);
  readArgs(ctx, scriptGiven ? positionals : positionals.slice(1));
  words.splice(1, 0, '--sandbox'); // GNU sed：禁掉 e / w / r 这几条能执行命令、写读文件的指令
}

function validateAwk(ctx, args) {
  let program = null;
  const files = [];
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    if (a === '-F' || a === '-v') { k += 1; continue; }
    if (/^-[Fv]./.test(a)) continue;
    if (a.startsWith('-')) reject('interpreter', `awk 的 ${a} 选项不支持（-f 读脚本文件、扩展加载都可能执行别的东西）`, '把程序直接写在单引号里。');
    if (program === null) program = a; else files.push(a);
  }
  if (program === null) reject('unparseable', 'awk 缺程序', '');
  const stripped = program.replace(/>=/g, '').replace(/\|\|/g, '');
  if (/[>|@]/.test(stripped) || /\b(?:system|getline|close|fflush)\b/.test(program)) {
    reject('interpreter', 'awk 程序里有 > 输出到文件、| 管道、system() 或 getline，这些能写文件或跑命令',
      '只用 awk 做打印和计算；比较大小请写成 < （例如 5 < $3）。');
  }
  readArgs(ctx, files);
}

// curl 的网址按 WHATWG 解析一次，交给 curl 的就是这份规范化后的网址，免得两套解析器对「连哪台机器」理解不一致。
function curlTarget(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { reject('network', `curl 的网址解析不了：${raw}`, '把网址写完整，例如 https://example.com/path。'); }
  if (!['http:', 'https:'].includes(url.protocol)) reject('network', `curl 只能访问 http/https 网址，不能用 ${url.protocol}`, '读本机文件用 read_file 或 cat。');
  if (url.username || url.password) reject('network', 'curl 的网址里不能带用户名或密码', '');
  const host = bareHost(url.hostname);
  if (!isIP(host) && !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/.test(host)) {
    reject('network', `curl 的网址主机名不合法：${host}`, '把网址写完整，例如 https://example.com/path。');
  }
  if (isLocalHostname(host) || (isIP(host) && !isPublicAddress(host))) {
    reject('network', `curl 不访问本机或内网地址（${host}）`, '只请求公网上的公开网页或 API；本机服务的状态用 systemctl status、journalctl 看。');
  }
  return { href: url.href, host, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80), literal: isIP(host) !== 0 };
}

const HINT_CURL_REDIRECT = '要跟着跳转打开网页请用 web_fetch（每一跳都核对是不是公网）；或者直接请求跳转后的网址。';

function validateCurl(ctx, words, args) {
  const noArg = new Set(['-s', '--silent', '-S', '--show-error', '-i', '--include', '-I', '--head', '-f',
    '--fail', '--fail-with-body', '-v', '--verbose', '-k', '--insecure', '--compressed', '-g', '--globoff', '-4', '-6',
    '--http1.1', '--http2', '-N', '--no-buffer', '-#', '--progress-bar', '--ipv4', '--ipv6']);
  const withArg = new Set(['-H', '--header', '-A', '--user-agent', '-m', '--max-time', '--connect-timeout', '--max-redirs',
    '--retry', '--retry-delay', '--retry-max-time', '-X', '--request', '-o', '--output', '-w', '--write-out', '-e', '--referer',
    '--url', '-r', '--range']);
  const shortNoArg = new Set('sSifvkgN46#'.split(''));
  const urls = [];
  const take = (name, value, index, prefix = '') => {
    if (value === undefined) reject('unparseable', `curl ${name} 缺参数`, '');
    if ((name === '-X' || name === '--request') && !/^(?:GET|HEAD)$/i.test(value)) {
      reject('network', `curl ${name} ${value}：只允许 GET / HEAD`, '发数据、上传都不由桥做；读公开 API 用 GET。');
    }
    if ((name === '-w' || name === '--write-out') && value.startsWith('@')) reject('secret-read', 'curl -w @文件 会读文件', '');
    if ((name === '-w' || name === '--write-out') && /%output\{/i.test(value)) reject('write-tool', 'curl -w 里的 %output{…} 会把输出写进文件', '要存文件用 -o 写到作品目录。');
    if ((name === '-H' || name === '--header') && value.startsWith('@')) {
      reject('secret-read', 'curl -H @文件 会把文件内容当请求头发出去', '请求头直接写在 -H 后面，例如 -H "Accept: application/json"。');
    }
    if (name === '-o' || name === '--output') { if (value !== '-') ctx.writeCheck(value); }
    if (name === '--url') urls.push({ index, prefix, value });
  };
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k];
    const cluster = /^-[A-Za-z0-9#]{2,}$/.test(a) && [...a.slice(1)].every((c) => shortNoArg.has(c) || c === 'L');
    if (a === '-L' || a === '--location' || (cluster && a.includes('L'))) {
      reject('network', 'curl 不跟跳转（-L）：跳转可能把请求带到本机或内网地址', HINT_CURL_REDIRECT);
    }
    if (noArg.has(a)) continue;
    if (withArg.has(a)) { take(a, args[k + 1], k + 2); k += 1; continue; }
    const long = /^(--[a-z0-9-]+)=(.*)$/s.exec(a);
    if (long && withArg.has(long[1])) { take(long[1], long[2], k + 1, `${long[1]}=`); continue; }
    if (cluster) continue;
    if (/^-[HAmXoewr]./.test(a)) { take(a.slice(0, 2), a.slice(2), k + 1); continue; }
    if (a.startsWith('-')) {
      reject('network', `curl 的 ${a} 选项不允许（发数据、上传、读本地文件、cookie、代理、套接字、跟跳转这些都不开）`, '只用 GET：curl -sS <网址>，需要的话加 -H 请求头、-o 存到作品目录。');
    }
    urls.push({ index: k + 1, prefix: '', value: a });
  }
  if (!urls.length) reject('unparseable', 'curl 缺网址', '');
  if (!Array.isArray(ctx.unresolvedHosts)) reject('network', 'curl 判定缺少域名核对这一步', '');
  const pins = [];
  for (const { index, prefix, value } of urls) {
    const target = curlTarget(value);
    words[index] = prefix + target.href;
    if (target.literal) continue;
    const key = `${target.host}:${target.port}`;
    const addresses = ctx.curlPins?.[key];
    if (!addresses?.length) {
      if (!ctx.unresolvedHosts.some((h) => `${h.host}:${h.port}` === key)) ctx.unresolvedHosts.push({ host: target.host, port: target.port });
      continue;
    }
    pins.push('--resolve', `${key}:${addresses.map((ip) => (isIP(ip) === 6 ? `[${ip}]` : ip)).join(',')}`);
  }
  // 不读 ~/.curlrc；关掉网址里的 {…}/[…] 展开（不然一个网址能展开成好几台机器）；只走 http/https；连判过的那组地址
  words.splice(1, 0, '--disable', '--globoff', '--proto', '=http,https', ...pins);
}

function validateInterpreter(ctx, name, args) {
  if (args.length === 1 && ['--version', '-V', '-v', 'version'].includes(args[0])) return;
  if (name === 'node' && args.length === 2 && ['--check', '-c'].includes(args[0])) { ctx.readCheck(args[1]); return; }
  if (ctx.policy.allowScriptsInWorks && args.length >= 1 && !args[0].startsWith('-')) {
    const script = ctx.resolve(args[0]);
    let isFile = false;
    try { isFile = fs.statSync(script).isFile(); } catch (_) { isFile = false; }
    if (isFile && insideBoth(script, ctx.policy.worksDir)) { readArgs(ctx, args); return; }
  }
  reject('interpreter', `${name} ${args.slice(0, 2).join(' ')} 会执行任意代码（包括删改文件），桥判不了它会做什么`,
    ctx.policy.allowScriptsInWorks
      ? `只能跑作品目录（${ctx.policy.worksDir}）里的脚本文件，不能用 -c / -e。`
      : `可以用 node --check 检查语法；脚本写好放在作品目录里，要不要跑由 ${runtimeName('ownerDisplay')} 决定。`);
}

function validateSegment(ctx, words) {
  const raw = words[0];
  let name = raw;
  if (raw.includes('/')) {
    if (!path.isAbsolute(raw) || !STD_BIN_DIRS.has(path.dirname(raw))) {
      reject('not-allowed', `${raw}：只能运行系统自带的命令，不能直接运行某个路径上的程序或脚本`, '用命令名本身（例如 ls、git）。');
    }
    name = path.basename(raw);
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) reject('expansion', '命令前面带了变量赋值（例如 FOO=1 命令）', '不支持改环境变量，直接写命令。');
  const args = words.slice(1);
  const deny = DENY.get(name);
  if (deny) reject(deny.rule, `${name}：${deny.reason}`, deny.hint);
  switch (name) {
    case 'git': return validateGit(ctx, words, args);
    case 'systemctl': return validateSystemctl(ctx, args);
    case 'journalctl': return validateJournalctl(ctx, args);
    case 'grep': case 'egrep': case 'fgrep': return validateGrep(ctx, words, args);
    case 'find': return validateFind(ctx, args);
    case 'sed': return validateSed(ctx, words, args);
    case 'awk': case 'gawk': case 'mawk': case 'nawk': return validateAwk(ctx, args);
    case 'curl': return validateCurl(ctx, words, args);
    case 'node': case 'nodejs': case 'python': case 'python3': return validateInterpreter(ctx, name, args);
    case 'unzip': case 'tar': case 'cp': case 'mv': case 'chmod':
    case 'mkdir': case 'touch': case 'tee': return validateFileCommand(ctx, name, words, args);
    case 'crontab':
      if (args.length === 1 && args[0] === '-l') return undefined;
      return reject('process-system', 'crontab 只能 -l 看', HINT_ASK_HUMAN);
    case 'top':
      if (args.includes('-b') && args.some((a) => a === '-n' || /^-n\d+$/.test(a) || /^-[a-z]*b[a-z]*n/.test(a))) return undefined;
      return reject('interactive', 'top 要加 -b -n 1（批处理一次）', '例如 top -b -n 1 | head -40');
    case 'ping':
      if (args.some((a) => a === '-c' || /^-c\d+$/.test(a))) return undefined;
      return reject('unparseable', 'ping 要加 -c 次数', '例如 ping -c 3 example.com');
    case 'npm':
      if (['ls', 'list', 'view', 'info', 'outdated', '--version', '-v', 'root', 'prefix'].includes(args[0])) return readArgs(ctx, args.slice(1));
      return reject('install', `npm ${args[0] || ''} 会装/改软件包，不由桥执行`, HINT_ASK_HUMAN);
    case 'pip': case 'pip3':
      if (['list', 'show', 'freeze', '--version', '-V'].includes(args[0])) return undefined;
      return reject('install', `${name} ${args[0] || ''} 会装/改软件包，不由桥执行`, HINT_ASK_HUMAN);
    case 'dpkg':
      if (['-l', '-L', '-s', '-S', '--list', '--listfiles', '--status', '--search', '--version', '--print-architecture'].includes(args[0])) return undefined;
      return reject('install', `dpkg ${args[0] || ''} 会装/卸软件包`, HINT_ASK_HUMAN);
    case 'apt':
      if (['list', 'show', 'policy', 'search', '--version'].includes(args[0])) return undefined;
      return reject('install', `apt ${args[0] || ''} 会装/卸软件包`, HINT_ASK_HUMAN);
    case 'apt-cache':
      if (['policy', 'show', 'search', 'depends', 'rdepends', 'madison', 'showpkg'].includes(args[0])) return undefined;
      return reject('install', `apt-cache ${args[0] || ''} 不支持`, '');
    default: break;
  }
  if (!READ_SIMPLE.has(name)) {
    return reject('not-allowed', `${name}：不在桥认识的命令清单里`, '能用的主要是查看类命令（ls、cat、grep、find、git status/log/diff、journalctl、systemctl status、ps、df、curl GET 等）和作品目录里的 mkdir/cp/mv/tee/chmod；写文件用 write_file，清理用 move_to_trash。');
  }
  if (name === 'sort' && args.some((a) => a === '-o' || a.startsWith('--output') || /^-[a-zA-Z]*o/.test(a) && !a.startsWith('--'))) reject('write-tool', 'sort -o 会写文件', '用 > 重定向到作品目录里的文件。');
  if (name === 'sort' && args.some((a) => a.startsWith('--compress-program'))) reject('wrapper', 'sort --compress-program 会启动别的程序', '');
  if ((name === 'uniq' || name === 'xxd') && splitOptions(args).positionals.length > 1) reject('write-tool', `${name} 的第二个文件名是输出文件`, '用 > 重定向。');
  if (name === 'tree' && args.some((a) => a === '-o' || /^-[a-zA-Z]*o$/.test(a))) reject('write-tool', 'tree -o 会写文件', '');
  if (name === 'file' && args.some((a) => a === '-C' || a === '--compile')) reject('write-tool', 'file -C 会写文件', '');
  if (name === 'base64' && args.some((a) => a === '-o' || a.startsWith('--output'))) reject('write-tool', 'base64 -o 会写文件', '');
  if (name === 'ip' && !['a', 'addr', 'address', 'r', 'route', 'l', 'link', '-br', '-s', '-4', '-6', 'neigh', 'n'].includes(args[0]) && args.length) reject('process-system', 'ip 只能看（ip addr / ip route / ip link）', '');
  if (name === 'ip' && args.some((a) => ['add', 'del', 'delete', 'set', 'change', 'replace', 'flush'].includes(a))) reject('process-system', 'ip 只能看，不能改', '');
  if ((name === 'timedatectl' || name === 'hostnamectl') && args.length && !['status', 'show'].includes(args[0])) reject('process-system', `${name} 只能看`, '');
  if (!NO_SECRET_ARG_CHECK.has(name)) {
    const { positionals, options } = splitOptions(args);
    if (name === 'jq') {
      checkFileFlagValues(ctx, args, ['--from-file', '--rawfile', '--slurpfile', '--argfile']);
      const fromFile = options.some((o) => o === '-f' || o === '--from-file' || o.startsWith('--from-file=') || (/^-[A-Za-z]*f/.test(o) && !o.startsWith('--')));
      readArgs(ctx, fromFile ? positionals : positionals.slice(1));
    } else if (name === 'file') {
      checkFileFlagValues(ctx, args, ['--files-from', '-m', '--magic-file']);
      readArgs(ctx, positionals);
    } else {
      readArgs(ctx, positionals);
    }
    if (name === 'diff' && ctx.policy.secretReadGuard && options.some((o) => o === '--recursive' || shortCluster(o, 'r'))) {
      for (const p of positionals) {
        const abs = ctx.resolve(p);
        try { if (fs.statSync(abs).isDirectory() && directoryContainsSecret(abs)) reject('secret-read', `diff -r 作用于含密钥文件的目录 ${p}`, ''); }
        catch (err) { if (err?.rule) throw err; }
      }
    }
    readArgs(ctx, options.filter((o) => o.includes('=')));
  }
  return undefined;
}

module.exports = { validateSegment };
