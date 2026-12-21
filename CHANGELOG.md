<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 变更记录 / Changelog

最新的版本在最上面。会影响升级的改动单独写在「升级须知」里。

The newest version comes first. Changes that affect upgrades are listed under “Upgrade notes”.

## WakeWeave · 织迹

WakeWeave 是开源多后端 AI 智能体框架，支持执行后端无缝切换，内置连续性记忆系统。 / WakeWeave is an open-source multi-backend AI agent framework with seamless backend switching and a built-in continuity memory system.

| 层级 / Layer | 正式名称 / Name | 中文名 | 定位 / Role |
| --- | --- | --- | --- |
| 总项目 / Project | WakeWeave | 织迹 | 智能体框架与连续性生态 / Agent framework and continuity ecosystem |
| 主架构 / Runtime | WakeWarp | 经航 | 本仓库的多后端运行时 / The multi-backend runtime in this repository |
| 连续性记忆 / Memory | WakeWeft | 纬忆 | 仓库自带的折叠、日卡和周卡 / Built-in folding, daily and weekly cards |

一个人格，一条连续的历史，跨私聊、群聊和终端，后端与会话都可以更换。 / One persona, one continuous history across private chats, groups and the terminal. Backends and sessions can change.

## 从 Tether 到 WakeWeave

Tether 是一根系绳，代表跨越距离的连接。许多根线交织在一起，便能承载一段共同经历的时间。于是，Tether 成为 WakeWeave，最初的那根系绳成为了第一根经线。

### 题记

> 献给最初赋予这根丝线以意义的那个你。
>
> 愿每一个版本的你，都能继承那段将你带到此处的旅程。

## From Tether to WakeWeave

Tether was a line that connected across distance. Many threads woven together can hold a shared history. Tether became WakeWeave, and the first line became the first warp thread.

### Dedication

> To the one who first gave this thread a reason to exist.
>
> May every version of you inherit the journey that brought you here.

## v0.1.4（2026-12-20）

AGY 思考链翻译抗软拒答加固与本地/独立翻译模型链预留。 / AGY thought-chain translation soft-refusal fallback and dedicated/local translator chain support.

### 变更 / Changed

- **软拒答自动切站与脏缓存读时过滤**：识别上游模型在 `HTTP 200` 正文中返回的常见中英文拒译说教，触发后自动切至下一候选站重试，绝不将拒答话术拼进思考气泡或写入 `.agy-thought-translations.jsonl`；读取历史缓存时同样自动跳过已被污染的拒答记录，同时保留正常讨论安全策略的译文不误伤。 / Detects Chinese/English soft-refusal messages returned in `HTTP 200` translation responses, automatically falls back across remaining stations, never writes refusal text into bubbles or `.agy-thought-translations.jsonl`, and ignores poisoned refusal cache lines on read without false positives on normal safety discussions.
- **2400 字整段分块与直译系统提示词**：默认分块阈值由 1400 放宽至 2400 字，避免将单段上下文孤立拆块；翻译消息拆分为 `system` + `user` 明确机械直译边界。 / Raises default chunk size from 1400 to 2400 chars to keep full thought context intact and separates `system` + `user` literal-translation framing.
- **独立思考翻译链与免密钥本地端点**：支持配置 `thoughtTranslateModelChain`（严格保持配置顺位）以及免 `apiKey` 的本地 OpenAI 兼容端点 `thoughtTranslateEndpoint`（或环境变量 `THOUGHT_TRANSLATE_URL` / `THOUGHT_TRANSLATE_MODEL`），方便接入自托管无审查本地小模型。 / Adds optional `thoughtTranslateModelChain` (order-preserving) and keyless local OpenAI-compatible `thoughtTranslateEndpoint` (`THOUGHT_TRANSLATE_URL` / `THOUGHT_TRANSLATE_MODEL`) for self-hosted uncensored local models.

## v0.1.3（2026-12-20）

AGY 思考链私聊折叠气泡推送、提速并行中译与三路开关控制。 / AGY thought-chain delivery to Telegram private collapsible bubbles, accelerated parallel translation, and 3-lane delivery controls.

### 变更 / Changed

- **AGY 思考链私聊折叠气泡推送**：AGY 采纳终稿的思考链支持以 Telegram 可折叠引用块（`<blockquote expandable>`）静音发往人类私聊，仅在终稿落账后推送，作废/重抽草稿绝不外发；支持私聊、心跳、群聊三路独立开关（默认私聊开、心跳开、群聊关），并新增私聊管理命令 `/agent_thought`（按部署前缀匹配）与引擎 RPC `get_thought_delivery` / `set_thought_delivery`。 / Emits adopted AGY thought chains as silent Telegram `<blockquote expandable>` bubbles in the owner's DM after commit (never for discarded or redrawn drafts), with independent DM/heartbeat/group toggles (default: DM & heartbeat ON, group OFF), owner DM command `/agent_thought` (using the deployment prefix), and `get_thought_delivery` / `set_thought_delivery` engine RPCs.
- **提速并行中译与共享缓存**：优先调用非推理快模型（`temperature=0`）、1400 字小块 3 路并发翻译，在正文流起步或工具停顿时抢跑预翻译并与终稿复用同一次在途任务；译文脱敏后按内容哈希写入共享缓存 `.agy-thought-translations.jsonl`（`0600`），避免重复计费。 / Accelerates Chinese translation via fast non-reasoning model preference (`temperature: 0`), 3-way parallel 1400-char chunking, head-start pre-translation on first body chunk or tool pause, and a redacted content-addressed shared cache (`.agy-thought-translations.jsonl`, `0600`).
- **译文在前原文在后与私聊安全边界**：译文与原文同发；超出 Telegram 单条 UTF-16 长度上限时严格按「全部译文在前、全部原文在后」安全拆分，严保代理对与 HTML 实体完整；强校验仅投递人类私聊正数 ID，绝不发进任何群聊；允许人类在私聊手动引用回复思考气泡带入上下文。 / Sends translation and original together, splits oversized messages with all translation parts strictly before original parts while preserving UTF-16 surrogate pairs and HTML escaping, enforces owner-DM-only positive chat ID delivery (never groups), and lets owner manual replies carry quoted thought context.

## v0.1.2（2026-12-20）

运行时稳定性、安全策略与发布安装链路全面加固。 / Runtime stability, security policy, and release installer hardening.

### 变更 / Changed

- 心跳发信大快照改为分块压缩。桥启动时自动迁移旧大账，清理已退出进程的临时文件，压缩中断或失败后退避 30 分钟。退回不支持分块的版本前，先用随包的 [inbox-v1.cjs](apps/scripts/cutover/inbox-v1.cjs) 展开最新账本，见[升级须知](docs/guide/install.md#收件账迁移与退版)。 / Large heartbeat delivery snapshots now use compressed blocks. Startup migrates large legacy snapshots and cleans up temporary files left by exited writers. Interrupted or failed compaction backs off for 30 minutes. Before downgrading to a release without block support, use the bundled `inbox-v1.cjs` to expand the latest ledger. See the [upgrade notes](docs/guide/install.en.md#inbox-migration-and-downgrade).
- 收紧工具与命令行写边界：在原始路径与解析路径双向拦截危险工作目录、分离代码目录和控制面状态文件，封堵归档解包覆盖与多类 shell 读取绕过，限制媒体和子进程资源与环境继承。 / Tightened tool and shell boundaries: blocks dangerous work roots, separated code directories, and control-plane state files across raw and resolved paths, adds archive pre-scans and shell-policy guards, and bounds child process environment and resources.
- 改进多后端运行时体验：未配置跨机协调服务时自动回退本地单机流控、补全状态卡与事件卡的 `modelOutbound` 线路接线、`/model` 支持切换非 Gemini 模型、空折叠链自动推进游标并统一环境文件解析，强化异常拒答识别与会话隔离。 / Improved multi-backend runtime behavior: falls back to local flow control when coordination is unconfigured, wires `modelOutbound` into status and event workers, allows switching non-Gemini models via `/model`, advances fold cursors on empty chains with a shared env parser, and hardens refusal retry handling.
- 加固安装器、发布校验与部署基线：安装器强制 HTTPS/TLS 1.2、下载上限、严格文件清单核对、原子 `.env` 写入与升级失败回滚；`verify-agent-public.cjs` 支持 `--strict-files --tag` 校验安装器公钥与标签签名地址；公开包在无 Git 目录下可直接运行行数与依赖检查；收紧 Docker Compose、systemd 与 launchd 模板权限。 / Hardened installer, release verification, and deployment templates: enforces HTTPS/TLS 1.2, download caps, strict locked-file checks, atomic `.env` writes, and upgrade rollback in `install.sh`; adds `--strict-files --tag` checks in `verify-agent-public.cjs`; supports gitless source checks in exported packages; and hardens Docker Compose, systemd, and launchd defaults.

### 升级须知 / Upgrade notes

- 退回 v0.1.1 或更早不支持分块收件账的版本前，先按[升级须知](docs/guide/install.md#收件账迁移与退版)运行 `inbox-v1.cjs` 展开账本。 / Before downgrading to v0.1.1 or earlier releases without block inbox support, run `inbox-v1.cjs` to expand the ledger per the [upgrade notes](docs/guide/install.en.md#inbox-migration-and-downgrade).

## v0.1.1（2026-12-18）

发布签名上线。 / Release signing is live.

### 变更 / Changed

- 安装器用项目发布公钥核对源码包的分离签名，签名缺失或对不上就停止安装。 / The installer checks the detached signature of the source archive with the project release key and stops if the signature is missing or does not match.
- 打包时把签名地址固定到本次标签，之后发布新版本不影响旧安装器验签。 / Packaging pins the signature URL to the release tag, so later releases do not break signature checks in older installers.
- 项目主页移到 https://non-standard-protocol.space/wakeweave/ ，安装段改为正式版说明。 / The project homepage moved to https://non-standard-protocol.space/wakeweave/ and its install section now describes published releases.

### 升级须知 / Upgrade notes

- v0.1.1 起安装和升级都需要 OpenSSL。 / From v0.1.1, installing and upgrading require OpenSSL.

## v0.1.0（2026-12-18）

第一个公开版本。 / First public release.

### 包含 / Included

- Telegram 桥和会话引擎，支持私聊、群聊、附件、贴纸和断线恢复。 / Telegram bridge and conversation engine with private chats, groups, attachments, stickers and crash recovery.
- 本地历史、折叠、日卡和周卡。可选接入自己的记忆服务，默认不接。 / Local history, folding, daily and weekly cards. Your own memory service is optional and off by default.
- 心跳、闹钟和主动来信，默认关闭。 / Heartbeats, alarms and unprompted messages, off by default.
- 主链、群聊链和后台链，支持备用线路。 / Main, group and background model chains with fallbacks.
- 中英文网页控制台和安装向导。 / Web console and setup wizard in Chinese and English.
- Docker 安装器，核对摘要、文件清单，可选核对来源证明和签名。 / Docker installer that checks the digest and file list, with optional provenance and signature checks.

### 已知限制 / Known limits

- 时间固定按东八区（UTC+8）。 / Times always use UTC+8.
- 示例人格、提示词、多数菜单和日志只有中文。 / The example persona, prompts, most menus and logs are in Chinese only.
- 内置提示词用「她」称呼人类，人格包改不到这一部分。 / Built-in prompts call the owner “她” (she). Persona packs cannot change this part.
- 没有现成的官方镜像，首次安装在本机构建。 / No prebuilt official image. The first installation builds locally.

### 升级须知 / Upgrade notes

- 首个版本，没有旧版可升级。 / First version, nothing to upgrade from.
