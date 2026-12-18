# SPDX-License-Identifier: AGPL-3.0-only
"""只驱动终端登录入口，输出只留在内存。"""
import codecs
import errno
import fcntl
import os
import signal
import struct
import subprocess
import tempfile
import termios

from enrollment_screen import ANCHORS, plain, safe_hint


class LoginTerminal:
    def __init__(self, binary, home):
        self.tmp = tempfile.TemporaryDirectory(prefix='agy-login-bin-')
        self.fd = None
        self.process = None
        self.raw = ''
        self.hint = None
        self.submitted = False
        self.decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
        try:
            for name in ('open', 'xdg-open'):
                file = os.path.join(self.tmp.name, name)
                with open(file, 'w', encoding='utf-8') as out:
                    out.write('#!/bin/sh\nexit 1\n')
                os.chmod(file, 0o700)
            self.fd, slave = os.openpty()
            try:
                fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 1000, 0, 0))
                # 禁用回显和规范模式，完整 URL 即使超过终端的规范行缓冲也能传入。
                attrs = termios.tcgetattr(slave)
                attrs[3] &= ~(termios.ECHO | termios.ICANON)
                attrs[6][termios.VMIN] = 1
                attrs[6][termios.VTIME] = 0
                termios.tcsetattr(slave, termios.TCSANOW, attrs)
                self.process = subprocess.Popen([binary, 'acp', '--login'], cwd=home,
                    env={'HOME': home, 'TERM': 'xterm-256color', 'LANG': 'C.UTF-8',
                         'PATH': f'{self.tmp.name}:/usr/local/bin:/usr/bin:/bin'},
                    stdin=slave, stdout=slave, stderr=slave, start_new_session=True, umask=0o077)
            finally:
                os.close(slave)
            os.set_blocking(self.fd, False)
        except BaseException:
            self.close()
            raise

    def drain(self):
        for _ in range(8):
            if self.fd is None:
                return
            try:
                data = os.read(self.fd, 8192)
            except BlockingIOError:
                return
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b''
            if not data:
                os.close(self.fd)
                self.fd = None
                return
            self.raw = (self.raw + self.decoder.decode(data))[-65536:]

    def match_text(self):
        return plain(self.raw)

    def match(self, name):
        return ANCHORS[name].search(self.match_text())

    def screen_hint(self):
        # 交码后的界面可能把码改写、折行或回显。此后只识别固定锚点。
        return self.hint if self.submitted else safe_hint(self.raw)

    def submit(self, code):
        self.hint = safe_hint(self.raw)
        self.submitted = True
        self.raw = ''
        return memoryview((code + '\r').encode('utf-8'))

    def close(self):
        try:
            if self.process is not None:
                try:
                    os.killpg(self.process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                except PermissionError:
                    # 部分环境在组长已经退出时拒绝发组信号。
                    if self.process.poll() is None:
                        self.process.kill()
                self.process.wait()
        finally:
            if self.fd is not None:
                os.close(self.fd)
                self.fd = None
            self.tmp.cleanup()
