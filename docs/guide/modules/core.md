# core · 会话核心

[English](core.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

核心负责配置与会话、回合和工具循环、历史、耐久入站和出站状态。`core/contracts/` 提供共享数据与依赖端口。

## 对外契约

`core/contracts/` 约定回合模型、输出、工具、记忆、绘图、折叠和配置接口。`core/session/` 提供 daemon 客户端。

## 状态归属

`core/config/` 读写部署配置，`core/history/` 写活动历史与原始转录。`core/durable/` 定义收件账与出站记录的读写，桥持有 Telegram 收件账实例并提交投递回执。`core/session/` 在 daemon 下提供进程间请求与结果协议。

## 依赖

核心使用标准库与自身实现。具体的模型与工具实现由入口装配，渠道投递通过回执衔接。

## 调用方

应用入口、渠道、心跳、记忆、工具和服务用核心的协议或状态表示。

## 测试

`test/offline/core/` 覆盖耐久账本、传输与回合尝试时间线，`test/public/engine-assembly.test.cjs` 核对示例装配。

## 可替换点

在引擎组装传入端口。响应格式通过 `core/turn/response-contract-registry.js` 登记，折叠由 `core/contracts/fold-port.js` 约定。
