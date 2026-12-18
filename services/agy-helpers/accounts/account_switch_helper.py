#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# CLI 登录凭据切换与额度读取服务。
#
# 只做三件事：告诉引擎「现在现役的是哪个号」、把现役的两个登录凭据文件换成另一个号的、
# 也可按需查一次当前账号的额度。
# 两个 CLI 登录凭据文件按各自相对路径存进每个账号的私有目录，由隔离服务账号持有，权限为 0600。ACTIVE 记当前账号。
# 会话（对话）文件不跟着号走，换了凭据之后同一个会话 ID 照样能接着用。
#
# systemd 的 socket 单元按连接拉起进程（Accept=yes），以隔离服务账号运行。标准输入和输出对应该连接。
# 进来一行 JSON：{"v":1,"op":"switch","to":"acct2"} 或 {"v":1,"op":"status"} 或 {"v":1,"op":"usage"}
# 回去一行 JSON：
#   {"ok":true,"active":"acct2","previous":"acct1","ms":...}   （switch 成功；目标就是现役时多一个 "unchanged":true）
#   {"ok":true,"active":"acct1","ms":...}                      （status）
#   {"ok":true,"account":"acct1","groups":[...],"ms":...}      （usage：groups 是 agy 报告里 command.data.groups 原样）
#   {"ok":false,"reason":"...","ms":...}
#   reason：bad-request / bad-account-id / no-such-account / account-incomplete / no-active-marker / acp-busy / busy / install-failed / internal
#           usage 另有：main-account / no-credentials / timeout / exit:<码> / not-json / not-usage / spawn-failed
#
# 额度读数协议（usage）：
#   · 命令和参数写死（USAGE_ARGV）：agy -p /usage --output-format json --print-timeout 20s。这条斜杠命令不走模型（num_turns 为 0）。
#     请求里除了 op 什么都不认，不能影响命令。
#   · 在隔离目录（USAGE_HOME，号仓库旁边的 usage-home，0700，没有就建）里跑，绝不在 agy 正在用的登录目录里跑：
#     每次把现役号的两个凭据从登录目录拷进去，跑完在 finally 里删掉这两个拷贝（只删这两个文件）。
#   · 干净的环境：只有 HOME=<隔离目录>、TERM=dumb、PATH=<临时目录>/bin:/usr/bin:/bin；临时 bin 里放两个立即失败的假 open、xdg-open
#     （防止它想拉起浏览器登录）；工作目录是一个空的临时目录。总超时 USAGE_TIMEOUT 秒，超时杀整个进程组。
#   · 和换号共用一把锁（accounts/.lock）：换号进行中不查（回 busy），查的时候不换号。
#   · 输出必须是 JSON、status 为 SUCCESS、command.name 为 usage、num_turns 为 0，否则失败，不重试。
#     成功只回 account、groups、ms。stderr 和输出里可能出现的邮箱打码后才进日志。
#   · 现役是 _main（大号）时不查（main-account）：额度读数只用在小号上。
#   · 关掉：引擎配置 agyMain.accounts.usage.enabled 设成 false（缺省就是关的），引擎就不会发 usage。
#
# 安全边界：
#   · 账号 id 只认 ^[a-z0-9_-]{1,32}$，目录必须存在、两个凭据文件都在（普通文件，不是符号链接），否则拒绝。
# 切换前确认隔离账号没有仍运行的 CLI 进程，包括撤回工具拉起的界面。旧进程可能刷新旧账号的令牌，
#     把旧号的令牌写回现役位置。最多等 WAIT 秒，等不到就返回 acp-busy，什么都不动。
#   · 换之前先把现役的两个文件拷回当前号自己的目录（保住 agy 刷新过的令牌），再把目标号的两个文件原子替换进现役位置
#     （同目录临时文件 + rename，0600），最后更新 ACTIVE。ACTIVE 不存在就拒绝（不知道现役的是谁，直接覆盖会丢掉没存过的号）。
#   · 不打印、不回传任何令牌内容；日志只写号的 id。
#   · _main（大号）不在引擎的池里，引擎永远不会自动选它；这里不拒绝切到它（留给人工）。
#
# 可用环境变量覆盖路径（本地自测用，生产不设）：
# AGY_ACCOUNT_HOME 和 AGY_ACCOUNT_PROC 分别覆盖账号主目录和进程视图。
#   AGY_ACCOUNT_UID（默认本进程的 uid：只数这个用户的 agy 进程）、AGY_ACCOUNT_WAIT_SECONDS（默认 15）、
# AGY_ACCOUNT_AGY_BIN 覆盖 CLI 可执行文件。AGY_ACCOUNT_USAGE_TIMEOUT 默认三十秒，以留出服务单元的四十秒总预算。
import fcntl
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# 该入口也以独立制品安装，启动时读取同目录的纯赋值档。
def _load_deployment():
    try:
        lines = Path(__file__).with_name('deploy-profile.sh').read_text(encoding='utf-8').splitlines()
        return dict(line.replace("'", "").split('=', 1) for line in lines if line.startswith('AGY_PROFILE_'))
    except (OSError, ValueError):
        raise RuntimeError('AGY 入口缺少同目录的 deploy-profile.sh，请选择档案后运行 deploy/install-profile 并一并安装伴随文件') from None


_DEPLOYMENT = _load_deployment()

ID_RE = re.compile(r'^[a-z0-9_-]{1,32}$')
CRED_FILES = (
    '.gemini/antigravity-cli/antigravity-oauth-token',
    '.config/antigravity/credential-user-scope',
)
T0 = time.time()
AGY_BIN_DEFAULT = _DEPLOYMENT['AGY_PROFILE_BIN']
USAGE_ARGS = ('-p', '/usage', '--output-format', 'json', '--print-timeout', '20s')
EMAIL_RE = re.compile(r'([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})')


def mask_emails(text):
    return EMAIL_RE.sub(r'\1***@\2', str(text))


def log(msg):
    sys.stderr.write(f'[account] {mask_emails(msg)}\n')
    sys.stderr.flush()


def reply(obj):
    obj.setdefault('ms', int((time.time() - T0) * 1000))
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def load_config():
    home = os.environ.get('AGY_ACCOUNT_HOME', _DEPLOYMENT['AGY_PROFILE_HOME'])
    uid = os.environ.get('AGY_ACCOUNT_UID')
    return {
        'home': home,
        'accounts': os.path.join(home, 'accounts'),
        'proc': os.environ.get('AGY_ACCOUNT_PROC', '/proc'),
        'uid': int(uid) if uid else os.getuid(),
        'wait': float(os.environ.get('AGY_ACCOUNT_WAIT_SECONDS', '15')),
        # 额度读数的隔离目录：号仓库旁边，agy 正在用的登录目录（home 本身）之外
        'usage_home': os.path.join(home, 'usage-home'),
        'agy_bin': os.environ.get('AGY_ACCOUNT_AGY_BIN', AGY_BIN_DEFAULT),
        'usage_timeout': float(os.environ.get('AGY_ACCOUNT_USAGE_TIMEOUT', '30')),
    }


def active_path(cfg, rel):
    return os.path.join(cfg['home'], rel)


def account_path(cfg, account_id, rel=''):
    return os.path.join(cfg['accounts'], account_id, rel) if rel else os.path.join(cfg['accounts'], account_id)


def read_active(cfg):
    try:
        with open(os.path.join(cfg['accounts'], 'ACTIVE'), 'r', encoding='utf8') as f:
            value = f.read(100).strip()
    except OSError:
        return None
    return value if ID_RE.match(value) else None


def is_regular(path):
    return os.path.isfile(path) and not os.path.islink(path)


def check_account(cfg, account_id):
    """None = 可以用；否则返回拒绝原因。"""
    if not isinstance(account_id, str) or not ID_RE.match(account_id):
        return 'bad-account-id'
    folder = account_path(cfg, account_id)
    if not os.path.isdir(folder) or os.path.islink(folder):
        return 'no-such-account'
    if not all(is_regular(account_path(cfg, account_id, rel)) for rel in CRED_FILES):
        return 'account-incomplete'
    return None


def agy_pids(cfg):
    """查找隔离服务账号名下仍在运行的 agy 进程。"""
    found = []
    try:
        names = os.listdir(cfg['proc'])
    except OSError:
        return found
    me = os.getpid()
    for name in names:
        if not name.isdigit() or int(name) == me:
            continue
        base = os.path.join(cfg['proc'], name)
        try:
            if os.stat(base).st_uid != cfg['uid']:
                continue
            with open(os.path.join(base, 'cmdline'), 'rb') as f:
                argv0 = f.read(4096).split(b'\0', 1)[0].decode('utf8', 'replace')
        except OSError:
            continue  # 进程在读的时候走了，或者读不了：不算
        if os.path.basename(argv0) == 'agy' or argv0.startswith(_DEPLOYMENT['AGY_PROFILE_PROCESS_PREFIX']):
            found.append(int(name))
    return found


def wait_no_agy(cfg):
    end = time.time() + cfg['wait']
    while True:
        pids = agy_pids(cfg)
        if not pids:
            return []
        if time.time() >= end:
            return pids
        time.sleep(0.25)


def atomic_install(src, dst):
    """把 src 的内容原子地放到 dst：同目录临时文件（0600）、写完 fsync、rename。令牌内容只在这里流过，不进日志。"""
    folder = os.path.dirname(dst)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix='.acct-')
    try:
        os.fchmod(fd, 0o600)
        with open(src, 'rb') as s, os.fdopen(fd, 'wb') as d:
            while True:
                chunk = s.read(65536)
                if not chunk:
                    break
                d.write(chunk)
            d.flush()
            os.fsync(d.fileno())
        os.replace(tmp, dst)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_active_marker(cfg, account_id):
    path = os.path.join(cfg['accounts'], 'ACTIVE')
    fd, tmp = tempfile.mkstemp(dir=cfg['accounts'], prefix='.active-')
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf8') as f:
            f.write(account_id + '\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def op_status(cfg):
    current = read_active(cfg)
    if current is None:
        return {'ok': False, 'reason': 'no-active-marker'}
    return {'ok': True, 'active': current}


def op_switch(cfg, target):
    refusal = check_account(cfg, target)
    if refusal:
        return {'ok': False, 'reason': refusal}
    current = read_active(cfg)
    if current is None:
        return {'ok': False, 'reason': 'no-active-marker'}
    if current == target:
        return {'ok': True, 'active': target, 'previous': current, 'unchanged': True}
    pids = wait_no_agy(cfg)
    if pids:
        log(f'还有 {len(pids)} 个 agy 进程活着，不换（{current} → {target}）')
        return {'ok': False, 'reason': 'acp-busy'}
    # 1. 现役的两个文件拷回当前号自己的目录（保住 agy 刷新过的令牌）
    saved = []
    for rel in CRED_FILES:
        live = active_path(cfg, rel)
        if is_regular(live):
            atomic_install(live, account_path(cfg, current, rel))
            saved.append(rel)
        else:
            log(f'现役位置没有 {os.path.basename(rel)}（号 {current}），没得拷回')
    # 2. 目标号的两个文件原子替换进现役位置；中途出错就把当前号的放回去
    try:
        for rel in CRED_FILES:
            atomic_install(account_path(cfg, target, rel), active_path(cfg, rel))
        write_active_marker(cfg, target)
    except Exception as error:  # noqa: BLE001
        log(f'装入 {target} 出错（{type(error).__name__}），放回 {current}')
        try:
            for rel in saved:
                atomic_install(account_path(cfg, current, rel), active_path(cfg, rel))
        except Exception as again:  # noqa: BLE001
            log(f'放回 {current} 也出错（{type(again).__name__}），现役位置可能是半个号，需要人工看')
        return {'ok': False, 'reason': 'install-failed'}
    log(f'已换号 {current} → {target}')
    return {'ok': True, 'active': target, 'previous': current}


def ensure_private_dir(path):
    """建目录（0700）；已经有了也把权限收回 0700。"""
    os.makedirs(path, mode=0o700, exist_ok=True)
    os.chmod(path, 0o700)


def make_fake_openers(tmp):
    """临时 bin 里放两个立即失败的 open、xdg-open：agy 想拉起浏览器登录时直接失败。"""
    bindir = os.path.join(tmp, 'bin')
    os.makedirs(bindir, mode=0o700)
    for name in ('open', 'xdg-open'):
        path = os.path.join(bindir, name)
        with open(path, 'w', encoding='utf8') as f:
            f.write('#!/bin/sh\nexit 1\n')
        os.chmod(path, 0o700)
    return bindir


def run_usage_command(cfg, home, tmp):
    """在隔离目录里跑写死的 agy /usage。返回 (退出码或 None=超时, stdout, stderr)。超时杀整个进程组。"""
    bindir = make_fake_openers(tmp)
    workdir = os.path.join(tmp, 'work')
    os.makedirs(workdir, mode=0o700)
    env = {'HOME': home, 'TERM': 'dumb', 'PATH': f'{bindir}:/usr/bin:/bin'}
    proc = subprocess.Popen([cfg['agy_bin'], *USAGE_ARGS], cwd=workdir, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        out, err = proc.communicate(timeout=cfg['usage_timeout'])
        return proc.returncode, out, err
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        out, err = proc.communicate()
        return None, out, err


def parse_usage_output(stdout):
    """(groups, None) 或 (None, 失败原因)。必须是 JSON、SUCCESS、command.name 为 usage、num_turns 为 0。"""
    try:
        data = json.loads(stdout.decode('utf8', 'replace'))
    except ValueError:
        return None, 'not-json'
    if not isinstance(data, dict):
        return None, 'not-json'
    command = data.get('command')
    if (data.get('status') != 'SUCCESS' or not isinstance(command, dict) or command.get('name') != 'usage'
            or data.get('num_turns') != 0):
        return None, 'not-usage'
    groups = command.get('data', {}).get('groups') if isinstance(command.get('data'), dict) else None
    if not isinstance(groups, list):
        return None, 'not-usage'
    return groups, None


def op_usage(cfg):
    """查一次现役号的额度（调用方已拿着锁）。"""
    started = time.time()
    current = read_active(cfg)
    if current is None:
        return {'ok': False, 'reason': 'no-active-marker'}
    if current == '_main':
        return {'ok': False, 'reason': 'main-account'}
    if not all(is_regular(active_path(cfg, rel)) for rel in CRED_FILES):
        return {'ok': False, 'reason': 'no-credentials'}
    home = cfg['usage_home']
    ensure_private_dir(home)
    copies = [os.path.join(home, rel) for rel in CRED_FILES]
    tmp = tempfile.mkdtemp(prefix='agy-usage-')
    try:
        for rel, dst in zip(CRED_FILES, copies):
            atomic_install(active_path(cfg, rel), dst)
        try:
            code, out, _ = run_usage_command(cfg, home, tmp)
        except OSError as error:
            log(f'起 agy /usage 失败（{type(error).__name__}）')
            return {'ok': False, 'reason': 'spawn-failed'}
        if code is None:
            log(f'agy /usage 超时（号 {current}）')
            return {'ok': False, 'reason': 'timeout'}
        if code != 0:
            log(f'agy /usage 退出码 {code}（号 {current}）')
            return {'ok': False, 'reason': f'exit:{code}'}
        groups, why = parse_usage_output(out)
        if why:
            log(f'agy /usage 的输出不对（{why}，号 {current}，{len(out)} 字节）')
            return {'ok': False, 'reason': why}
        return {'ok': True, 'account': current, 'groups': groups, 'ms': int((time.time() - started) * 1000)}
    finally:
        for path in copies:
            try:
                os.unlink(path)
            except OSError:
                pass
        shutil.rmtree(tmp, ignore_errors=True)


def handle(req):
    cfg = load_config()
    if not isinstance(req, dict) or req.get('v') != 1:
        return {'ok': False, 'reason': 'bad-request'}
    op = req.get('op')
    if op == 'status':
        return op_status(cfg)
    if op not in ('switch', 'usage'):
        return {'ok': False, 'reason': 'bad-request'}
    os.makedirs(cfg['accounts'], mode=0o700, exist_ok=True)
    lock = open(os.path.join(cfg['accounts'], '.lock'), 'a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        lock.close()
        return {'ok': False, 'reason': 'busy'}
    try:
        if op == 'usage':
            return op_usage(cfg)
        return op_switch(cfg, req.get('to'))
    finally:
        lock.close()


def main():
    try:
        line = sys.stdin.readline(4096)
        req = json.loads(line)
    except Exception as error:  # noqa: BLE001
        reply({'ok': False, 'reason': f'bad-request:{type(error).__name__}'})
        return
    out = {'ok': False, 'reason': 'internal'}
    try:
        out = handle(req)
    except Exception as error:  # noqa: BLE001
        log(f'出错：{type(error).__name__}')
        out = {'ok': False, 'reason': 'internal'}
    op = req.get('op') if isinstance(req, dict) else None
    operation = op if op in ('status', 'switch', 'usage') else 'unknown'
    log(f"op={operation} 结果 ok={out.get('ok')}")
    reply(out)


if __name__ == '__main__':
    main()
