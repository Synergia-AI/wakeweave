# SPDX-License-Identifier: AGPL-3.0-only
set -eu

base=$(sed -nE 's/^FROM (node:[0-9]+\.[0-9]+\.[0-9]+-[a-z0-9-]+@sha256:[a-f0-9]{64})$/\1/p' deploy/docker/Dockerfile)
case "$base" in
  ''|*'
'*)
    printf '%s\n' 'Dockerfile 须指定一个带摘要的精确 Node.js 镜像' >&2
    exit 1
    ;;
esac
expected=${base#node:}
expected=${expected%%-*}
actual=$(node --version)
printf '基础镜像 %s\nNode.js %s\n' "$base" "$actual"
if [ "$actual" != "v$expected" ]; then
  printf '镜像内 Node.js 版本应为 v%s\n' "$expected" >&2
  exit 1
fi

node --test --test-concurrency=1 \
  test/offline/deploy/release-runtime.cjs \
  test/offline/core/transport/http-transport.test.cjs \
  test/offline/core/transport/http-loopback.cjs
