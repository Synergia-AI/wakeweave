<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 用 Docker 安装

[English](install.en.md)

先安装 Python 3.9 或更新版本与 OpenSSL（验证发行版分离签名需要 `openssl`）。准备一台安装了 Docker Engine 和 Compose v2 插件的 Linux 服务器，或一台已启动 Docker Desktop 的 Mac。向导需要你的 Telegram bot token、Telegram 数字编号，以及至少一个 OpenAI 兼容 API 的地址和密钥。

桥的镜像使用 Node.js 26 和 Debian Trixie slim。HTTPS 反代使用 Caddy Alpine。镜像引用同时固定版本标签与摘要。

## 离线试用

在全新公开源码包根目录用 Node.js 24 或 26 安装示例档案。测试使用本机模拟的 Telegram 和模型站，无需 Docker、外网或凭据。

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
node apps/scripts/console/e2e-local.cjs
```

看到「主人发消息并收到模型回复」这一步通过即成功。环境禁止本机监听时，改用下列命令分别验证内存向导和合成私聊。它们不覆盖 TCP 通信。

```sh
node --test --test-concurrency=1 test/offline/console/e2e-fixtures.test.cjs test/public/engine-assembly.test.cjs
```

## 下载和验真

**仍用工作名或示例首页的候选包，请先按上文离线试用。** 等维护者确认正式名称、发布参数一致、首页有效且干净归档通过版本标签检查后，再使用下方发行入口。

请使用发行附件 **install.sh**。源码中的 `deploy/install/install.sh` 是未嵌入摘要的模板，`--dry-run` 成功只表示能打印计划。请先换掉示例标签和摘要，勿直接执行占位命令。

### 核对指定版本的发行附件

在公开源码根目录使用 Node.js 24 或 26 和已登录的 GitHub CLI（`gh`）。按提示输入已发布的标签，三个附件必须来自同一标签。三项来源证明和两个摘要全部通过后才会打印验真目录。

```sh
(
  set -e
  printf 'Release tag: '
  read -r TAG || exit 1
  case "$TAG" in
    v[0-9]*)
      case "$TAG" in *[!A-Za-z0-9._+-]*) echo 'Invalid release tag' >&2; exit 1 ;; esac ;;
    *) echo 'Invalid release tag' >&2; exit 1 ;;
  esac
  RELEASE_REPO=$(node -p 'new URL(require("./release/public/release.json").repositories.agent).pathname.slice(1)') || exit 1
  ASSET_DIR=$(mktemp -d "${TMPDIR:-/tmp}/release.XXXXXXXX") || exit 1
  trap 'rm -f "$ASSET_DIR/install.sh" "$ASSET_DIR/source.tar.gz" "$ASSET_DIR/SHA256SUMS"; rmdir "$ASSET_DIR"' 0
  gh release download "$TAG" --repo "$RELEASE_REPO" --dir "$ASSET_DIR" -p install.sh -p source.tar.gz -p SHA256SUMS || exit 1
  cd "$ASSET_DIR" || exit 1
  for asset in install.sh source.tar.gz SHA256SUMS; do
    gh attestation verify "$asset" --repo "$RELEASE_REPO" --source-ref "refs/tags/$TAG" --signer-workflow "$RELEASE_REPO/.github/workflows/release.yml" || exit 1
  done
  verified=$(python3 -I - <<'PYTHON'
import hashlib, pathlib, sys
expected = []
for name in ("install.sh", "source.tar.gz"):
    with open(name, "rb") as source:
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    expected.append(f"{digest.hexdigest()}  {name}\n")
if pathlib.Path("SHA256SUMS").read_bytes() != "".join(expected).encode("ascii"):
    sys.exit("Invalid SHA256SUMS or SHA-256 mismatch")
print("OK")
PYTHON
  ) || exit 1
  [ "$verified" = OK ] || exit 1
  trap - 0
  printf '%s\n' "$ASSET_DIR"
)
```

进入打印出的目录，用其中的安装器执行下方首装或升级。已验真可跳过下面两段下载示例。已有可信摘要时，在新建的空目录中任选下列一种下载方式。只有通过校验才会生成 `install.sh`。

下面的步骤安装最新发行版，脚本默认下载和它同一标签的源码包。

从可信来源获取该发行版的安装器 SHA-256，例如先[验证来源证明](#核对指定版本的发行附件)，再从 `SHA256SUMS` 读取。只复制 `install.sh` 那一行的 64 位十六进制摘要。Linux 和 macOS 都用 Python 3 核验。遇到任何错误就停止。

```sh
(
  install_sha256='paste-the-trusted-installer-sha256'
  hex=$(printf '%s' "$install_sha256" | LC_ALL=C tr -cd '0-9a-fA-F') || exit 1
  if [ "${#hex}" -ne 64 ] || [ "$hex" != "$install_sha256" ]; then
    echo "Expected 64 hex digits (SHA-256)" >&2
    exit 1
  fi
  installer=$(mktemp ./install.XXXXXXXX) || exit 1
  trap 'rm -f "$installer"' 0
  curl -fsSL --proto '=https' --proto-redir '=https' 'https://github.com/synergia-ai/wakeweave/releases/latest/download/install.sh' -o "$installer" || exit 1
  actual=$(python3 -I -c 'import hashlib, pathlib, sys
print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$installer") || exit 1
  expected=$(printf '%s' "$install_sha256" | LC_ALL=C tr A-F a-f) || exit 1
  [ "$actual" = "$expected" ] || { echo "SHA-256 mismatch" >&2; exit 1; }
  ln "$installer" ./install.sh
)
```

要装指定版本，把示例标签换成已发布的版本。使用该标签对应的可信安装器摘要。

```sh
(
  TAG=v1.2.3
  assets="https://github.com/synergia-ai/wakeweave/releases/download/$TAG"
  install_sha256='paste-the-trusted-installer-sha256'
  hex=$(printf '%s' "$install_sha256" | LC_ALL=C tr -cd '0-9a-fA-F') || exit 1
  if [ "${#hex}" -ne 64 ] || [ "$hex" != "$install_sha256" ]; then
    echo "Expected 64 hex digits (SHA-256)" >&2
    exit 1
  fi
  installer=$(mktemp ./install.XXXXXXXX) || exit 1
  trap 'rm -f "$installer"' 0
  curl -fsSL --proto '=https' --proto-redir '=https' "$assets/install.sh" -o "$installer" || exit 1
  actual=$(python3 -I -c 'import hashlib, pathlib, sys
print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$installer") || exit 1
  expected=$(printf '%s' "$install_sha256" | LC_ALL=C tr A-F a-f) || exit 1
  [ "$actual" = "$expected" ] || { echo "SHA-256 mismatch" >&2; exit 1; }
  ln "$installer" ./install.sh
)
```

自定义源码包时设置 `WAKEWEAVE_RELEASE_URL` 和可信的 `RELEASE_SHA256`。使用 Git 源码时设置 `WAKEWEAVE_GIT_URL` 和可信的完整 `GIT_COMMIT`。两种来源都设置时，仅当源码包下载失败且未启用 `--verify-attestation` 才会改用 Git。摘要、来源证明或签名校验失败都会停止安装。源码包根目录包含 `public-export.lock.json` 和 `deploy/docker/Dockerfile`。见[发布流程](../release.md)。

默认安装目录为 `~/wakeweave`。用 `sh ./install.sh --dir "/path/to/wakeweave"` 可改目录，传 `--help` 可查看用法，传 `--dry-run` 可在未安装 Docker 的机器上预览。下载公开包及构建镜像需要联网。Compose v2 需支持 `up -d --wait --wait-timeout 150`，安装器最多等待服务就绪 150 秒。

下载并验真成功后，首次安装只选下面一种运行方式。已有实例请看[升级和停止](#升级和停止)。

使用带版本标签的发行版安装器时，可在所选命令中加 `--verify-attestation`。安装器用 GitHub CLI 核对源码包的构建溯源，绑定本仓库、版本标签和发行工作流。

## 回环首次运行

```sh
sh ./install.sh
```

默认由宿主的 `127.0.0.1:8787` 提供控制台。在运行 Docker 的 Mac 上，直接打开 `http://127.0.0.1:8787`。远程 Linux 从你操作浏览器的电脑运行下面的命令，保留 SSH 会话，再打开同一地址。

```sh
ssh -N -L 8787:127.0.0.1:8787 user@server
```

## 域名首次运行

> 首版说明：这条带域名和 HTTPS 的安装路径已有离线测试，但还没有在真机上走过一遍。遇到问题请提 issue，默认的回环安装不受影响。

把域名的 DNS 记录指向 Docker 宿主，开放入站 TCP 80 和 443。按上面的步骤下载并校验安装脚本，再运行下面的命令启用 Caddy，让它申请证书并用 HTTPS 提供控制台。

```sh
sh ./install.sh --domain console.example.com
```

安装器打印访问地址。使用配置的 HTTPS 域名完成向导，该域名用于 Cookie 属性和写请求的 Origin 校验。Caddy 与控制台使用独立的 Compose 网络。安装前检查 `172.30.87.0/24` 是否与宿主网络重叠。安装和升级会从发行包重新复制 `compose.yaml`。如需自定义网络，在自建发行包的 Compose 模板里同步调整子网、动态分配网段、Caddy 地址和 `CONSOLE_TRUSTED_PROXY`，再重新生成公开快照和摘要。

在同一台机器上运行独立服务时，参考[同宿主部署](same-host.md)。

## 完成向导

1. 在控制台输入领取码并设置至少 12 字符的口令。领取码有效期 15 分钟。在交互终端运行时安装器会打印它。非交互安装请按提示从私有文件读取，自动化也可显式加 `--print-claim-code`。如果过期且尚未设口令，在安装目录运行 `docker compose restart app`。等领取页面恢复后，用 `docker compose exec -T app sh -c 'cat "$AGENT_DEPLOY_ROOT/console/setup-code"'` 读取 0600 文件中的新码。
2. 接入已有 bot 时，先停止旧轮询器并记下旧菜单。首次启动会处理 Telegram 仍保留的待收消息，提前发的消息也可能收到回复。保留原菜单只影响菜单同步。同步会覆盖默认、群聊和私聊范围的自定义命令菜单，完成向导前可选「保留原菜单，跳过同步」。从 BotFather 获取并输入 Telegram bot token 和你自己的数字编号。控制台验证机器人，主人编号以未验证状态保存。 可在 Telegram Desktop 的「设置 → 高级 → 导出 Telegram 数据」勾选个人信息，选择机器可读 JSON，在本地 `result.json` 查 `personal_information.user_id`。填写这个正整数，导出文件留在本机。
3. 在线路库添加上游地址和密钥并验证。若模型清单缺失、为空、无法读取或权限受限，按提示填写该站支持的模型，重新验证时会做单 token 探测。从验证通过的站点选择主链、群聊链和后台链。
4. 复制示例人格，填写称呼并激活副本。在 AGY 步点「下一步」，按向导完成安装。刷新状态页，等引擎运行且显示「Telegram 已开始收信」。首次长轮询成功后，桥会记录 `[telegram] 已开始收信`，空闲时可能要等 30 秒。如果尚未确认收信，约 30 秒后刷新状态页，仍未确认就查看最近的桥日志，无需重启。
5. 开始收信时可能还在处理积压，提前发的消息也可能收到回复。此时再用登记的账号发一条内容独特的新私聊，确认回复对应这条消息。

更多向导细节见[控制台指南](console.md)。也可以把[给自己 AI 的装机指南](../setup-with-ai.md)交给你的 AI，随它逐步完成。

记忆服务是可选的，默认不接。有自己的服务时，装好后再按[接入指南](connect-memory.md)接上。

### 迁移后游标或旧标记异常

启动时提示 `offset.txt` 缺失、不可读、格式异常或 `.drop-pending-done` 类型异常时，先保持停桥。

1. 停掉旧轮询器和自动拉起任务。Docker 在原安装目录沿用原项目和覆盖参数运行 `docker compose stop`。原生依次停桥、引擎和控制台。把新旧数据目录各完整备份一份，保留隐藏文件和权限，妥善保管副本。
2. 核对机器人和实际部署根。Docker 查看原数据卷挂载的 `/data`，原生查看 `AGENT_DEPLOY_ROOT`。确认迁移时包含隐藏文件。对照同一份备份中的下一个更新编号 `offset.txt`、普通文件 `.drop-pending-done`、收件账 `telegram-live.jsonl` 里的更新与投递回执，以及存在时的压缩边界文件 `telegram-live.jsonl.compact-floor.json`。
3. 先对照原件核实备份之后的更新和实际投递，再成套恢复一致的数据。无法确认是否发出时，保留原件，停在人工复核。不要清零游标、补造标记或盲目重发。恢复后只启动一个轮询器，等开始收信再发独特的新消息验收。

### 收不到首条私聊回复时

先在安装目录运行 `docker compose logs app`，查看最近一次启动和收信日志。getMe 失败时检查网络。401 或 404 时核对 `BOT_TOKEN`，从 BotFather 复制包括冒号和两侧内容的完整令牌。404 还要核对 Bot API 基址 `TELEGRAM_API_BASE` 及可能的 `CONSOLE_TELEGRAM_API_BASE` 覆盖。409 时停掉其他轮询器。Telegram 设置页只能改主人编号。

**Docker** 从应用卷的 **`/data` 目录**读取 **`.env`**（`$AGENT_DEPLOY_ROOT/.env`）中的令牌。宿主安装目录的 `.env` 管 Compose。应用运行时，用私密终端进入原安装目录，沿用原 Compose 参数，运行下方命令替换已有令牌行。提示出现后再粘贴令牌并回车，输入不回显。命令只检查格式，保留其他配置，写入成功后重启应用。

```sh
bash -c 'set +x; IFS= read -rs -p "BOT_TOKEN: " value && printf "%s" "$value"' |
docker compose exec -T app node -e '
  const fs = require("node:fs");
  const { writeText } = require("./services/console/server/files.cjs");
  const token = fs.readFileSync(0, "utf8");
  if (!/^\d+:[a-zA-Z0-9_-]+$/.test(token)) throw Error("Invalid BOT_TOKEN format");
  const file = require("node:path").join(process.env.AGENT_DEPLOY_ROOT, ".env");
  const before = fs.readFileSync(file, "utf8");
  const line = /^[^\S\r\n]*BOT_TOKEN[^\S\r\n]*=[^\r\n]*/gm;
  if (!line.test(before)) throw Error("Missing BOT_TOKEN line");
  writeText(file, before.replace(line, "BOT_TOKEN=" + token), { expected: before });
' && docker compose restart app
```

**原生部署** 用私密编辑器打开部署根的 `.env`（0600），替换 `BOT_TOKEN=` 行，值不加引号，再[按顺序重启引擎和桥](console.md#启动原生引擎和桥)。两种部署都要留意后读的 `.env.openrouter` 中有无同名覆盖。别把凭据打印到终端或日志。

等引擎运行并看到新的 `[telegram] 已开始收信`。仍无回复时核对模型线路，在「Telegram 设置」核对发送账号的数字编号。改过编号后，Docker 在「状态 → 重启引擎」确认重载，原生按上面的顺序重启两个进程。恢复收信后用该账号发一条内容独特的新私聊，确认回复对应这条消息。

## 在群里验收

在 BotFather 的 `/setjoingroups` 允许加入群。需要接收普通群消息时，在 `/setprivacy` 关闭隐私模式。如果机器人已经在群里，移出后重新加入以应用更改。把机器人加入测试群，用刚在向导登记的主人账号在群里发 `/agent_on@YourBot`（换成实际用户名），等它确认。要启用安静模式，让它只在被点名、被 @ 或有人回复它的消息时回应，发 `/agent_quiet@YourBot`。在群里发一条带机器人 @用户名的问题，确认回复出现在同一个群。完成向导时会保存当前控制台语言，示例人格的群设置确认和拒绝回执会使用它。之后可在「状态」保存语言，再重启桥以应用。

在主仓部署目录查看刚才测试时段的模型请求。按时间找到该轮的 `attempts`，查看 `outcome=accepted` 的请求及其 `station`、`model` 和 `callKind`。配置了群首选时，`candidate` 对应首选尝试，`group-fallback` 对应群备用，`group-main-fallback` 或 `group-main-cooldown` 表示走主链。先失败再成功时，以实际成功的模型为准。

```sh
docker compose logs --since 10m app | grep -F '[provider-timeline]'
```

## 启用并验收主动心跳

**开启前请注意**，闹钟回合的主人私信送达后，若 5 分钟内没有符合条件的回复，可能开始持续跟进，夜间也会发生。间隔分阶段为 5、15、30、60 分钟，实际执行取决于就绪条件。发一条新的私聊回复即可结束跟进。取消待响闹钟的工具无法停止已响的闹钟。见[回复条件和计时](modules/heartbeat.md#闹钟跟进)。

新安装的 `heartbeatEnabled` 为 `false`。私聊验收后，从主仓部署目录运行下列命令。它保留已有配置，准备引擎可写的日记目录并重启容器，让桥和引擎都读到新设置。主人私聊目标取 `privateUserIds` 的第一项。

```sh
docker compose exec -T app node <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const { createConfigJsonStore } = require('./core/config/config-json-store.js');
const root = process.env.AGENT_DEPLOY_ROOT;
createConfigJsonStore(path.join(root, 'config.json')).update(config => {
  if (!config.privateUserIds?.length) throw Error('Complete Telegram setup first');
  config.diaryDir ||= path.join(root, 'diary');
  fs.mkdirSync(config.diaryDir, { recursive: true, mode: 0o700 });
  config.heartbeatEnabled = true;
});
JS
docker compose restart app
```

保持服务运行，等一次自主回合选择向主人私聊发信。调度受活动和回合决定影响，没有固定的首次发信时间。在 Telegram 查看这条主动消息；需要核对回执时，在部署卷的 `.heartbeat/events.*.jsonl` 找到 `publication_commit` 中 `source=heartbeat`、`chatRef=owner_dm` 的 intent，再按同一 `effectId` 找 `publication_result` 或 `publication_reconcile` 的 `status=acked` 和 `receipt.messageIds`。仅有回合记录表示调度已运行。启动失败时先核对主人编号和容器内日记目录的写权限。

**恢复关闭**时，把部署根 `config.json` 中的 `heartbeatEnabled` 改回 `false`。Docker 可仅将上方命令里的 `config.heartbeatEnabled = true;` 换成 `config.heartbeatEnabled = false;` 后重跑整段。原生部署改完后重启引擎和桥。关闭会暂停调度并保留账本。要结束正在进行的跟进，请先回复。

## 升级和停止

若 Compose 报端口冲突，检查宿主映射 `127.0.0.1:8787`，HTTPS 还要检查 80 和 443。释放冲突端口。若已写出 `.env` 和 `compose.yaml`，在原安装目录按安装器打印的 Compose 命令重试，保留原参数。重复首装会遇到已有项目。首次安装重试成功后，在原目录按提示读取当前领取码，打开原控制台地址并按向导第 1 步设口令。仅在领取码过期且未设口令时重启应用。

### 升级前先备份

在原安装目录运行。应用会停一小会儿，打包完自动恢复。备份里有 bot 令牌、模型密钥和聊天记录，请放在只有你能读的地方。

```sh
(
  set -e
  umask 077
  backup="data-$(date +%Y%m%d-%H%M%S).tar.gz"
  docker compose stop app
  trap 'docker compose start app' 0
  docker compose run --rm --no-deps -T app tar -C /data -czf - . > "$backup"
  tar -tzf "$backup" > /dev/null
  printf '%s\n' "$backup"
)
```

看到打印出的文件名才算备份成功。安装目录里的 `.env`、`compose.yaml` 和你自己加的覆盖文件也另存一份。

### 升级

升级会重写宿主 `.env`、Compose 文件和 Caddyfile，可能清理上一版源码目录。项目名和域名等受管理配置会沿用，额外键和本地修改请另存。应用数据在命名卷里。升级预览不会核实安装目录。

远程监听的原生控制台另有一项[升级检查](console.md#启动与首次领取)，需要核对 `publicOrigin` 与浏览器实际使用的协议、主机和端口。

只执行[下载和验真](install.md#核对指定版本的发行附件)，跳过 README 中的两段首装命令。进入验真目录，给安装器加 `--upgrade` 运行。如果首次安装用了 `--dir`，升级也传同一个目录。保留原目录的 `.env` 和 `source-path`。

```sh
sh ./install.sh --upgrade
```

升级保留自备记忆服务的配置。切换服务或停用时见[接入指南](connect-memory.md)。

升级重建镜像并重启服务，沿用原 Compose 项目、域名和数据卷。Telegram 设置、线路、口令、人格和历史位于 Docker 命名卷 `<Compose 项目名>_data`，挂载在容器 `/data`。项目名记录在安装目录的 `.env`。启用 HTTPS 时，证书使用独立的命名卷。

安装器在解包和构建前校验发布包摘要。未配置公钥时，日志会明确提示分离签名未验证。使用 Git 来源时只核对指定的提交，安装器会分别说明没有验证归档摘要、构建溯源和分离签名。构建、启动和查询都使用安装目录记录的 Compose 项目名。应用容器的监督入口只传递子进程需要的环境变量。使用向导配置 Telegram 和线路凭据。手工维护的内置线路凭据放在容器部署根的 `.env.openrouter`，进程按现有部署规则读取。

公开档案默认只记录脱敏的上游错误投影。需要排查聊天 4xx 时，可在应用进程环境显式设置 `AGENT_DUMP_400_DIR`。诊断写在该目录的 `provider-rejections` 下，文件权限为 0600，写前移除已知秘密，每条最多 64 KiB，合计最多 1 MiB。满时跳过新条目，运行中每分钟清理超过 24 小时的条目。

### 收件账迁移与退版

新安装从空账开始。升级前按上文备份，给临时文件留出同盘再写一份账的空间。桥启动检查时自动把超过 256 KiB 的旧心跳发信快照分块压缩，保留全部回执和查重记录。账本大小不等于内存占用。压缩只需分批处理正文，索引仍随事件数增长。Docker 可用 `docker compose exec -T app sh -c 'wc -c "$AGENT_DEPLOY_ROOT/telegram-live.jsonl"'` 查看字节数，用 `docker stats --no-stream` 看容器总内存，在 `docker compose logs app` 搜索 `[spool]`。上次压缩失败或中断时先查磁盘余量和错误码。桥在 30 分钟后下一次压缩检查时重试，期间可继续追加。

**退回不支持分块的旧版前，先停写并备份最新数据卷。** 保持停写，检查账本是否含 `heartbeat-publication-block` 记录。若有，在新版源码根运行以下命令。将 `INBOX` 设为最新账本的绝对路径，目标文件必须尚不存在。使用 Docker 时，在原安装目录执行第二段命令。

```sh
node apps/scripts/cutover/inbox-v1.cjs "$INBOX" "$INBOX.v1-new"
```

Docker

```sh
docker compose stop app
docker compose run --rm --no-deps -T app sh -c 'inbox="$AGENT_DEPLOY_ROOT/telegram-live.jsonl"; node apps/scripts/cutover/inbox-v1.cjs "$inbox" "$inbox.v1-new"'
```

工具只生成旧格式副本。用旧版离线读取副本，核对发信链尾、已确认和未决记录，保留最新 `offset.txt`、`.drop-pending-done` 和配套状态。确认属主和 0600 权限后，在同一文件系统原子替换账本，再启动旧版。展开会增大文件，旧版可能再次压缩并耗尽内存，先在副本上验证重启。转换报错、进度对不上或投递不确定时保留原件，暂停退版并人工核对。升级后有新收发时，直接恢复旧备份会丢进度或造成重发。

### 升级失败或想退回旧版

下载、验真或构建失败时，安装器会停下并说明原因。旧服务照常运行，原安装目录不变。修好原因后重跑同一条命令。

构建成功但新版没能启动时，先按安装器打印的命令重试，再看 `docker compose logs app`。要退回旧版，先完成上面的[收件账检查](#收件账迁移与退版)，再按下面的顺序做。

1. 按[核对指定版本的发行附件](#核对指定版本的发行附件)下载并验真**旧版**的三件附件。
2. 用旧版的 `install.sh` 加 `--upgrade` 运行，首次安装用过 `--dir` 时传同一个目录。数据卷保留。
3. 旧版读不了新数据或数据异常时，只有确认备份后没有新增收发、状态或游标变化，才可用升级前的备份覆盖数据卷。把文件名换成你的备份。

```sh
(
  set -e
  backup=data-YYYYMMDD-HHMMSS.tar.gz
  tar -tzf "$backup" > /dev/null
  docker compose stop app
  docker compose run --rm --no-deps -T app sh -c 'find /data -mindepth 1 -delete && tar -C /data -xzf -' < "$backup"
  docker compose start app
)
```

恢复会清空数据卷再写回备份。备份之后的聊天记录和设置会丢，已经发到 Telegram 的消息不会撤回。恢复后先确认 Telegram 已开始收信，再发一条新私聊。

### 升级日志说明

- `跨机协调启动检查失败：COORD_UNAVAILABLE`、`[flow-ack] 恢复失败` 和 `[migrate] 通知仍待恢复` 在每次启动时都可能出现。它们只和多台机器、多个 bot 之间的协调服务有关。只跑一个 bot 时没有这项服务，私聊和普通群聊不受影响，可以忽略。

- `[engine-checkpoint] 缺少首次换版种子；请求现存事件` 表示桥发现已有引擎事件，但没有通知检查点，于是重新请求仍保留的事件。普通 Docker 升级无需准备维护者种子，保持服务运行，等它补收。如果某条通知疑似漏发或重复，先在 `docker compose logs app` 按事件编号找 `delivery=confirmed`，再核对数据卷 `.agent-notification-checkpoint.json` 中相应的回执或待发条目和 Telegram 聊天。
- `[memory-worker] 文件中继临时票据对账未完成` 表示 worker 启动时没能把中继暂存票据和队列任务逐一核对。普通升级时只要后续任务还在完成，就让 worker 继续跑，等对应的卡片生成。如果卡片一直未出现或日志反复出现，按任务编号检查 worker 队列的 `done` 或 `failed` 回执，再到 `docker compose logs app` 查看报出的错误码，然后决定是否重试。

### 卸载

**只停用，保留数据**时，进入安装目录运行 `docker compose --profile https down`。容器和网络会移除，数据卷保留。保留安装目录，以后用 `docker compose up -d --wait` 就能原样启动。

**彻底删除**前先[备份](#升级前先备份)。下面这条命令会删掉本项目的容器、镜像和数据卷，聊天记录、卡片、密钥和证书都不能恢复。

```sh
docker compose --profile https down -v --rmi all
```

然后手动删除安装目录。不再用这个 bot 时，在 BotFather 用 `/revoke` 作废令牌，或用 `/deletebot` 删除它，再到模型站点停用对应的密钥。装过 AGY 帮手时，在宿主停用对应的 systemd 单元。

原生部署见[停机、换包和退役](console.md#原生停机换包和退役)。

### 暂停、恢复与保卷重建

在原安装目录按需选**一行**，依次对应暂停、恢复、保卷卸载、用原卷重建。保留原项目和文件。备份、恢复和卸载命令也一样。用过覆盖文件时，在 `docker compose` 后沿用 `--env-file .env -f compose.yaml`，再按原顺序追加已用的 `-f compose.agy.yaml`、`--env-file .env.memory -f compose.memory.yaml`。想保留数据就不要加 `-v`。

```sh
docker compose stop
docker compose start
docker compose --profile https down
docker compose up -d --wait
```

HTTPS 部署选用下列对应行。

```sh
docker compose --profile https stop
docker compose --profile https start
docker compose --profile https down
docker compose --profile https up -d --wait
```
