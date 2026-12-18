<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave 架构

[English](architecture.en.md) · [指南目录](README.md)

## 全景

![WakeWeave 架构总览](../assets/wakeweave-architecture.webp)

WakeWarp（经航）是运行时：Telegram 桥先把消息落进收件账，引擎跑完一轮、经线路与检查拿到回复，再由桥按出站账发送并核对回执。WakeWeft（纬忆）是连续性记忆：每轮提交进历史，后台 worker 折叠、写卡，上下文编译每轮把记忆段编回引擎。执行后端可以换，历史不跟着换。下面几张图从模块、一条消息和心跳三个角度展开。

## 模块图

Telegram 桥负责收发，引擎负责整轮对话，装配入口把模型、记忆和工具接到引擎上。终端也能向同一个引擎提交回合。

```mermaid
flowchart LR
    subgraph apps["装配入口 · apps/"]
        assembly["应用装配 · apps/engine/"]
        supervisor["监督进程 · apps/supervisor/"]
    end
    subgraph channels["消息渠道 · channels/"]
        telegram["Telegram 桥 · channels/telegram/"]
        terminal["终端 · channels/terminal/"]
    end
    subgraph core["引擎主干 · core/"]
        turns["回合、历史与耐久收发 · core/turn/"]
        contracts["跨模块契约 · core/contracts/"]
    end
    subgraph services["共用服务 · services/"]
        drawingService["绘图服务 · services/drawing-service/"]
        console["网页控制台 · services/console/"]
    end
    providers["模型线路 · providers/ · AGY providers/agy/"]
    safety["拒答检查与重抽 · safety/"]
    heartbeat["自主心跳 · heartbeat/"]
    memory["记忆 · memory/"]
    tools["工具与画图 · tools/"]
    persona["人格包 · persona/"]
    shared["共享代码 · shared/"]
    deploy["部署档案 · deploy/"]
    docs["文档 · docs/"]
    test["测试与夹具 · test/"]
    externalMemory(["自备 HTTP 记忆服务"])

    deploy --> supervisor
    supervisor --> assembly
    supervisor --> console
    assembly --> telegram & terminal & turns
    assembly --> providers & safety & heartbeat & memory & tools & persona
    telegram --> shared
    turns --> contracts
    providers -.-> contracts
    memory -.-> contracts
    tools -.-> contracts
    tools --> drawingService
    memory -->|可选召回| externalMemory
    test -->|验证| turns
    docs -.->|说明| assembly
```

实线标出主要装配、调用和服务访问，虚线标出契约与文档关系。外部记忆服务由部署者按[契约](../../contracts/memory-service/README.md)提供。仓库自带的网页控制台管理 WakeWeave 的运行和设置。

## 一条 Telegram 消息

以公开 Docker 默认装配的普通私聊为例。群消息进入群批处理后再请求引擎，投递同样核对耐久回执。

首次长轮询从已存游标或零开始。积压消息与实时消息遵循相同的准入和入账规则。引擎启动与 Telegram 开始收信分别报告。

```mermaid
sequenceDiagram
    participant TG as Telegram
    participant Bridge as 桥 · channels/telegram/transport/bridge-telegram-poller.cjs
    participant Inbox as 收件箱 · core/durable/durable-inbox.js
    participant Engine as 回合 · core/turn/foreground-turn.js
    participant Memory as 提示词记忆 · memory/context/turn-memory-context.js
    participant Provider as 模型线路 · providers/routing/
    participant Safety as 候选检查 · safety/provider-output-review.js
    participant Outbox as 出站缓冲 · core/durable/durable-outbound.js

    Bridge->>TG: getUpdates 长轮询
    TG-->>Bridge: 返回 update
    Bridge->>Inbox: 持久化 update，成功后推进 offset
    Inbox-->>Bridge: 返回可处理的更新
    Bridge->>Engine: 经 apps/bridge/bridge-conversation.cjs 请求一轮
    Engine->>Memory: 经 core/turn/foreground-turn-context.js 编入历史、卡片和可选召回
    Memory-->>Engine: 返回本轮记忆段
    Engine->>Provider: 选线并请求候选
    Provider-->>Engine: 返回候选
    Engine->>Safety: 检查上游拒答模板和截断
    opt 线路策略允许重抽
        Safety->>Provider: 请求替代候选
        Provider-->>Safety: 返回新候选
    end
    Safety-->>Engine: 返回通过的候选，或报告失败
    Engine-->>Bridge: 交回通过检查的回复及结果元数据
    Bridge->>Outbox: 缓冲或恢复已提交的回复片段
    Outbox-->>Bridge: 交付待发送的片段
    Bridge->>TG: 经 channels/telegram/transport/bridge-outbound-messages.cjs 发送
    TG-->>Bridge: 返回消息回执
    Bridge->>Inbox: 记录投递结果和完成状态
```

引擎提供本地套接字与同进程装配两条接法。常规私聊的出站缓冲和发送尝试由桥处理，耐久投递记录归入收件账。已确认的片段跳过重放。可能已送达的片段保留原稿和回执，按[投递复核](modules/safety.md)核对。群内停止决定随收件账保留，见[群消息处理](modules/channels.md)。

## 无消息时的心跳

开启心跳后，控制器定期检查活动、时钟、闹钟和引擎队列。触发条件满足时，它能在没有新 Telegram 更新的情况下取得自主回合的执行机会。

```mermaid
flowchart LR
    timer["时钟、活动与闹钟<br/>heartbeat/alarm/"]
    controller["心跳控制器<br/>heartbeat/controller/heartbeat-controller.js"]
    round["引擎自主回合<br/>heartbeat/round/heartbeat-round-executor.js"]
    publication["登记待投递稿件<br/>heartbeat/publication/heartbeat-publication.js"]
    outbox["桥领取、发送并确认<br/>heartbeat/publication/heartbeat-outbox.js"]
    tg["Telegram"]
    timer --> controller -->|条件满足且队列可用| round
    round -->|产生可投递稿件| publication --> outbox --> tg
    tg -.->|回执| outbox
```

桥轮询循环会泵送待投递心跳，即使这一轮 Telegram 返回空结果。心跳的出站发布状态由其自身账本保存。

## 依赖规则

生产依赖遵循 **apps → 各模块 → core/contracts**。应用入口选实现，契约定义形状，核心驱动回合。模块可复用核心的历史、会话与耐久读写，顶层模块之间应保持无环。核心不能导入上层模块，契约不能导入实现，生产模块不能回引应用入口或测试。

在 Git 检出里运行 `npm run -s check:deps`。它用 `apps/scripts/refactor/dep-graph.cjs` 按 Git 跟踪文件解析可静态识别的 JS 导入，对照 `apps/scripts/refactor/dep-graph.baseline.json` 拦新增的文件级循环与方向违规，并报告动态引用及模块分组强连通分量。当前文件级基线为空，按目录合并的图仍有分组循环。分组结果供追踪模块耦合，当前检查的退出门槛使用文件级循环和方向违规。公开架构测试用同一分析器从发布锁定清单取得模块集合。

## 适配器与契约

| 边界 | 契约 | 实现与替换入口 |
| --- | --- | --- |
| 渠道 | `core/contracts/request-parts-contract.js` 校验请求部件，`core/contracts/response-contract.js` 校验回复形状，`core/contracts/inbox-engine-acks.js` 将引擎回执转成收件记录。 | Telegram 桥经 `apps/bridge/bridge-engine-host.cjs` 选同进程引擎或 daemon 客户端。终端从 `apps/terminal/agent-terminal.js` 走 daemon。新增渠道时装配相同的请求、回复和回执边界。 |
| 模型线路 | `core/contracts/turn-provider.js` 定义候选和后续请求，`core/contracts/output-guard.js` 定义候选清理与完成检查。 | `providers/openai-compatible/openai-compatible-turn-provider.js` 接 OpenAI 兼容传输，可在线路库换站点和模型。AGY 主线路由 `providers/agy/` 执行整轮，独立 AGY 后端在 `apps/engine/engine-backend.js` 选择。 |
| 记忆后端 | `core/contracts/memory-context.js` 编译记忆段，`core/contracts/context-contributor.js` 提供当轮补充块，`core/contracts/memory-recall.js` 定义召回与回执，`core/contracts/fold-port.js` 定义折叠。 | `memory/context/turn-memory-context.js` 编入本地历史与卡片，`memory/context/turn-context-contributors.js` 使用入口注入的服务，未配置时走本地摘录。折叠实现在 `memory/fold/history-fold-port.js`。从引擎装配替换对应端口。 |
| 工具与画图 | `core/contracts/turn-tools.js` 定义工具侧的发起者判定与证据检查，`core/contracts/drawing.js` 定义绘图工具选择与视觉结果提取。 | `tools/drawing/drawing-turn-adapter.cjs` 实现回合绘图契约，独立服务的连接由 `tools/drawing/drawing-port.cjs` 提供。可在装配处换回合适配器，或通过部署档案接兼容服务。 |

回合端口在 `apps/engine/composition/turn-ports-composition.js` 选择和校验。`test/public/engine-assembly.test.cjs` 装配示例部署并完成一个合成回合。更多用例见[核心模块的测试说明](modules/core.md#测试)。

## 数据放在哪

公开 Docker 部署把应用卷挂到 `/data`，由容器运行用户持有，部署根权限为 0700，监督进程以 0077 掩码启动子进程。下表中的文件名相对部署根。其他部署可用 `AGENT_DEPLOY_ROOT` 和部署档案指定路径。

<!-- deployment-paths -->
| 相对部署根的文件或目录 | 写入方与读取方 | 权限 |
| --- | --- | --- |
| `.env`、`config.json`、`selection.json` | 镜像或监督写初值。控制台保存 Telegram、线路及人格选择，配置命令也可更新配置。桥、引擎、终端和 worker 读取各自所需字段。 | Docker 初始化与应用写入 0600。 |
| `.env.openrouter`、`stations.json`、`secrets/stations.json` | 管理员配置内置站凭据，线路库写站点元数据与本地密钥文件，控制台和模型线路读取。 | 线路库写 0600，密钥目录为 0700。手工配置内置凭据用 0600。 |
| `console/` 下的 `auth.json`、`wizard.json`、`preferences.json`、`persona/` | 控制台保存认证、领取与安装状态、语言偏好及自定义人格。监督读向导完成标记，应用启动时加载选中的人格。 | 目录 0700，文件 0600。 |
| `.agy-live-screen.json` | [「他的屏幕」实况快照](../agy-live-screen.md)由 AGY 执行器写入并检查旧帧，已授权的查看器可读。 | 0600 |
| `offset.txt`、`telegram-live.jsonl`、`telegram-images/`、`telegram-files/` | 桥写入轮询游标、原更新和回执。桥读账本进行恢复，心跳读活动投影。渠道写附件缓存，回合按需读取。 | 状态与附件文件 0600，缓存目录 0700。 |
| `.bridge.lock`、`.dynamic-groups.json`、`group-context-cursors.json`、`group-carry-state.json` | 桥持有单实例锁。启用群功能后，桥和渠道记录动态群设置、上下文游标及跨批状态，心跳可读取群设置。 | Docker 中由运行用户持有，新建文件权限受 0077 掩码约束。 |
| `.agent-conversation-history.json` 及同名前缀的 `.transcript.jsonl`、`.transcript-assets/`、`.summary-archive.jsonl`、`.tool-results/` | 引擎提交会话历史，记忆组件和 worker 消费历史、归档或结果来生成上下文。 | 活跃历史及原始转录 0600，私有存储目录 0700。 |
| `.agent-conversation-history.json.memory-worker/`、`.agent-conversation-history.json.event-worker/`、`status-card/` | 引擎与 worker 推进后台任务。worker 生成快照、事件和状态卡，引擎回合读取可用产物。 | 私有目录 0700，按运行用户权限写状态文件。 |
| `.heartbeat/`、`.heartbeat-bridge/` | 引擎写自主回合与发布记录，桥写入口活动及投递回执，并经引擎接口确认发布。 | 目录 0700，心跳账 0600。 |
| `.agent-engine.sock`、`.agent-engine.lock`、`.agent-terminal-events.jsonl` | daemon 管理套接字与锁，桥和终端连接套接字，终端读取引擎事件。 | 运行用户访问，套接字、锁和事件文件 0600。 |
| `.agent-notification-checkpoint.json`、`.agent-notification-checkpoint.json.high-water` | 桥保存连续确认进度与待处理通知。引擎单独持久化事件号预留上界，每段最多 1000 个。 | 仅供运行用户读写。 |
| `.openrouter-usage.jsonl`、`.provider-timeline.jsonl` | 引擎的模型线路写用量与尝试诊断，部署维护时读取。 | Docker 中由运行用户持有，新建文件权限受 0077 掩码约束。 |

正常排空后，引擎封住发号器并尝试收回本次预留的余号。崩溃恢复时只作废能证明未使用的尾段。编号跳跃本身无法判定漏发或送达。旧账尚未核清时暂停发号。通知发送结果不明时转人工核对，包括发送接口返回 5xx 的情况。仍能从观察账重放的通知即使超过 1000 份，也保留匹配的回执。

切换前一并备份检查点、同名前缀的 `.ledger`、`.high-water`、整个 `.outbox` 交接目录和观察账。交接目录里的隐藏文件 `.waiting-*` 和对应的 `.new` 可能是未编号通知的唯一原件。回退到无法读取这些文件的版本前，先用当前版本完成交接或逐件人工核对。

Linux 引擎能读取进程身份时，锁文件写入含 `pid`、`boot_id` 和 `startTicks` 的 JSON。仍兼容纯 PID 锁。回收时用 `.reclaim` 协调并发，原回收进程已退出时其他进程可接手。

Docker 的监督控制套接字路径由 `deploy/docker/Dockerfile` 中的 `CONSOLE_SUPERVISOR_SOCKET` 指定，由监督进程创建，控制台用它查询状态与请求重启。临时目录 0700，套接字 0600。容器标准输出和错误由 Docker 管理。可选的记忆服务及其他独立服务使用各自的存储配置。

## 文件大小与模块索引

单个源码文件最多 500 行。按真实行数验收，超限时按职责拆分。下表也列出部署、文档和测试目录，便于从公开源码找到对应入口。

| 入口与核心 | 回合能力 | 服务与维护 |
| --- | --- | --- |
| [装配入口](modules/apps.md) | [模型线路](modules/providers.md) | [独立服务](modules/services.md) |
| [消息渠道](modules/channels.md) | [记忆](modules/memory.md) | [网页控制台](modules/console.md) |
| [引擎主干](modules/core.md) | [心跳](modules/heartbeat.md) | [监督进程](modules/supervisor.md) |
| [人格包](modules/persona.md) | [输出检查](modules/safety.md) | [共享代码](modules/shared.md) |
| [部署档案](modules/deploy.md) | [工具与绘图](modules/tools.md) | [测试与夹具](modules/test.md) |
| [文档](modules/docs.md) | | |
