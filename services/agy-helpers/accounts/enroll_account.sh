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
for rel in "${RELS[@]}"; do
  [[ -f "${SRC}/${rel}" && ! -L "${SRC}/${rel}" ]] || { echo "登录目录里缺 ${rel}（号 ${ID}）" >&2; exit 3; }
done
if [[ -e "$DEST" && "$FORCE" != "--force" ]]; then
  echo "号 ${ID} 已经收录过（${DEST}）。令牌可能被 agy 刷新过，要覆盖请加 --force" >&2
  exit 4
fi

OWN=()
if [[ "$OWNER" != "-" ]]; then OWN=(-o "$OWNER" -g "$OWNER"); fi
install -d -m 0700 ${OWN[@]+"${OWN[@]}"} "$DEST_ROOT" "${DEST}" "${DEST}/.gemini" "${DEST}/.gemini/antigravity-cli" "${DEST}/.config" "${DEST}/.config/antigravity"
for rel in "${RELS[@]}"; do
  install -m 0600 ${OWN[@]+"${OWN[@]}"} "${SRC}/${rel}" "${DEST}/${rel}"
done
echo "已收录 ${ID} → ${DEST}（登录目录原样保留）"
