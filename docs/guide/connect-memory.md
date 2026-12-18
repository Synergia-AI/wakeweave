<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 可选接入自己的记忆服务

[English](connect-memory.en.md)

公开示例档案默认使用本地记忆。私聊中的本人回合和本机终端会按关键词查询日卡、周卡、月卡和折叠日志，每类最多查最近 24 份文件，每份只读末尾 64 KiB，每轮最多返回 5 条摘录。摘录取自这些文件尾部的匹配行，较早的内容可能超出扫描范围。

默认无需配置。控制台「状态」显示「未接记忆库」。桥只发布客户端接口，见[中英文契约](../../contracts/memory-service/README.md)和[请求响应样例](../../contracts/memory-service/examples.json)。

## HTTP

先在自己的服务实现搜索、全文读取和写入。把下面的片段保存为部署者可读的 memory-connection.json，换成桥能访问的地址。地址可含路径前缀，不含凭据、查询或片段。需要鉴权时，在 memoryService 中增加 token 字符串，服务按 Bearer 凭据识别调用者。导入会替换整份连接设置，省略 token 会清除原凭据。

```json
{"memoryService":{"type":"http","baseUrl":"https://memory.example.invalid/v1"}}
```

原生部署在源码根运行下方命令，AGENT_DEPLOY_ROOT 指向已有 config.json 的部署目录。导入成功后按原部署方式重启引擎。

```sh
node apps/scripts/memory/connect-memory.cjs < memory-connection.json
```

## Docker

服务已能从 app 访问时，在安装目录用 docker compose exec -T app 运行容器内的导入命令，再重启 app。若服务在另一条 Docker 网络，把片段放在安装目录，将 MEMORY_PROJECT_default 换成已有的外部网络名，按下方步骤保留控制台与已有 AGY 网络。升级会沿用覆盖文件。

```sh
(
  set -e
  set -- --env-file .env -f compose.yaml
  if [ -f compose.agy.yaml ]; then set -- "$@" -f compose.agy.yaml; fi
  docker compose "$@" exec -T app \
    node /app/apps/scripts/memory/connect-memory.cjs < memory-connection.json || exit "$?"
  cp "$(cat source-path)/deploy/docker/compose.memory.yaml" ./compose.memory.yaml
  (umask 077; printf 'WAKEWEAVE_MEMORY_NETWORK=%s\n' 'MEMORY_PROJECT_default' > .env.memory)
  set -- "$@" --env-file .env.memory -f compose.memory.yaml
  docker compose "$@" up -d --force-recreate --wait app
)
```

## 检查和停用

在控制台「状态」核对连接。连通只表示搜索接口可达，未提供状态字段时写能力未知。用合成文本调用 hub_remember，确认 stored 后通过 hub_search 和 hub_get 核对编号及内容。未能确定结果时先检索，避免重发。群服务须回显当前群，私聊内容不可返回给群。HTTP 模式用外部召回替代本地摘录，桥继续维护本地历史、日卡、周卡和折叠。

停用时用下面的片段重新导入并重启。导入 none 会一并清掉保存的地址和凭据。

```json
{"memoryService":{"type":"none"}}
```
