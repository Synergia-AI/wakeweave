# SPDX-License-Identifier: AGPL-3.0-only
"""处理一条登录连接。标准输出只写 v1 协议事件。"""
import fcntl
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time
import unicodedata

from add_account_lib import ACCT_RE, ID_RE, TOKEN_REL, IdentityConflict, Stop, check_identity_for_pool, next_id_for_pool
from enrollment_pty import LoginTerminal

CREDENTIALS = (TOKEN_REL, '.config/antigravity/credential-user-scope')
HERE = Path(__file__).resolve().parent
RETRY_CODE = '.enrollment-code-retry'
IDENTITY_REJECTED = '.enrollment-identity-rejected'


class Cancelled(Exception):
    pass


class EnrollmentFailure(Exception):
    def __init__(self, reason, message):
        super().__init__(message)
        self.reason = reason


def valid_code(code):
    return (isinstance(code, str) and 1 <= len(code) <= 4096
            and not any(unicodedata.category(char) in ('Cc', 'Cs') for char in code))


def names(root):
    try:
        return sorted(root.iterdir())
    except FileNotFoundError:
        return []


def missing_credential(folder):
    for rel in CREDENTIALS:
        file = folder / rel
        if not file.is_file() or file.is_symlink() or any(
                parent.is_symlink() for parent in (file.parent, file.parent.parent, folder)):
            return rel
    return None


def choose_account(login_root, accounts_root, pool_ids):
    candidates = [entry.name for entry in names(accounts_root)
                  if entry.is_dir() and not entry.is_symlink()]
    login_dirs = [entry for entry in names(login_root) if entry.is_dir() and not entry.is_symlink()
                  and not (entry / IDENTITY_REJECTED).is_file()]
    candidates.extend(entry.name for entry in login_dirs if not missing_credential(entry))

    def available(entries):
        return sorted((name for name in entries if ACCT_RE.fullmatch(name) and ID_RE.fullmatch(name)
                       and name not in pool_ids), key=lambda name: (int(ACCT_RE.fullmatch(name)[1]), name))

    completed = available(candidates)
    if completed:
        return completed[0], True, False
    # 错码重试沿用自己的空登录目录。任何半份凭据都留档，新建目录避免混用。
    retries = available(entry.name for entry in login_dirs if (entry / RETRY_CODE).is_file()
                        and not any(os.path.lexists(entry / rel) for rel in CREDENTIALS)
                        and not os.path.lexists(accounts_root / entry.name))
    if retries:
        return retries[-1], False, True
    account_id = next_id_for_pool(login_root, accounts_root, pool_ids)
    if not ID_RE.fullmatch(account_id):
        raise EnrollmentFailure('internal', '无法选择可用的短号。')
    return account_id, False, False



def mark(folder, name):
    try:
        fd = os.open(folder / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        os.close(fd)
    except FileExistsError:
        pass
    except OSError:
        # 只影响下一次能否重用这个号名，当前失败仍按原原因报告。
        pass


class Wire:
    def __init__(self, source, target):
        self.source = source
        self.target = target
        self.buffer = b''

    def emit(self, event, **fields):
        try:
            self.target.write(json.dumps({'event': event, **fields}, ensure_ascii=False) + '\n')
            self.target.flush()
        except OSError:
            raise Cancelled from None

    def poll(self, timeout):
        if b'\n' not in self.buffer:
            if not select.select([self.source], [], [], timeout)[0]:
                return None
            chunk = os.read(self.source, 8192)
            if not chunk:
                raise Cancelled
            self.buffer += chunk
        line, separator, rest = self.buffer.partition(b'\n')
        if len(line) > 65536:
            raise Cancelled
        if not separator:
            return None
        self.buffer = rest
        try:
            obj = json.loads(line)
        except (ValueError, RecursionError):
            raise Cancelled from None
        if not isinstance(obj, dict) or obj.get('op') == 'cancel':
            raise Cancelled
        return obj


class Enrollment:
    def __init__(self, wire, *, binary, login_root, accounts_root, lock,
                 url_seconds=60, credentials_seconds=120, code_seconds=610, total_seconds=900, require_main=True):
        self.wire = wire
        self.binary = binary
        self.login_root = Path(login_root)
        self.accounts_root = Path(accounts_root)
        self.require_main = require_main
        self.lock = Path(lock)
        self.url_seconds = url_seconds
        self.credentials_seconds = credentials_seconds
        self.code_seconds = code_seconds
        self.deadline = time.monotonic() + total_seconds
        self.step = 'pick-id'
        self.account_id = None
        self.resumed = False
        self.hint = None

    def stage(self, step):
        self.step = step
        self.wire.emit('stage', stage=step, accountId=self.account_id, resumed=self.resumed)
        print(f'[enrollment] {step} {self.account_id or "-"}', file=sys.stderr, flush=True)

    def receive(self, deadline=None, wait=0):
        if time.monotonic() >= self.deadline:
            raise EnrollmentFailure('expired', '这次加号已超过总时限。')
        if deadline is not None and time.monotonic() >= deadline:
            return None
        return self.wire.poll(wait)

    def check_cancel(self):
        if self.receive() is not None:
            raise Cancelled

    def login(self, folder, reuse):
        self.stage('login-dir')
        try:
            self.login_root.mkdir(mode=0o700, exist_ok=True)
            folder.mkdir(mode=0o700, exist_ok=reuse)
        except OSError:
            raise EnrollmentFailure('login-start-failed', '建不了登录目录，请检查部署权限。') from None

        self.stage('login-url')
        try:
            terminal = LoginTerminal(self.binary, folder)
        except OSError:
            raise EnrollmentFailure('login-start-failed', '启动终端登录失败。') from None
        try:
            self.await_url(terminal)
            deadline = time.monotonic() + self.code_seconds
            while time.monotonic() < deadline:
                request = self.receive(deadline, 0.05)
                terminal.drain()
                if terminal.process.poll() is not None:
                    raise EnrollmentFailure('login-start-failed', '终端还在等码时就退出了。')
                if request is not None:
                    code = request.get('code')
                    if request.get('op') != 'code' or not valid_code(code):
                        raise EnrollmentFailure('code-rejected', '授权码格式不合格。')
                    self.submit_and_wait(terminal, code)
                    return
            raise EnrollmentFailure('expired', '等待授权码超时。')
        except EnrollmentFailure as error:
            if error.reason == 'code-rejected':
                mark(folder, RETRY_CODE)
            raise
        finally:
            self.hint = terminal.screen_hint()
            terminal.close()

    def await_url(self, terminal):
        deadline = time.monotonic() + self.url_seconds
        url = None
        login_prompt = False
        code_prompt = False
        while time.monotonic() < deadline:
            self.check_cancel()
            terminal.drain()
            login_prompt = login_prompt or bool(terminal.match('login'))
            code_prompt = code_prompt or bool(terminal.match('code'))
            match = terminal.match('url')
            if match and match.end() < len(terminal.match_text()):
                url = url or match.group()
            if login_prompt and code_prompt and url:
                self.wire.emit('login-url', url=url)
                return
            if terminal.match('start-failed'):
                raise EnrollmentFailure('login-start-failed', '终端启动登录流程失败。')
            if terminal.process.poll() is not None:
                raise EnrollmentFailure('screen-unrecognized', '终端退出了，界面没有给出完整的登录提示。')
            time.sleep(0.03)
        if url:
            raise EnrollmentFailure('screen-unrecognized', '找到了登录网址，但没有识别到交码提示。')
        raise EnrollmentFailure('login-url-timeout', '等待登录网址超时。')

    def submit_and_wait(self, terminal, code):
        self.stage('code-sent')
        pending = terminal.submit(code)
        deadline = time.monotonic() + self.credentials_seconds
        while time.monotonic() < deadline:
            self.check_cancel()
            terminal.drain()
            if terminal.match('rejected'):
                raise EnrollmentFailure('code-rejected', '终端未能用这次授权码换取凭据。')
            if terminal.process.poll() is not None:
                return
            if pending and terminal.fd is not None:
                try:
                    pending = pending[os.write(terminal.fd, pending):]
                except BlockingIOError:
                    pass
            time.sleep(0.03)
        raise EnrollmentFailure('credentials-incomplete', '交码后等待终端退出超时。')

    def enroll(self, src, already_stored):
        self.stage('enroll')
        self.check_cancel()
        if already_stored:
            return
        # 沿用旧工具的复制逻辑，在临时目录收齐，再把整对凭据原子移到号仓库。
        destination = self.accounts_root / self.account_id
        if os.path.lexists(destination):
            raise EnrollmentFailure('enroll-failed', '号仓库已经占用了这个号名。')
        try:
            with tempfile.TemporaryDirectory(dir=self.accounts_root, prefix='.enrollment-') as staging:
                result = subprocess.run([str(HERE / 'enroll_account.sh'), self.account_id],
                    env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'AGY_LOGIN_ROOT': str(src.parent),
                         'AGY_ACCOUNTS_ROOT': staging, 'AGY_OWNER': '-'},
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=False)
                if result.returncode != 0:
                    raise EnrollmentFailure('enroll-failed', '凭据未能收进号仓库。')
                self.check_cancel()
                os.rename(Path(staging) / self.account_id, destination)
        except (OSError, subprocess.TimeoutExpired):
            raise EnrollmentFailure('enroll-failed', '凭据未能收进号仓库。') from None

    def run_locked(self, pool_ids):
        self.account_id, self.resumed, reuse = choose_account(self.login_root, self.accounts_root, pool_ids)
        self.stage('pick-id')
        source = self.accounts_root / self.account_id
        already_stored = source.is_dir() and not source.is_symlink()
        if not already_stored:
            source = self.login_root / self.account_id
        if not self.resumed:
            self.login(source, reuse)
        self.stage('credentials')
        self.check_cancel()
        missing = missing_credential(source)
        if missing:
            raise EnrollmentFailure('credentials-incomplete', f'缺少凭据 {missing}。')

        self.stage('identity')
        try:
            label = check_identity_for_pool(source / TOKEN_REL, self.accounts_root, pool_ids, self.account_id,
                                            require_main=self.require_main)
        except IdentityConflict as error:
            if not already_stored:
                mark(source, IDENTITY_REJECTED)
            raise EnrollmentFailure(error.reason, str(error)) from None
        except Stop:
            raise EnrollmentFailure('credentials-incomplete', '凭据里的账号身份无法核对。') from None
        self.wire.emit('identity', label=label)
        self.enroll(source, already_stored)
        self.wire.emit('result', ok=True, accountId=self.account_id, label=label)

    def run(self):
        try:
            first = None
            while first is None:
                first = self.receive(wait=0.05)
            ids = first.get('poolIds')
            if (first.get('v') != 1 or first.get('op') != 'begin' or not isinstance(ids, list)
                    or any(not isinstance(name, str) or not ID_RE.fullmatch(name) for name in ids)):
                raise EnrollmentFailure('internal', '登录小帮手收到无效请求。')
            try:
                fd = os.open(self.lock, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                raise EnrollmentFailure('login-start-failed', '加号锁不可用，请检查部署权限。') from None
            with os.fdopen(fd, 'rb') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise EnrollmentFailure('busy', '另一项加号操作正在进行。') from None
                self.run_locked(set(ids))
        except Cancelled:
            return
        except EnrollmentFailure as error:
            self.fail(error.reason, str(error))
        except Exception:
            self.fail('internal', '登录小帮手出现内部错误。')

    def fail(self, reason, message):
        try:
            self.wire.emit('result', ok=False, step=self.step, reason=reason,
                           message=message, screenHint=self.hint)
        except Cancelled:
            pass


def main():
    wire = Wire(sys.stdin.fileno(), sys.stdout)
    try:
        lines = (HERE / 'deploy-profile.sh').read_text(encoding='utf-8').splitlines()
        profile = dict(line.replace("'", '').split('=', 1) for line in lines if line.startswith('AGY_PROFILE_'))
        Enrollment(wire, binary=profile['AGY_PROFILE_BIN'], login_root=profile['AGY_PROFILE_LOGIN_ROOT'],
                   accounts_root=profile['AGY_PROFILE_ACCOUNTS_ROOT'], lock=profile['AGY_PROFILE_LOCK'],
                   require_main=profile.get('AGY_PROFILE_REQUIRE_MAIN') != '0').run()
    except (KeyError, OSError, ValueError):
        wire.emit('result', ok=False, step='pick-id', reason='login-start-failed',
                  message='登录小帮手缺少部署档案。', screenHint=None)


if __name__ == '__main__':
    main()
