# memory · 会话记忆

[English](memory.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

`fold/` 折叠较早的历史，`cards/` 生成周期、事件和状态卡，`context/` 编译上下文，`recall/` 从本地文件提取关键词摘录或从可选记忆服务召回，`semantic/` 处理语义证据，`worker/` 排队处理后台任务。

## 对外契约

实现 `MemoryContext`、`MemoryRecall`、`ContextContributor` 和 `FoldPort`。入口通过 `recall/memory-service.js` 选择 none 或 http，按[记忆服务契约](../../../contracts/memory-service/README.md)注入工具与回合。本地扫描上限和外部检索配置见[记忆服务接线](../connect-memory.md)。

## 状态归属

读取核心历史、原始转录和收件活动。折叠维护归档，记忆和事件 worker 在部署根的历史附属队列推进作业并写卡片和上下文快照，状态 worker 写 `status-card/`。可选记忆服务保存自己的数据，桥引擎经召回端口取内容和上报回执。

## 依赖

使用核心历史和持久化契约，复用部分渠道、心跳和输出检查表示。摘要与写卡请求由装配层接到供应端，记忆服务由召回适配器访问。

## 调用方

引擎装配通过记忆端口取上下文，后台 worker 跑维护任务，心跳复用已准备的上下文。

## 测试

`test/offline/memory/` 测卡片保存、事件写卡和语义投影。`test/smoke/memory/recall/probe-recall-event.cjs` 是事件召回探针，需要单独运行。

## 可替换点

在 `context/turn-context-contributors.js` 装配上下文贡献器，在 `fold/history-fold-port.js` 接折叠端口。Hub 传输可在召回适配器边界替换。
