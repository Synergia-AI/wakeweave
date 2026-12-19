# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

if [[ $# != 2 || $1 != refs/tags/v* ]]; then
  printf '%s\n' '用法：bash package-tag.sh refs/tags/v<版本> <附件目录>' >&2
  exit 1
fi

ref=$1
assets=$2
commit=$(git rev-parse --verify "$ref^{commit}")
if ! git cat-file -e "$commit:public-export.lock.json" ||
   ! git cat-file -e "$commit:deploy/docker/Dockerfile"; then
  printf '%s\n' '标签须指向含哈希锁和 Dockerfile 的公开导出。' >&2
  exit 1
fi

if [[ -n ${GITHUB_SHA:-} && "$commit" != "$(git rev-parse --verify "$GITHUB_SHA^{commit}")" ]]; then
  printf '%s\n' '标签指向的提交与验证提交不一致。' >&2
  exit 1
fi

# 先核对实际归档。Git 属性可能在归档时省略文件或替换内容。
python3 - "$commit" "$assets" <<'PY'
from hashlib import new
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

commit, assets = sys.argv[1], Path(sys.argv[2])
tree = subprocess.check_output(["git", "ls-tree", "-rz", commit])
expected = {}
for entry in tree.split(b"\0")[:-1]:
    metadata, name = entry.decode().split("\t", 1)
    mode, kind, oid = metadata.split()
    if kind != "blob" or mode not in ("100644", "100755"):
        raise SystemExit(f"标签只允许普通文件：{name}")
    expected[name] = (int(mode[3:], 8), oid)

with tempfile.TemporaryDirectory() as temp:
    root = Path(temp) / "source"
    archive = Path(temp) / "source.tar.gz"
    with archive.open("wb") as output:
        with subprocess.Popen(["git", "-c", "tar.umask=0022", "archive", "--format=tar", commit],
                              stdout=subprocess.PIPE) as source:
            subprocess.run(["gzip", "-n"], stdin=source.stdout, stdout=output, check=True)
            if source.wait():
                raise SystemExit("生成标签归档失败")
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            name = member.name
            if member.isdir():
                continue
            if (not member.isfile() or name not in expected or "\\" in name
                    or any(part in ("", ".", "..", ".git") for part in name.split("/"))):
                raise SystemExit(f"归档含异常或重复路径：{name}")
            mode, oid = expected.pop(name)
            data = tar.extractfile(member).read()
            digest = new("sha1" if len(oid) == 40 else "sha256")
            digest.update(f"blob {len(data)}\0".encode())
            digest.update(data)
            if member.mode != mode or digest.hexdigest() != oid:
                raise SystemExit(f"归档字节或权限偏离提交：{name}")
            dest = root / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as output:
                output.write(data)
            dest.chmod(mode)
    if expected:
        raise SystemExit(f"归档缺少提交文件：{next(iter(expected))}")
    result = subprocess.run(["node", "apps/scripts/export/verify-agent-public.cjs", "--tag", root])
    if result.returncode:
        raise SystemExit(1)
    assets.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(archive, assets / archive.name)
    shutil.copyfile(root / "deploy/install/install.sh", assets / "install.sh")
PY
archive_sha256=$(sha256sum < "$assets/source.tar.gz")
archive_sha256=${archive_sha256%% *}
python3 - "${ref#refs/tags/}" "$assets/install.sh" "$archive_sha256" <<'PY'
from pathlib import Path
import re
import sys
from urllib.parse import quote

installer = Path(sys.argv[2])
tag = quote(sys.argv[1], safe="")
source, changed = re.subn(
    rb"(?m)^(    if \[ -z \"\$release_url\$git_url\" \]; then release_url='https://[^'\s]+/releases/)"
    rb"latest/download/source\.tar\.gz('; fi)$",
    lambda match: match[1] + f"download/{tag}/source.tar.gz".encode("ascii") + match[2],
    installer.read_bytes(),
)
if changed != 1:
    raise SystemExit(f"安装脚本须有唯一的发行版源码地址，实际命中 {changed} 行。")
# 签名地址写成 latest 时必须钉到本标签；若非空却无法钉到标签，拒绝打包防止旧安装器跨版取错签名。
has_nonempty_sig = re.search(rb"(?m)^    release_signature_url='.+?'$", source) is not None
source, changed = re.subn(
    rb"(?m)^(    release_signature_url='https://[^'\s]+/releases/)latest/download/([^'/\s]+')$",
    lambda match: match[1] + f"download/{tag}/".encode("ascii") + match[2],
    source,
)
if changed > 1:
    raise SystemExit(f"安装脚本的签名地址行重复，实际命中 {changed} 行。")
if has_nonempty_sig and changed != 1:
    raise SystemExit("安装脚本的非空签名地址须指向 latest/download/<文件名> 以便钉死到本次标签。")
source, changed = re.subn(
    rb"(?m)^    packaged_sha256=''$",
    b"    packaged_sha256='" + sys.argv[3].encode("ascii") + b"'",
    source,
)
if changed != 1:
    raise SystemExit(f"安装脚本须有唯一的发行版摘要占位行，实际命中 {changed} 行。")
installer.write_bytes(source)
PY
chmod 755 "$assets/install.sh"

(cd "$assets" && sha256sum install.sh source.tar.gz > SHA256SUMS)
