#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# 将登录暂存目录内的子账号凭据登记进隔离的号池。
# 用法（root 跑）：enroll_account.sh <id> [--force]
#   <id>：只认 ^[a-z0-9_-]{1,32}$；_main（大号）不走这里，见 README「第一次部署」。
# 只复制两个凭据，权限为 0600，属主为隔离服务账号，保留登录目录。已登记的令牌可能刷新过，只有显式传 --force 才覆盖。
# 本地自测可用环境变量覆盖：AGY_LOGIN_ROOT、AGY_ACCOUNTS_ROOT、AGY_OWNER（设成 - 表示不改属主）。
# 不打印任何令牌内容。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ ! -r "$HERE/deploy-profile.sh" ]]; then
  echo 'AGY 入口缺少同目录的 deploy-profile.sh，请选择档案后运行 deploy/install-profile 并一并安装伴随文件' >&2
  exit 1
fi
. "$HERE/deploy-profile.sh"
ID="${1:-}"
FORCE="${2:-}"
LOGIN_ROOT="${AGY_LOGIN_ROOT:-${AGY_PROFILE_LOGIN_ROOT:?部署档案缺少字段}}"
DEST_ROOT="${AGY_ACCOUNTS_ROOT:-${AGY_PROFILE_ACCOUNTS_ROOT:?部署档案缺少字段}}"
OWNER="${AGY_OWNER:-${AGY_PROFILE_OWNER:?部署档案缺少字段}}"
RELS=(".gemini/antigravity-cli/antigravity-oauth-token" ".config/antigravity/credential-user-scope")

if ! [[ "${ID}" =~ ^[a-z0-9_-]{1,32}$ ]]; then
  echo "账号 id 只认 ^[a-z0-9_-]{1,32}\$，收到：${ID:-（空）}" >&2
  exit 2
fi
if [[ "$ID" == "_main" ]]; then
  echo "_main 是大号存放处，不从登录目录收录；照 README「第一次部署」的步骤做" >&2
  exit 2
fi
if [[ -n "$FORCE" && "$FORCE" != "--force" ]]; then
  echo "第二个参数只认 --force" >&2
  exit 2
fi

SRC="$LOGIN_ROOT/$ID"
DEST="$DEST_ROOT/$ID"
[[ -d "${SRC}" && ! -L "${SRC}" ]] || { echo "登录目录不存在：${SRC}" >&2; exit 3; }
for sub in ".gemini" ".gemini/antigravity-cli" ".config" ".config/antigravity"; do
  [[ -d "${SRC}/${sub}" && ! -L "${SRC}/${sub}" ]] || { echo "登录目录中间路径异常或为符号链接：${sub}（号 ${ID}）" >&2; exit 3; }
done
for rel in "${RELS[@]}"; do
  [[ -f "${SRC}/${rel}" && ! -L "${SRC}/${rel}" ]] || { echo "登录目录里缺 ${rel}（号 ${ID}）" >&2; exit 3; }
done
if [[ -e "$DEST" && "$FORCE" != "--force" ]]; then
  echo "号 ${ID} 已经收录过（${DEST}）。令牌可能被 agy 刷新过，要覆盖请加 --force" >&2
  exit 4
fi

PYTHON="${AGY_PYTHON:-python3}"
"$PYTHON" -I - "$SRC" "$DEST_ROOT" "$ID" "$OWNER" "${RELS[@]}" <<'PY'
import os, pwd, grp, stat, sys, secrets

src_root, dest_root, acc_id, owner = sys.argv[1:5]
rels = sys.argv[5:]
uid = gid = -1
if owner != "-":
    pw = pwd.getpwnam(owner)
    uid, gid = pw.pw_uid, pw.pw_gid

def open_dir_nofollow(path, dir_fd=None):
    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    return os.open(path, flags, dir_fd=dir_fd)

def ensure_dir_nofollow(parent_fd, name):
    try:
        os.mkdir(name, 0o700, dir_fd=parent_fd)
    except FileExistsError:
        pass
    fd = open_dir_nofollow(name, dir_fd=parent_fd)
    os.fchmod(fd, 0o700)
    if uid >= 0:
        os.fchown(fd, uid, gid)
    return fd

def read_rel_nofollow(base_dir, rel):
    parts = [p for p in rel.split("/") if p]
    cur_fd = open_dir_nofollow(base_dir)
    try:
        for seg in parts[:-1]:
            nxt = open_dir_nofollow(seg, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = nxt
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        file_fd = os.open(parts[-1], flags, dir_fd=cur_fd)
        try:
            st = os.fstat(file_fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 10 * 1024 * 1024:
                raise RuntimeError(f"非普通文件或过大: {rel}")
            chunks = []
            while True:
                buf = os.read(file_fd, 65536)
                if not buf:
                    break
                chunks.append(buf)
            return b"".join(chunks)
        finally:
            os.close(file_fd)
    finally:
        os.close(cur_fd)

os.makedirs(dest_root, mode=0o700, exist_ok=True)
if uid >= 0:
    os.chown(dest_root, uid, gid)
os.chmod(dest_root, 0o700)

root_fd = open_dir_nofollow(dest_root)
try:
    dest_fd = ensure_dir_nofollow(root_fd, acc_id)
    try:
        for rel in rels:
            data = read_rel_nofollow(src_root, rel)
            parts = [p for p in rel.split("/") if p]
            cur = dest_fd
            opened = []
            try:
                for seg in parts[:-1]:
                    nxt = ensure_dir_nofollow(cur, seg)
                    opened.append(nxt)
                    cur = nxt
                tmp_name = f".{parts[-1]}.tmp.{secrets.token_hex(6)}"
                wflags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
                wfd = os.open(tmp_name, wflags, 0o600, dir_fd=cur)
                try:
                    os.fchmod(wfd, 0o600)
                    if uid >= 0:
                        os.fchown(wfd, uid, gid)
                    view = memoryview(data)
                    written = 0
                    while written < len(view):
                        written += os.write(wfd, view[written:])
                    os.fsync(wfd)
                except Exception:
                    os.close(wfd)
                    try: os.unlink(tmp_name, dir_fd=cur)
                    except OSError: pass
                    raise
                os.close(wfd)
                os.replace(tmp_name, parts[-1], src_dir_fd=cur, dst_dir_fd=cur)
            finally:
                for fd in reversed(opened):
                    os.close(fd)
    finally:
        os.close(dest_fd)
finally:
    os.close(root_fd)
PY
echo "已收录 ${ID} → ${DEST}（登录目录原样保留）"
