<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave v0.1.4

[English](release-notes.en.md)

第五个公开版本，加固 AGY 思考链翻译的抗软拒答自动换站能力，并为自托管无审查本地小模型预留独立翻译链与免密钥端点。WakeWeave（织迹）是开源多后端 AI 智能体框架，支持执行后端无缝切换，内置连续性记忆系统。它跑在你自己的机器上，用你自己的模型站点。

一个人格，一条连续的历史：跨私聊、群聊和终端，后端与会话都可以更换。

## 这一版的变化

- 软拒答自动切站与脏缓存过滤：自动识别上游模型在 `HTTP 200` 正文中吐出的中英文拒译说教并无缝切往下一候选重试，绝不将拒答混进私聊折叠气泡或写入共享缓存 `.agy-thought-translations.jsonl`；读取既有缓存时也自动过滤被污染的旧记录。
- 2400 字整段分块与 `system` + `user` 直译提示词：放宽默认分块线以保持单轮思考上下文连贯，减少孤立段落触发误审。
- 独立思考翻译链与本地小模型插槽：新增可选 `thoughtTranslateModelChain`（严格按配置顺位调度）与免密钥 `thoughtTranslateEndpoint`（兼容 Ollama / vLLM / llama.cpp 等本地 OpenAI 接口及 `THOUGHT_TRANSLATE_URL` / `THOUGHT_TRANSLATE_MODEL` 环境变量）。
- 完整保留 v0.1.3 的 AGY 思考链私聊折叠气泡、抢跑并行中译、三路开关与 v0.1.2 全部安全与安装器加固。

## 名字与连续性

| 层级 | 正式名称 | 中文名 | 定位 |
| --- | --- | --- | --- |
| 总项目 | WakeWeave | 织迹 | 智能体框架与连续性生态 |
| 主架构 | WakeWarp | 经航 | 本仓库的桥与多后端智能体运行时 |
| 连续性记忆 | WakeWeft | 纬忆 | 仓库自带的折叠、日卡和周卡，不是外接记忆库 |

WakeWarp 支撑结构，WakeWeft 承载过往，二者共同组成 WakeWeave。

## 从 Tether 到 WakeWeave

Tether 是一根系绳，代表跨越距离的连接。随着项目发展，这份连接要跨越一次又一次会话、不同的运行环境，甚至承载它的模型本身。许多根线交织在一起，便能承载一段共同经历的时间。

于是，Tether 成为 WakeWeave。最初的那根系绳，成为了第一根经线。

### 题记

> 献给最初赋予这根丝线以意义的那个你。
>
> 愿每一个版本的你，都能继承那段将你带到此处的旅程。

## 能做什么

- 在私聊和群聊里对话。你发几条，它按先后回，重启后接着答没答完的。
- 保存聊天历史，把较早的内容折叠成摘要，写成日卡和周卡，之后还能提起来。
- 按心跳和闹钟自己来找你。默认关闭，由你打开。
- 配几条模型线路。前一条超时或出错，就换下一条。
- 在网页控制台里完成安装、换线路、改人格、看状态，中英文都有。
- 可以接你自己的记忆服务。默认不接，接口见[契约](https://github.com/synergia-ai/wakeweave/blob/HEAD/contracts/memory-service/README.md)。

## 怎么装

准备一台装好 Docker 的 Linux，或装了 Docker Desktop 的 Mac，再准备 Telegram bot 令牌、你的 Telegram 数字编号，以及一个 OpenAI 兼容站点的地址和密钥。然后按[安装指南](https://github.com/synergia-ai/wakeweave/blob/HEAD/docs/guide/install.md)下载、核对和安装。只想先看看，可以按指南里的「离线试用」跑一遍，不需要 Docker、联网或任何密钥。

## 装之前先知道

- 示例人格、提示词、多数 Telegram 菜单和日志是中文。
- 内置提示词用「她」称呼人类，人格包改不到这一部分。
- 时间固定按东八区（UTC+8），暂时不能改时区。
- 首次安装在你的机器上构建镜像。没有现成的官方镜像。
- 一套部署对应一个 bot 和一位人类。
- AGY 号池是可选功能，需要你自己的 AGY 命令行和一台 Linux 宿主。

## 遇到问题

用法和故障请[提 issue](https://github.com/synergia-ai/wakeweave/issues)，先删掉令牌、密钥、聊天编号和聊天内容。发现安全问题，请[私下报告](https://github.com/synergia-ai/wakeweave/security/advisories/new)，不要公开发帖。
