#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# CLI 撤回服务。
#
# 只做一件事：把 agy 的某个会话撤回到「这一轮第一条 prompt 之前」。
# agy 的 ACP 协议里没有撤回，/rewind 只在它自己的界面里是真命令，所以这里开界面替引擎按键。
#
# systemd 根据连接启动隔离服务账号的进程（Accept=yes），标准输入和输出对应该连接。
# 进来一行 JSON：{"v":1,"sessionId":"<uuid>","heads":["这一轮第 1 条 prompt 的开头","第 2 条的开头",...]}
# 回去一行 JSON：{"ok":true,"removed":N,"ms":...,"before":K,"after":K-N} 或 {"ok":false,"reason":"..."}
#
# 安全边界：只认 UUID 形状的会话号、只认已有的会话文件；除了「打开那个会话的界面、/rewind、上下选、回车、退出」
# 之外不发任何别的按键，更不执行调用方给的命令。核对不上就不按回车。
import fcntl
import json
import os
import re
import subprocess
import sys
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

AGY = _DEPLOYMENT['AGY_PROFILE_BIN']
HOME = _DEPLOYMENT['AGY_PROFILE_HOME']
WORKSPACE = _DEPLOYMENT['AGY_PROFILE_WORKSPACE']
CONV_DIR = HOME + '/.gemini/antigravity-cli/conversations'
LOCK_FILE = _DEPLOYMENT['AGY_PROFILE_LOCK_FILE']
SOCK = _DEPLOYMENT['AGY_PROFILE_TMUX_SOCKET']
SESSION = 'rw'
OVERALL_SECONDS = 40
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
MAX_HEADS = 10
T0 = time.time()


def log(msg):
    sys.stderr.write(f'[rewind] {msg}\n')
    sys.stderr.flush()


def reply(obj):
    obj['ms'] = int((time.time() - T0) * 1000)
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def tm(*args):
    return subprocess.run(['tmux', '-S', SOCK] + list(args), capture_output=True, text=True, timeout=10)


def screen():
    return tm('capture-pane', '-p', '-t', SESSION).stdout


def alive():
    return tm('has-session', '-t', SESSION).returncode == 0


def left():
    return OVERALL_SECONDS - (time.time() - T0)


def wait_for(pred, seconds, step=0.25):
    end = time.time() + min(seconds, max(0.5, left()))
    while time.time() < end:
        s = screen()
        if pred(s):
            return s
        time.sleep(step)
    return None


def squeeze(text):
    """去掉全部空白和结尾的省略号，比对时用。"""
    t = re.sub(r'\s+', '', text or '')
    return re.sub(r'(\.\.\.|…)+$', '', t)


def parse_picker(s):
    """从屏幕文字里读出撤回列表。返回 (entries, cursor, total)：
    entries = 列表里看得见的条目文字（按从上到下），最后一条应是 (current)；
    cursor = 光标所在条目的下标；total = 列表总条数（有「[a-b of K items]」取 K，否则取看得见的条数）。"""
    lines = s.split('\n')
    start = None
    for i in range(len(lines) - 1, -1, -1):
        if lines[i].strip() == 'Rewind Conversation':
            start = i
            break
    if start is None:
        return None
    entries, cursor, total = [], None, None
    for line in lines[start + 1:]:
        if line.strip().startswith('Keyboard:'):
            break
        m = re.match(r'^\s*\[(\d+)-(\d+) of (\d+) items\]\s*$', line)
        if m:
            total = int(m.group(3))
            continue
        if not line.strip():
            continue
        # 时间行：四个空格缩进、括号里是「just now / 3m ago / 1d ago」之类
        if re.match(r'^\s{3,}\(.*\)\s*$', line):
            continue
        if line.startswith('> '):
            cursor = len(entries)
            entries.append(line[2:].rstrip())
        elif line.startswith('  '):
            entries.append(line[2:].rstrip())
        else:
            return None  # 版面不认识，宁可不动
    if total is None:
        total = len(entries)
    return entries, cursor, total


def head_matches(shown, head):
    a, b = squeeze(shown), squeeze(head)
    if not a or not b:
        return False
    n = min(len(a), len(b))
    return n >= min(6, len(b)) and a[:n] == b[:n]


def open_picker():
    tm('send-keys', '-t', SESSION, '-l', '/rewind')
    time.sleep(0.5)
    tm('send-keys', '-t', SESSION, 'Enter')
    s = wait_for(lambda x: 'Rewind Conversation' in x and '(current)' in x and 'Keyboard:' in x, 15)
    if s is None:
        return None
    time.sleep(0.4)
    return parse_picker(screen())


def start_tui(sid):
    tm('kill-server')
    env = {**os.environ, 'HOME': HOME, 'SHELL': '/bin/bash', 'TERM': 'xterm-256color', 'LANG': 'C.UTF-8'}
    subprocess.run(['tmux', '-S', SOCK, 'new-session', '-d', '-s', SESSION, '-x', '180', '-y', '60', '-c', WORKSPACE,
                    AGY, '--conversation', sid], env=env, capture_output=True, text=True, timeout=15)
    # 界面起来的标志：底栏出现（「? for shortcuts」），或者屏幕连续 1.5 秒不再变化
    end = time.time() + min(30, max(1, left()))
    last, stable_since = None, time.time()
    while time.time() < end:
        if not alive():
            return False
        s = screen()
        if 'for shortcuts' in s:
            time.sleep(0.6)
            return True
        if s != last:
            last, stable_since = s, time.time()
        elif s.strip() and time.time() - stable_since > 1.5:
            return True
        time.sleep(0.25)
    return False


def quit_tui():
    for _ in range(4):
        if not alive():
            break
        tm('send-keys', '-t', SESSION, 'C-c')
        time.sleep(0.7)
    if alive():
        tm('kill-server')
        time.sleep(0.3)
    try:
        os.unlink(SOCK)
    except OSError:
        pass


def run(req):
    sid = req.get('sessionId')
    heads = req.get('heads')
    if not isinstance(sid, str) or not UUID_RE.match(sid):
        return {'ok': False, 'reason': 'bad-session-id'}
    if not isinstance(heads, list) or not (1 <= len(heads) <= MAX_HEADS) or not all(isinstance(h, str) and squeeze(h) for h in heads):
        return {'ok': False, 'reason': 'bad-heads'}
    if not os.path.exists(f'{CONV_DIR}/{sid}.db'):
        return {'ok': False, 'reason': 'no-such-conversation'}
    n = len(heads)

    # 第一遍：打开界面，核对列表底下 n 条就是这一轮送进去的那几条，选中第一条，回车
    if not start_tui(sid):
        return {'ok': False, 'reason': 'tui-not-ready'}
    picker = open_picker()
    if picker is None:
        return {'ok': False, 'reason': 'picker-not-open'}
    entries, cursor, before = picker
    if not entries or entries[-1].strip() != '(current)' or cursor != len(entries) - 1:
        return {'ok': False, 'reason': 'picker-layout'}
    if len(entries) - 1 < n:
        return {'ok': False, 'reason': f'only-{len(entries) - 1}-entries'}
    shown = entries[-1 - n:-1]
    for i in range(n):
        if not head_matches(shown[i], heads[i]):
            log(f'第 {i + 1} 条内容不匹配，取消回退')
            tm('send-keys', '-t', SESSION, 'Escape')
            return {'ok': False, 'reason': f'head-mismatch-{i + 1}'}
    for _ in range(n):
        tm('send-keys', '-t', SESSION, 'Up')
        time.sleep(0.25)
    time.sleep(0.3)
    again = parse_picker(screen())
    if again is None or again[1] != len(again[0]) - 1 - n or not head_matches(again[0][again[1]], heads[0]):
        tm('send-keys', '-t', SESSION, 'Escape')
        return {'ok': False, 'reason': 'cursor-not-on-first'}
    tm('send-keys', '-t', SESSION, 'Enter')
    gone = wait_for(lambda x: 'Keyboard: ' not in x and 'Rewind Conversation' not in '\n'.join(x.split('\n')[-30:]), 12)
    if gone is None:
        return {'ok': False, 'reason': 'picker-did-not-close', 'uncertain': True}
    time.sleep(0.8)
    quit_tui()

    # 第二遍：重新打开，只看列表总条数是不是正好少了 n 条（不再按回车）
    if not start_tui(sid):
        return {'ok': False, 'reason': 'verify-tui-not-ready', 'uncertain': True}
    picker = open_picker()
    if picker is None:
        return {'ok': False, 'reason': 'verify-picker-not-open', 'uncertain': True}
    after = picker[2]
    tm('send-keys', '-t', SESSION, 'Escape')
    time.sleep(0.3)
    if after != before - n:
        return {'ok': False, 'reason': f'count-{before}-to-{after}-expected-{before - n}', 'uncertain': True}
    return {'ok': True, 'removed': n, 'before': before, 'after': after}


def main():
    try:
        line = sys.stdin.readline(65536)
        req = json.loads(line)
        if not isinstance(req, dict):
            raise ValueError('not an object')
    except Exception as error:  # noqa: BLE001
        reply({'ok': False, 'reason': f'bad-request:{type(error).__name__}'})
        return
    lock = open(LOCK_FILE, 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        reply({'ok': False, 'reason': 'busy'})
        return
    out = {'ok': False, 'reason': 'internal'}
    try:
        out = run(req)
    except subprocess.TimeoutExpired:
        out = {'ok': False, 'reason': 'tmux-timeout', 'uncertain': True}
    except Exception as error:  # noqa: BLE001
        log(f'出错：{type(error).__name__}')
        out = {'ok': False, 'reason': f'error:{type(error).__name__}', 'uncertain': True}
    finally:
        try:
            quit_tui()
        except Exception:  # noqa: BLE001
            pass
    log(f"回退结果 ok={out.get('ok')} 需核对={bool(out.get('uncertain'))}")
    reply(out)


if __name__ == '__main__':
    main()
