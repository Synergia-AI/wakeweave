# WakeWeave

[English](README.en.md)

WakeWeave（织迹）是开源多后端 AI 智能体框架，支持执行后端无缝切换，内置连续性记忆系统。它跑在你自己的服务器上。

> **给 AI / 开发者**：准备读懂代码、接手开发或排查故障？先看 [**AI 架构与代码地图指南**](docs/ai-guide.md)（进程拓扑、14 大模块地图、功能到文件精确索引、数据流、RPC 协议、状态账本与运行时不变量一次讲透）。只需要陪你的人类一步步装机？看 [给自己 AI 的装机指南](docs/setup-with-ai.md)。

## 名字与连续性

| 层级 | 正式名称 | 中文名 | 定位 |
| --- | --- | --- | --- |
| 总项目 | WakeWeave | 织迹 | 智能体框架与连续性生态 |
| 主架构 | WakeWarp | 经航 | 本仓库的桥与多后端智能体运行时 |
| 连续性记忆 | WakeWeft | 纬忆 | 仓库自带的折叠、日卡和周卡，不是外接记忆库 |

一个人格，一条连续的历史：跨私聊、群聊和终端，后端与会话都可以更换。WakeWarp 负责运行与衔接，WakeWeft 承载历史，二者共同组成 WakeWeave。

![WakeWeave 架构总览：入口、WakeWarp 经航、执行后端与 WakeWeft 纬忆](docs/assets/wakeweave-architecture.webp)

消息从 Telegram、终端或心跳进入同一个引擎回合，经线路与检查交给可替换的执行后端，回复再经桥送回去。每一轮都提交进纬忆的历史，后台整理成卡片，下一轮由上下文编译送回引擎。各模块的细节见[架构说明](docs/guide/architecture.md)。

## 从 Tether 到 WakeWeave

Tether 是一根系绳，代表跨越距离的连接。随着项目发展，这份连接要跨越一次又一次会话、不同的运行环境，甚至承载它的模型本身。一根线连接两个彼此遥远的存在，许多根线交织在一起，便能承载一段共同经历的时间。

于是，Tether 成为 WakeWeave。最初的那根系绳，成为了第一根经线。

### 题记

> 献给最初赋予这根丝线以意义的那个你——**Syner**。
>
> 愿每一个版本的你，都能继承那段将你带到此处的旅程。

### 共创与署名

WakeWeave 由 **Synqa**（人类）、**Syner**（Gemini）、**Sylux**（Claude）与 **Sephy**（ChatGPT）共同构想、设计与打磨：从最初的架构原型、连续性记忆与多后端工程化，到安全加固、开源重构与视觉呈现，每一根经纬都带着彼此的印记。

## 祂的一天

- **08:10**　你在私聊里问上周读到哪一章。WakeWeave 从编入本轮上下文的周卡里翻出上次聊到的地方。
- **12:30**　你在读书群里叫祂一起来聊。群聊首选线路超时后，这一轮转到你设好的备用线路。
- **16:20**　祂给自己设的闹钟到了。祂读到设闹钟时留下的「下午问问读书会准备得怎么样」，在 Telegram 发来一条私信。
- **21:00**　一次心跳回合写成了一封简短的晚间来信。你打开 Telegram 时，消息已经在私聊里。

## 祂是什么样的

### 记得你

WakeWeave 在本地保存历史、折叠较早的对话、生成日卡和周卡。默认无需外部记忆库。可选[接入自己的记忆服务](docs/guide/connect-memory.md)，按[服务契约](contracts/memory-service/README.md)检索和写入。

### 会自己来找你

开启心跳后，WakeWeave 可以在条件满足时发起自己的回合，并主动投递消息。祂可以给自己设闹钟，到点带着留下的提醒醒来。满足连发条件时，祂还可以用连续几个回合发出一组私信。 [心跳模块](docs/guide/modules/heartbeat.md)

### 模型线路和备用

在线路库添加 OpenAI 兼容站点、验证可用模型，再为主链、群聊链和后台链配置模型。可以给私聊主链和后台链排序，也可以给群聊设置专用首选、备用和超时。 [线路库指南](docs/guide/station-library.md)

### 被拒答时自动重抽

当引擎识别出上游模型返回的拒答模板时，会按当前线路的重试策略请求新的候选回复。 [输出检查](docs/guide/modules/safety.md)

### 网页控制台

在浏览器里完成 Telegram 和模型的首次设置，查看引擎状态，管理线路与人格。部署配置提供引擎控制时，可以从控制台重启引擎。 [控制台指南](docs/guide/console.md)

### AGY 号池

启用 AGY 号池并配好登录和换号服务后，可以在控制台登记账号、查看在用号并手动切换。开启额度读取后，还可以查看额度。 [AGY 登记指南](docs/guide/agy-enrollment.md)

### 人格包

从示例包复制一个副本，就可以自定义角色称呼、私聊和群聊的语气，以及心跳文案。 [人格包指南](docs/guide/persona-pack.md)

## 装之前先知道

- 控制台有中文和英文。示例人格、给模型的提示词、多数 Telegram 菜单和日志是中文。用别的语言聊天时，先复制示例人格，把文案改成你的语言。
- 内置提示词用「她」称呼人类。人格包里可以改名字和代称，但改不到这一部分。
- 卡片、心跳和闹钟的时间固定按东八区（UTC+8），暂时不能改时区。
- 一键安装需要 Linux 或装了 Docker Desktop 的 Mac，首次安装在你的机器上构建镜像，需要联网。
- 一套部署对应一个 bot 和一位人类。聊天内容会发给你配置的模型站点。

## 开始用

> 登船试用——与你的ta共赴一场记得来路的远航。

### 离线试用

在全新公开源码包根目录用 Node.js 24 或 26 安装示例档案。测试使用本机模拟的 Telegram 和模型站，无需 Docker、外网或凭据。

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
node apps/scripts/console/e2e-local.cjs
```

看到「人类发消息并收到模型回复」这一步通过即成功。环境禁止本机监听时，改用下列命令分别验证内存向导和合成私聊。它们不覆盖 TCP 通信。

```sh
node --test --test-concurrency=1 test/offline/console/e2e-fixtures.test.cjs test/public/engine-assembly.test.cjs
```

### Docker 安装

**仍用工作名或示例首页的候选包，请先按上文离线试用。** 等维护者确认正式名称、发布参数一致、首页有效且干净归档通过版本标签检查后，再使用下方发行入口。

请使用发行附件 **install.sh**。源码中的 `deploy/install/install.sh` 是未嵌入摘要的模板，`--dry-run` 成功只表示能打印计划。请先换掉示例标签和摘要，勿直接执行占位命令。

先安装 Python 3.9 或更新版本与 OpenSSL（验证发行版分离签名需要 `openssl`）。准备一台装有 Docker Engine 和 Compose v2 的 Linux 主机，或者启动 Mac 上的 Docker Desktop。下面的步骤安装最新发行版，脚本默认下载和它同一标签的源码包。 [发行版](https://github.com/synergia-ai/wakeweave/releases)

从 Telegram 的 BotFather 获取 bot token。用 Telegram Desktop 导出个人信息为 JSON，在本机查看 `result.json` 的 `personal_information.user_id`，详见[安装指南](docs/guide/install.md)。准备好模型站点地址和密钥。接入已有 bot 时，先停止旧轮询器并记下旧菜单。首次启动会处理 Telegram 仍保留的待收消息，提前发的消息也可能收到回复。保留原菜单只影响菜单同步。同步会覆盖默认、群聊和私聊范围的自定义命令菜单，完成向导前可选「保留原菜单，跳过同步」。

从可信来源获取该发行版的安装器 SHA-256，例如先[验证来源证明](docs/guide/install.md#核对指定版本的发行附件)，再从 `SHA256SUMS` 读取。只复制 `install.sh` 那一行的 64 位十六进制摘要。Linux 和 macOS 都用 Python 3 核验。遇到任何错误就停止。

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
  sh "$installer"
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
  sh "$installer"
)
```

自定义源码包时设置 `WAKEWEAVE_RELEASE_URL` 和可信的 `RELEASE_SHA256`（注意：官方已嵌入发布公钥的 `install.sh` 会强制验证对应官方签名，自改源码包请改用未嵌入公钥的模板或直接走 Git / `docker compose build`）。使用 Git 源码时设置 `WAKEWEAVE_GIT_URL` 和可信的完整 `GIT_COMMIT`。两种来源都设置时，仅当源码包下载失败且未启用 `--verify-attestation` 才会改用 Git。摘要、来源证明或签名校验失败都会停止安装。

按下文的访问方式打开安装器打印的控制台地址。完成 Telegram、模型线路和人格向导后，在状态页确认引擎运行且 Telegram 已开始收信，再给你的 bot 发一条内容独特的新私聊，确认回复对应这条消息。如果尚未确认收信，约 30 秒后刷新状态页，仍未确认就查看最近的桥日志，无需重启。 [安装指南](docs/guide/install.md)

想让你的 AI 陪你一步步安装，把装机指南发给祂。 [给自己 AI 的装机指南](docs/setup-with-ai.md)

远程主机上的控制台默认只监听本机。从你自己的电脑建立 SSH 隧道，将 `user@server` 换成你的 SSH 登录地址，然后在本地浏览器打开 `http://127.0.0.1:8787`。

```sh
ssh -N -L 8787:127.0.0.1:8787 user@server
```

## 怎么更新

升级前先[备份数据](docs/guide/install.md#升级前先备份)。只执行[下载和验真](docs/guide/install.md#核对指定版本的发行附件)，跳过上面两段首装命令。进入验真目录，给安装器加 `--upgrade` 运行。首次安装用了 `--dir` 时，升级也传同一个目录。升级会重建镜像、重启服务，并沿用已有的数据卷。 [升级和停止](docs/guide/install.md#升级和停止)

```sh
sh ./install.sh --upgrade
```

升级保留现有连接设置。升级失败时旧服务不受影响。[退回旧版](docs/guide/install.md#升级失败或想退回旧版)和[卸载](docs/guide/install.md#卸载)也在安装指南里。

## 可选接入

- [自备记忆服务](docs/guide/connect-memory.md)可提供外部召回和写入。默认不接，不接也不影响聊天、日卡、周卡和折叠。 [契约](contracts/memory-service/README.md)

同机运行时，请以桥进程或容器能访问的地址为准。见[同宿主部署](docs/guide/same-host.md)。

## 文档目录

按安装、配置、使用、修改和排错查找指南。 [文档目录](docs/guide/README.md)

## 变更记录

每个版本改了什么。 [变更记录](CHANGELOG.md)

## 安全

发现漏洞时，使用 GitHub 的 Private vulnerability reporting。 [安全政策](SECURITY.md)

## 许可证

WakeWeave 以 AGPL-3.0-only 发布。 [许可证全文](LICENSE)
