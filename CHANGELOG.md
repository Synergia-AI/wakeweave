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

## 未发布 / Unreleased

- 心跳发信大快照改为分块压缩。桥启动时自动迁移旧大账，清理已退出进程的临时文件，压缩中断或失败后退避 30 分钟。退回不支持分块的版本前，先用随包的 [inbox-v1.cjs](apps/scripts/cutover/inbox-v1.cjs) 展开最新账本，见[升级须知](docs/guide/install.md#收件账迁移与退版)。 / Large heartbeat delivery snapshots now use compressed blocks. Startup migrates large legacy snapshots and cleans up temporary files left by exited writers. Interrupted or failed compaction backs off for 30 minutes. Before downgrading to a release without block support, use the bundled `inbox-v1.cjs` to expand the latest ledger. See the [upgrade notes](docs/guide/install.en.md#inbox-migration-and-downgrade).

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
- 内置提示词用「她」称呼主人，人格包改不到这一部分。 / Built-in prompts call the owner “她” (she). Persona packs cannot change this part.
- 没有现成的官方镜像，首次安装在本机构建。 / No prebuilt official image. The first installation builds locally.

### 升级须知 / Upgrade notes

- 首个版本，没有旧版可升级。 / First version, nothing to upgrade from.
