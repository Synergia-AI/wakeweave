#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# CLI 账号登记的辅助函数负责挑号名、检查配置与账号是否重复，并持久化号池。
# 只有 Python 标准库。每个子命令成功时退出码 0，结果（如果有）印在标准输出；失败时退出码非 0，标准输出是一句中文原因。
# 邮箱只在内存中用来比对，配置标签使用脱敏结果。日志不打印邮箱或令牌。
#
# 子命令：
#   next-id      --login-root L --accounts-root A --config C       印下一个空号名（acctN，N 取三处已有的最大值加一）
#   preflight    --config C [--id ID]                               配置能读、号池开着、ID 不在池里
#   check-identity --token T --accounts-root A --config C --id ID  新号的邮箱不能和池里、号仓库里已有的号重复，也不能是大号；印标签
#   append-pool  --config C --id ID --label L                       号池名单末尾加 {id, label}；印排在谁后面（没有就印空行）
import argparse
import json
import os
import re
import stat
import sys
import tempfile

ID_RE = re.compile(r'^[a-z0-9_-]{1,32}$')
ACCT_RE = re.compile(r'^acct(\d+)$')
TOKEN_REL = '.gemini/antigravity-cli/antigravity-oauth-token'
MAIN_ID = '_main'


class Stop(Exception):
    """一句给人看的原因（不含邮箱、令牌）。"""

    def __init__(self, text, code=1):
        super().__init__(text)
        self.code = code


class IdentityConflict(Stop):
    def __init__(self, text, reason):
        super().__init__(text, 6)
        self.reason = reason


# ── 配置 ──

def read_config(path):
    """返回 (真实路径, 原始字节, stat, 解析结果)。符号链接按它指向的文件算（写回时写真实文件，不把链接换成普通文件）。"""
    real = os.path.realpath(path)
    try:
        with open(real, 'rb') as f:
            raw = f.read()
        st = os.stat(real)
    except OSError as e:
        raise Stop(f'配置文件读不了（{e.strerror or e}）：{path}')
    try:
        obj = json.loads(raw.decode('utf8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise Stop(f'配置文件不是合格的 JSON：{path}')
    return real, raw, st, obj


def accounts_block(obj):
    agy = obj.get('agyMain') if isinstance(obj, dict) else None
    if not isinstance(agy, dict) or agy.get('enabled') is not True:
        raise Stop('配置里 agyMain 没开（agyMain.enabled 不是 true），引擎根本不用号池')
    acc = agy.get('accounts')
    if not isinstance(acc, dict) or acc.get('enabled') is not True:
        raise Stop('配置里号池没开（agyMain.accounts.enabled 不是 true）')
    if not isinstance(acc.get('pool'), list):
        raise Stop('配置里没有号池名单（agyMain.accounts.pool 不是列表）')
    return acc


def pool_ids(acc):
    out = []
    for entry in acc['pool']:
        i = entry.get('id') if isinstance(entry, dict) else entry
        if isinstance(i, str):
            out.append(i)
    return out


# ── 号名 ──

def next_id(login_root, accounts_root, config):
    _, _, _, obj = read_config(config)
    return next_id_for_pool(login_root, accounts_root, pool_ids(accounts_block(obj)))


def next_id_for_pool(login_root, accounts_root, ids):
    names = set(ids)
    for root in (login_root, accounts_root):
        try:
            names.update(os.listdir(root))
        except FileNotFoundError:
            pass
    nums = [int(m.group(1)) for m in (ACCT_RE.match(n) for n in names) if m]
    return f'acct{max(nums) + 1 if nums else 1}'


def check_id(i):
    if not isinstance(i, str) or not ID_RE.match(i):
        raise Stop(f'号名只认 ^[a-z0-9_-]{{1,32}}$，收到：{i or "（空）"}', 2)
    if i == MAIN_ID:
        raise Stop('_main 是大号，永远不进池', 2)


def preflight(config, i=None):
    _, _, _, obj = read_config(config)
    acc = accounts_block(obj)
    if i is not None:
        check_id(i)
        if i in pool_ids(acc):
            raise Stop(f'{i} 已经在号池名单里了，不用再加', 5)


# ── 邮箱（只在内存里）──

def find_email(node, depth=0):
    if depth > 4:
        return None
    if isinstance(node, dict):
        v = node.get('id_token_email')
        if isinstance(v, str) and '@' in v:
            return v.strip().lower()
        for child in node.values():
            found = find_email(child, depth + 1)
            if found:
                return found
    elif isinstance(node, list):
        for child in node:
            found = find_email(child, depth + 1)
            if found:
                return found
    return None


def email_of(token_path, who):
    try:
        with open(token_path, 'r', encoding='utf8') as f:
            obj = json.load(f)
    except FileNotFoundError:
        raise Stop(f'{who} 的令牌文件不在，没法核对')
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        raise Stop(f'{who} 的令牌文件读不了或不是 JSON，没法核对')
    email = find_email(obj)
    if not email:
        raise Stop(f'{who} 的令牌里没有 id_token_email，没法核对')
    return email


def mask_label(i, email):
    user, _, domain = email.rpartition('@')
    if not user or not domain:
        raise Stop('新号令牌里的邮箱形状不对，没法打码')
    tail = user[-2:] if len(user) > 3 else ''
    return f'{i} · {user[0]}***{tail}@{domain}'


def check_identity(token, accounts_root, config, i, *, require_main=True):
    check_id(i)
    _, _, _, obj = read_config(config)
    return check_identity_for_pool(token, accounts_root, pool_ids(accounts_block(obj)), i, require_main=require_main)


def check_identity_for_pool(token, accounts_root, ids, i, *, require_main=True):
    check_id(i)
    new = email_of(token, '新号')
    try:
        names = os.listdir(accounts_root)
    except FileNotFoundError:
        names = []
    if require_main or MAIN_ID in names:
        if new == email_of(os.path.join(accounts_root, MAIN_ID, TOKEN_REL), '大号（_main）'):
            raise IdentityConflict('登的是大号，大号永远不进池', 'main-account')
    others = set(ids)
    others.update(n for n in names if ID_RE.match(n) and os.path.isdir(os.path.join(accounts_root, n)))
    others.discard(MAIN_ID)
    others.discard(i)
    for other in sorted(others):
        if new == email_of(os.path.join(accounts_root, other, TOKEN_REL), other):
            raise IdentityConflict(f'登的这个号和 {other} 是同一个号，不重复进池', 'duplicate')
    return mask_label(i, new)


# ── 写配置 ──

def append_pool(config, i, label):
    check_id(i)
    real, before, st, obj = read_config(config)
    acc = accounts_block(obj)
    ids = pool_ids(acc)
    if i in ids:
        raise Stop(f'{i} 已经在号池名单里了，不用再加', 5)
    acc['pool'].append({'id': i, 'label': label})
    text = json.dumps(obj, ensure_ascii=False, indent=2) + ('\n' if before.endswith(b'\n') else '')
    data = text.encode('utf8')
    # 写之前再核对一次：这期间有别人改过（引擎侧的 /model 持久化也会写这份文件），就不写，让人重跑
    try:
        with open(real, 'rb') as f:
            again = f.read()
        st2 = os.stat(real)
    except OSError as e:
        raise Stop(f'写之前再读配置失败（{e.strerror or e}）')
    if again != before or (st2.st_ino, st2.st_mtime_ns, st2.st_size) != (st.st_ino, st.st_mtime_ns, st.st_size):
        raise Stop('配置在这期间被别人改过，没写；再跑一次就好')
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(real), prefix='.config.json.add-account.', suffix='.tmp')
    try:
        os.fchmod(fd, stat.S_IMODE(st.st_mode))
        if (st.st_uid, st.st_gid) != (os.geteuid(), os.getegid()):
            os.fchown(fd, st.st_uid, st.st_gid)
        with os.fdopen(fd, 'wb') as f:
            fd = None
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, real)
        tmp = None
    except OSError as e:
        raise Stop(f'写配置失败（{e.strerror or e}），原来的配置没动')
    finally:
        if fd is not None:
            os.close(fd)
        if tmp is not None:
            try:
                os.unlink(tmp)  # 只删自己刚建的临时文件
            except OSError:
                pass
    try:
        dfd = os.open(os.path.dirname(real), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass
    _, _, _, check = read_config(real)
    if i not in pool_ids(accounts_block(check)):
        raise Stop('写完回读，号池名单里没有新号，请人手看一眼配置')
    return ids[-1] if ids else ''


def main(argv):
    p = argparse.ArgumentParser(prog='add_account_lib.py')
    sub = p.add_subparsers(dest='cmd', required=True)
    a = sub.add_parser('next-id')
    a.add_argument('--login-root', required=True)
    a.add_argument('--accounts-root', required=True)
    a.add_argument('--config', required=True)
    a = sub.add_parser('preflight')
    a.add_argument('--config', required=True)
    a.add_argument('--id')
    a = sub.add_parser('check-identity')
    a.add_argument('--token', required=True)
    a.add_argument('--allow-no-main', action='store_true')
    a.add_argument('--accounts-root', required=True)
    a.add_argument('--config', required=True)
    a.add_argument('--id', required=True)
    a = sub.add_parser('append-pool')
    a.add_argument('--config', required=True)
    a.add_argument('--id', required=True)
    a.add_argument('--label', required=True)
    args = p.parse_args(argv)
    try:
        if args.cmd == 'next-id':
            print(next_id(args.login_root, args.accounts_root, args.config))
        elif args.cmd == 'preflight':
            preflight(args.config, args.id)
        elif args.cmd == 'check-identity':
            print(check_identity(args.token, args.accounts_root, args.config, args.id,
                                 require_main=not args.allow_no_main))
        elif args.cmd == 'append-pool':
            print(append_pool(args.config, args.id, args.label))
    except Stop as e:
        print(str(e))
        return e.code
    except Exception as e:  # 意外：只报类型，不带内容（免得把文件内容带出来）
        print(f'意外出错（{type(e).__name__}）')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
