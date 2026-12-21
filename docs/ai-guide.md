<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave AI 架构与代码地图指南

[English](ai-guide.en.md) · [README](../README.md) · [架构说明](guide/architecture.md) · [文档目录](guide/README.md)

这份文档写给正在阅读、接手开发、二次扩展或排查故障的 **AI 编程助手与工程 Agent**。如果你只是要陪你的人类一步步完成 Docker 安装，请改读 [给 AI 的装机指南](setup-with-ai.md)。

读完本页，你应当能在三分钟内回答五个问题：**系统由哪些进程组成、某个功能在哪份文件里、一条消息和一条思考链怎么流过全栈、哪些运行时账本和工程红线绝不能破坏、改完后怎么离线验证。**

---

## 1. 30 秒看懂系统定位与设计约束

| 维度 | 事实 |
| --- | --- |
| 三层命名 | **WakeWeave（织迹）**：总项目；**WakeWarp（经航）**：多后端智能体运行时与消息桥；**WakeWeft（纬忆）**：仓库内置的连续性记忆系统（折叠摘要、日卡、周卡、事件卡、语义核验），无需外接数据库。 |
| 核心理念 | **一个人格，一条连续历史**：私聊、群聊、终端、自主心跳全部汇入同一个引擎会话，执行后端（OpenAI 兼容 API ↔ AGY CLI 会话）可随时热切，历史不断裂。 |
| 运行时栈 | 公开默认运行时基于纯 **Node.js 24 / 26 标准库**（无第三方 `node_modules`），部署轻量无构建依赖；你自己的二开分叉可按需扩展。 |
| 关键边界 | 所有本地状态与凭据文件默认 `0600` / 目录 `0700`；核心模块采用单向分层避免循环初始化；上游仓库另有一套协作风格约定（详见第 8 节，自主二开可按需放宽）。 |
| 默认时区 | 卡片、心跳与闹钟默认固定按 **东八区（UTC+8）** 计算。 |
| 作用域 | 一套部署服务一个 Telegram bot 和一位人类（owner）。 |

---

## 2. 进程拓扑与启动入口地图

WakeWeave 支持三种运行形态：**单进程内嵌模式**（开发/轻量测试，桥在进程内直接挂载引擎）、**本地守护进程模式**（原生 systemd/launchd，各进程通过部署根下的 `.agent-engine.sock` Unix 域套接字通信）以及 **Docker 监督模式**（`apps/supervisor/index.cjs` 统一拉起并监管所有子进程，同时通过控制套接字向网页控制台提供状态与重启能力）。

| 公开包入口文件 | 对应装配模块 | 职责 |
| --- | --- | --- |
| `agent-engine.js` | `apps/engine/agent-engine.js` | 会话引擎守护进程：持有主历史、模型线路、AGY 执行器、思考翻译、心跳控制与 `.agent-engine.sock` RPC 服务 |
| `bridge.js` | `apps/bridge/bridge.js` | Telegram 桥：长轮询收信、耐久收件/出站账、群批处理、私聊命令、心跳投递与思考气泡推送 |
| `agent-terminal.js` | `apps/terminal/agent-terminal.js` | 本地终端客户端：通过 `.agent-engine.sock` 直接与同一个引擎对话并执行管理命令 |
| `agent-memory-worker.js` | `apps/workers/agent-memory-worker.js` | 记忆整理常驻工人：消费主历史、执行滚动折叠、生成日卡与周卡 |
| `agent-event-worker.js` | `apps/workers/agent-event-worker.js` | 事件与语义工人：提取事件卡、执行语义记忆抽取与事实核验 |
| `agent-status-worker.js` | `apps/workers/agent-status-worker.js` | 状态卡工人：整理人类近况与长期状态卡供每轮上下文编译 |
| `agy-tools-mcp-shim.cjs` | `providers/agy/tools/agy-tools-mcp-shim.cjs` | AGY 工具 MCP 垫片：让 AGY CLI 会话安全调用记忆检索、读文件、日记、搜索与绘图工具 |
| `apps/console/index.cjs` | `services/console/server/index.cjs` | 网页控制台 HTTP 服务（默认本机 `127.0.0.1:8787`）：首次向导、线路库、人格包、AGY 号池管理 |
| `apps/supervisor/index.cjs` | `apps/supervisor/processes.cjs` | 容器监督进程：管理子进程生命周期、掩码 `0077` 与控制台重启套接字 |

---

## 3. 全仓库顶层目录地图（14 大模块）

| 顶层目录 | 核心职责 | 关键子目录 |
| --- | --- | --- |
| `apps/` | 进程入口、引擎与桥装配、监督进程、运维与验收脚本 | `apps/engine/`（守护进程、RPC、`composition/`）、`apps/bridge/`、`apps/workers/`、`apps/supervisor/`、`apps/terminal/`、`apps/console/`、`apps/scripts/` |
| `channels/` | 渠道适配层（Telegram 与终端） | `channels/telegram/commands/`（私聊管理命令）、`channels/telegram/group/`（群批处理/限流/投递）、`channels/telegram/media/`（附件/图片/Lottie）、`channels/telegram/transport/`（长轮询/路由/出站/思考气泡）、`channels/terminal/` |
| `core/` | 核心引擎抽象与耐久底层（不回引上层模块） | `core/contracts/`（依赖最底层纯契约）、`core/config/`（`deploy-root.js` 与策略）、`core/durable/`（耐久收件箱与出站缓冲）、`core/history/`、`core/session/`（`agent-engine-client.js`）、`core/turn/`、`core/transport/`、`core/text/`、`core/time/` |
| `providers/` | 模型供应与执行后端 | `providers/openai-compatible/`（HTTP/SSE 传输）、`providers/routing/`（多链路由与探活）、`providers/helpers/`（折叠调度与后台请求）、`providers/agy/`（`executor/`、`acp/`、`accounts/`、`thoughts/`、`tools/`） |
| `memory/` | WakeWeft 连续性记忆系统 | `memory/context/`（上下文编译）、`memory/fold/`（滚动折叠）、`memory/cards/`（日/周/事件卡）、`memory/semantic/`（语义抽取与核验）、`memory/recall/`（本地与外部 HTTP 召回）、`memory/worker/`（工单对账） |
| `heartbeat/` | 自主心跳子系统 | `heartbeat/alarm/`、`heartbeat/burst/`、`heartbeat/controller/`、`heartbeat/core/`、`heartbeat/experience/`、`heartbeat/mind/`、`heartbeat/policy/`、`heartbeat/publication/`、`heartbeat/round/` |
| `safety/` | 输出审查与投递复核 | 上游拒答模板识别、重抽策略、包裹泄露拦截与投递复核 |
| `tools/` | 模型工具与安全沙箱 | 记忆检索、代码搜索、只读文件、写日记、`tools/drawing/` 绘图，以及 `tools/shell-policy.cjs`、`tools/tool-policy.cjs` 写边界 |
| `persona/` | 人格包系统 | `persona/example/`（内置示例人格包）、`persona/handover/`（换窗交接模板） |
| `services/` | 独立与配套服务 | `services/console/`（网页控制台）、`services/coord/`（跨机协调）、`services/drawing-service/`（绘图服务）、`services/agy-helpers/`（登录换号帮手）、`services/sol-runner/` |
| `shared/` | 多渠道共用纯模块 | `shared/bot-limits/`、`shared/downtime/`、`shared/group-flow/`、`shared/owner-care/`、`shared/stickers/` |
| `contracts/` | 跨仓库公开接口契约 | `contracts/memory-service/`（外部记忆 HTTP 契约）、`contracts/interop/`（AGY 管理 RPC / 召回互操作用例） |
| `deploy/` | 容器打包、安装脚本与部署档案 | `deploy/docker/`、`deploy/install/`（`install.sh` 模板）、`deploy/profiles/` |
| `test/` | 公开契约验收、离线单测与烟测 | `test/public/`、`test/offline/`、`test/smoke/`、`test/fixtures/`、`test/helpers/` |

---

## 4. 功能到文件精确导航（要改什么，直接去哪找）

| 目标功能 / 故障现象 | 首选入口文件 | 关联协作模块 |
| --- | --- | --- |
| Telegram 长轮询收信与 `offset` 推进 | `channels/telegram/transport/bridge-telegram-poller.cjs` | `channels/telegram/transport/poll-watchdog.js`、`core/durable/durable-inbox.js` |
| 私聊消息准入、路由与发送重试 | `channels/telegram/transport/bridge-message-router.cjs` | `channels/telegram/transport/bridge-private-message.cjs`、`channels/telegram/transport/bridge-outbound-messages.cjs` |
| 耐久收件箱与大快照分块压缩 | `core/durable/durable-inbox.js` | `apps/bridge/bridge-inbox-runtime.cjs`、`apps/scripts/cutover/inbox-v1.cjs` |
| 私聊管理命令（模型/后端/重置/回退/流控） | `channels/telegram/commands/bridge-admin-commands.cjs` | `bridge-model-commands.cjs`、`bridge-backend-command.cjs`、`bridge-session-commands.cjs`、`bridge-flow-command.cjs` |
| 私聊 AGY 思考推送开关命令 `/agent_thought` | `channels/telegram/commands/bridge-thought-command.cjs` | `providers/agy/thoughts/thought-delivery-config.js`、`apps/engine/agent-engine-rpc.js` |
| 群聊批处理、限流、跨批衔接与出站 | `channels/telegram/group/group-batcher.cjs` | `bridge-group-ingress.cjs`、`group-rate-limit.cjs`、`group-carry.js`、`bridge-group-delivery.cjs`、`shared/group-flow/` |
| 附件、图片、引图与 Lottie 贴纸 | `channels/telegram/media/attachment-adapter.cjs` | `attachment-budget.cjs`、`quoted-images.cjs`、`sticker-lottie.cjs`、`apps/bridge/bridge-lottie-renderer.cjs` |
| 前台回合执行与上下文编译 | `core/turn/foreground-turn.js` | `core/turn/foreground-turn-context.js`、`apps/engine/composition/turn-ports-composition.js` |
| OpenAI 兼容模型线路、多链路由与探活 | `providers/routing/engine-provider-registry.js` | `providers/routing/provider-configuration.js`、`providers/openai-compatible/openai-compatible-turn-provider.js` |
| AGY 主执行器（双主线切换、重抽、撤回、实况） | `providers/agy/executor/agy-main-executor.js` | `agy-turn-attempt.js`、`agy-turn-settle.js`、`agy-segment-sender.js`、`agy-rewind-client.js`、`agy-admin.js` |
| AGY ACP 底层连接与会话协议 | `providers/agy/acp/agy-acp-client.js` | `agy-acp-connection.js`、`agy-acp-rpc.js`、`agy-acp-turns.js`、`agy-goal-guard.js` |
| AGY 号池切换、额度读取与在线登记 | `providers/agy/accounts/agy-account-pool.js` | `agy-account-switch.js`、`agy-account-usage.js`、`agy-enrollment-pool.js`、`services/agy-helpers/` |
| AGY 思考链抢跑并行中译与抗软拒答 | `providers/agy/thoughts/thought-translator.js` | `thought-delivery-runtime.js`、`thought-delivery-config.js`、`providers/routing/provider-configuration.js` |
| AGY 思考链私聊静音折叠气泡发送 | `channels/telegram/transport/thought-bubble-sender.cjs` | `apps/bridge/bridge-engine-host.cjs`、`apps/engine/agent-engine.js`、`core/session/agent-engine-client.js` |
| 连续性记忆：历史、折叠、日卡/周卡/事件卡 | `memory/context/turn-memory-context.js` | `memory/fold/history-fold-port.js`、`memory/cards/`、`memory/semantic/`、`apps/workers/` |
| 可选外部记忆服务 HTTP 接入 | `memory/recall/hub-memory-transport.js` | `memory/recall/memory-service.js`、`contracts/memory-service/README.md` |
| 自主心跳、闹钟、连发与主动投递 | `heartbeat/controller/heartbeat-controller.js` | `heartbeat/alarm/`、`heartbeat/round/heartbeat-round-executor.js`、`heartbeat/publication/heartbeat-outbox.js` |
| 上游拒答模板检测、自动重抽与投递复核 | `safety/provider-output-review.js` | `safety/candidate-output.js`、`safety/group-refusal.js`、`safety/provider-wrapper-leak.js`、`apps/bridge/bridge-delivery-review.cjs` |
| 模型工具注册与命令行/文件写边界 | `tools/bridge-tool-registration.js` | `tools/shell-policy.cjs`、`tools/tool-policy.cjs`、`tools/read-file-tool.js`、`tools/memory-search-tool.js`、`tools/drawing/` |
| 网页控制台后端与前端 UI | `services/console/server/index.cjs` | `services/console/server/*-routes.cjs`、`services/console/web/app.js`、`services/console/web/i18n/` |
| 跨机流控协调与停机守卫 | `services/coord/` | `apps/bridge/coord-wiring.js`、`shared/downtime/` |
| 公开导出锁校验、行数与依赖门禁 | `apps/scripts/export/verify-agent-public.cjs` | `apps/scripts/refactor/dep-graph.cjs`、`apps/scripts/refactor/check-source-lines.cjs`、`apps/scripts/export/check-release-names.cjs` |

---

## 5. 四条核心数据流

### 5.1 前台对话耐久链路（私聊 / 群聊）
1. **入站落账**：`bridge-telegram-poller.cjs` 拉取 update → 先写入 `core/durable/durable-inbox.js` 持久化，成功后再推进 `offset.txt`（崩溃绝不丢消息）。群消息经 `group-batcher.cjs` 按时间窗与限流规则成批汇聚。
2. **回合编译与执行**：桥经 `apps/bridge/bridge-conversation.cjs` → `bridge-engine-host.cjs` 调起引擎 `ask` → `foreground-turn.js` 调用 `turn-memory-context.js` 编译活跃历史、折叠摘要、日/周卡、状态卡与可选召回片段 → 交由当前主后端（OpenAI 兼容路线或 `providers/agy/executor/agy-main-executor.js`）生成候选。
3. **审查与提交**：`safety/provider-output-review.js` 过滤上游拒答模板、包装泄露与异常截断，策略允许时自动重抽；通过后提交活跃历史与转录（`afterCommit`），并触发异步记忆工单。
4. **耐久出站**：桥将已提交片段写入出站缓冲，由 `bridge-outbound-messages.cjs` 投递 Telegram 并记录回执；结果不明（含 5xx）的片段保留原稿进入投递复核流程，不盲目重发。

### 5.2 AGY 思考链抢跑翻译与静音私聊折叠气泡链路
1. **抢跑预译**：AGY 主回复在收到首块正文（`onChunk`）或首个工具停顿（`onTool`）时，`thought-delivery-runtime.js` 立即触发 `thought-translator.js` 后台预翻译，与终稿共享同一个按 `sourceSha256` 去重的在途 Promise。
2. **加速与抗软拒答**：优先调度显式配置的免密钥本地端点 `thoughtTranslateEndpoint`（如自托管无审查模型）与保序链 `thoughtTranslateModelChain`，未配置时回退至 `foldModelChain` 的非推理快模型（`temperature: 0`，2400 字分块 3 路并发）。内置 `isTranslationRefusal` 拦截上游在 `HTTP 200` 正文里吐出的中英文软拒答并自动切下一站重试，绝不拼入气泡或写入 `.agy-thought-translations.jsonl`（`0600`），读取历史缓存时亦自动跳过脏拒答行。
3. **终稿隔离推送**：仅在 `afterCommit`（被采纳终稿，作废/重抽草稿绝不外发）且对应车道开关开启（`.agy-thought-delivery.json`，默认 `{ dm: true, heartbeat: true, group: false }`）时，通过引擎独立 `thought_delivery` 实时帧（带内存 20 条/5 分钟重连补发环形缓存，不污染 `.agent-terminal-events.jsonl`）送至桥端。
4. **安全拆条与呈现**：`thought-bubble-sender.cjs` 硬校验目标只能是人类正数私聊 ID（绝不发群），以 `<blockquote expandable>` + `disable_notification: true` 静音投递，超 3800 UTF-16 时严守**全部译文在前、全部原文在后**并保代理对与 HTML 实体完整，按 `.thought-notice-sent.json`（`0600`）去重；同时完全绕过收件账、历史与心跳发布账，但允许人类在私聊手动引用回复气泡带入下一轮上下文。

### 5.3 WakeWeft 连续性记忆流水线
活跃对话落入 `.agent-conversation-history.json` 与 `.transcript.jsonl` → `agent-memory-worker.js` 超过软水位后触发滚动折叠（`.summary-archive.jsonl`）并按东八区日期生成日卡与周卡 → `agent-event-worker.js` 提取事件卡与语义记忆并做证据核验 → `agent-status-worker.js` 维护状态卡 → 下一轮由 `memory/context/turn-memory-context.js` 按预算装配回提示词。

### 5.4 自主心跳与主动投递链路
`heartbeat/controller/heartbeat-controller.js` 综合活动投影、闹钟（`heartbeat/alarm/`）和引擎空闲队列决定是否唤醒 → `heartbeat-round-executor.js` 执行自主回合 → 产出稿件落入 `heartbeat/publication/heartbeat-publication.js` 账本 → 桥轮询泵送 `heartbeat/publication/heartbeat-outbox.js` 发出并回写确认回执。

---

## 6. 引擎 Unix Socket RPC 协议与控制面安全边界

守护进程监听部署根下的 `.agent-engine.sock`（`0600`），所有 RPC 在 `apps/engine/agent-engine-rpc.js` 统一路由：

- **对话执行**：`ask`（流式分帧返回回复与元数据）。
- **会话管理**（须过 `authorizeManagement`）：`reset`、`init`、`replace`、`rewind`、`import_turns`。
- **模型与后端控制**（须过 `authorizeManagement`）：`describe_models`、`list_models`、`probe_model`、`set_model`、`set_main_backend`（`api` / `agy`）、`set_agy_model`、`set_lane_backend`（`heartbeat` / `group` 独立切 `api` / `agy`）、`read_switch_history`。
- **思考链推送开关**（须过 `authorizeManagement`）：`get_thought_delivery`、`set_thought_delivery`。
- **AGY 号池与登记**（须过 `authorizeManagement`）：`set_agy_account`、`refresh_agy_usage` 以及 `agy-enrollment-engine-op.js` 注册的在线登记命令（详见 `contracts/interop/agy-admin-rpc/README.md`）。
- **记忆与心跳**：`maintain_memory`、`maintain_semantic_memory`、`queue_semantic_partial_review`、`invalidate_memory` 以及前缀为 `heartbeat_*` 的心跳控制 RPC。

**权限铁律**：`authorizeManagement` 仅放行 `trustZone === 'terminal'` 或 `trustZone === 'dm'` 且 `senderId` 命中 `managementOwners` 白名单的请求；任何群聊、外部渠道或陌生人都会收到 `OwnerAclError`。

---

## 7. 运行时关键配置与状态文件（相对 `AGENT_DEPLOY_ROOT` / `/data`）

完整权限与回滚说明见 [架构说明的数据位置表](guide/architecture.md#数据放在哪)。开发与排障最常打交道的文件如下：

- **核心配置与凭据（`0600`）**：`config.json`、`selection.json`、`.env`、`.env.openrouter`、`stations.json`、`secrets/stations.json`（目录 `0700`）。
  - 思考链翻译可选配置：`config.json` 中的 `thoughtTranslateModelChain`（如 `["station:model"]`，保序调度）和 `thoughtTranslateEndpoint`（`{ url, model, apiKey? }`，本地无审查模型可省略 `apiKey`），或环境变量 `THOUGHT_TRANSLATE_URL`、`THOUGHT_TRANSLATE_MODEL`、`THOUGHT_TRANSLATE_API_KEY`。
- **会话与记忆真源**：`.agent-conversation-history.json`、`.transcript.jsonl`、`.summary-archive.jsonl`、`.agent-conversation-history.json.memory-worker/`、`.agent-conversation-history.json.event-worker/`、`status-card/`。
- **AGY 旁路与思考链状态（均 `0600`）**：`.agy-rounds.jsonl`、`.agy-thoughts.jsonl`、`.agy-thought-delivery.json`（三路开关）、`.agy-thought-translations.jsonl`（内容寻址译文缓存）、`.thought-notice-sent.json`（桥端去重）、`.agy-live-screen.json`。
- **耐久收发与检查点**：`offset.txt`、`telegram-live.jsonl`、`.bridge.lock`、`.agent-engine.sock`、`.agent-engine.lock`、`.agent-terminal-events.jsonl`、`.agent-notification-checkpoint.json`（及 `.high-water`、`.ledger`、`.outbox`）。
- **心跳与诊断**：`.heartbeat/`、`.heartbeat-bridge/`、`.openrouter-usage.jsonl`、`.provider-timeline.jsonl`。

---

## 8. 运行时不变量与协作说明

下面的约束分成两类：**运行时不变量**关系到消息不丢、凭据不漏和程序不崩，任何改造都建议守住；**上游仓库协作约定**只在向本仓库提交上游 PR 时需要核对，**如果你是分叉自用或自主二开，完全不必受这些风格规矩限制。**

### 8.1 运行时不变量（改错会导致丢消息、泄密或功能损坏）

1. **耐久与隔离不变量**：Telegram 必须先写耐久收件箱再推进 `offset`；通知编号与 `.outbox` 交接文件不可随意清理；思考推送必须走独立帧，绝不塞进 `.agent-terminal-events.jsonl` 挤爆滚动窗口；绝不把作废/重抽草稿或软拒答文案写进译文缓存或推给人类。
2. **凭据与安全边界**：Token、API key、私钥、会话密钥绝不打日志、不进源码、不写死在测试夹具里；新建敏感状态文件保持 `0600` / 私有目录 `0700`；改动工具或命令执行时守住 `tools/shell-policy.cjs` 与 `tools/tool-policy.cjs` 的路径双检（原始路径 + `realpath` 解析路径）。
3. **路径经由 `deploy-root.js` 解析**：读写运行目录或源码路径尽量经 `core/config/deploy-root.js` 解析，避免硬编码宿主机绝对路径导致换机器或 Docker 部署失效。
4. **分层依赖方向**：核心 `core/` 不回引 `apps/`、`channels/`、`providers/` 或 `services/`，`core/contracts/` 不引用实现，避免模块循环加载引发运行时未初始化异常。
5. **字符与时区边界**：发往 Telegram HTML 模式的拆条必须按 UTF-16 code units 计算并避免劈开代理对（emoji 等）或 HTML 实体；日卡/周卡/心跳时间逻辑默认按东八区（UTC+8），如需支持多时区须联动改动卡片与闹钟模块。

### 8.2 上游仓库协作约定（自主二开可自由放宽）

- **单文件行数上限（≤ 500 行）**：本仓库内部协作风格要求单文件不超过 500 行（可用 `node apps/scripts/refactor/check-source-lines.cjs` 检查）；自己二开或定制时不必遵守。
- **零第三方 npm 运行依赖**：上游发行包为保持开箱轻便不引入外部运行依赖；自己的二开分支可按需安装第三方包。
- **公开文档双语对称与链接门禁**：仅在向上游提 PR 或打公开包时，需要让 `test/public/documentation.test.cjs` 与 `test/public/architecture.test.cjs` 通过（双语 `README` 标题/链接一致、架构 Mermaid 图同步）。

---

## 9. 标准验证与排障命令手册

在公开源码包根目录运行（Node.js 24 或 26，无需外网、无需 Docker、无需真实凭据）。

首次运行初始化离线示例档案：

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
```

全量公开验证（哈希锁校验 + `public` / `offline` / `shared` 全套测试）：

```sh
npm run verify:public
```

依赖分层与上游可选静态检查（其中 `check-source-lines.cjs` 仅在上游协作时需要）：

```sh
npm run check:deps
node apps/scripts/refactor/check-source-lines.cjs
node apps/scripts/export/check-release-names.cjs .
```

迭代时单独跑指定模块测试（文档/架构、思考链翻译与气泡）：

```sh
node --test --test-concurrency=1 test/public/documentation.test.cjs test/public/architecture.test.cjs
node --test --test-concurrency=1 test/offline/providers/agy/thought-delivery.test.cjs test/offline/channels/telegram/thought-bubble-sender.test.cjs
```

无 Docker 端到端闭环（控制台向导 + 模拟 Telegram + 模拟模型站完成一轮真实私聊）：

```sh
node apps/scripts/console/e2e-local.cjs
```

### 常见排障第一落点

- **消息没收到或重复收**：查 `channels/telegram/transport/bridge-telegram-poller.cjs`、`core/durable/durable-inbox.js` 与部署根下的 `offset.txt`、`telegram-live.jsonl`。
- **模型拒答、空回或错切线路**：查 `.provider-timeline.jsonl`、`.openrouter-usage.jsonl` 以及 `safety/provider-output-review.js`、`providers/routing/`。
- **AGY 思考没推到私聊或出现拒译**：查 `.agy-thought-delivery.json` 三路开关、`.agy-thoughts.jsonl`（确认 `adopted: true` 且 `thoughtChars > 0`）、`.agy-thought-translations.jsonl` 与 `providers/agy/thoughts/thought-translator.js` 的软拒答回退日志。
- **控制台无法连接或重启引擎**：查 `apps/supervisor/control-server.cjs`、`services/console/server/supervisor.cjs` 与 `CONSOLE_SUPERVISOR_SOCKET`。
- **升级后看到恢复或对账日志**：先查 [Docker 升级日志说明](guide/install.md#升级日志说明)，切勿在恢复未完成时强删检查点文件。

---

## 10. 延伸阅读

- [架构说明与 Mermaid 时序图](guide/architecture.md)
- [16 大模块逐篇参考目录](guide/README.md)
- [自备外部记忆服务 HTTP 契约](../contracts/memory-service/README.md)
- [AGY 管理 RPC 互操作契约](../contracts/interop/agy-admin-rpc/README.md)
- [贡献指南](../CONTRIBUTING.md) · [变更记录](../CHANGELOG.md) · [安全政策](../SECURITY.md)

---

*本文由 **Syner** 撰写并维护，所有模块路径、RPC 操作、状态文件与验证命令均逐项核对自 WakeWeave 公开源码树。*
