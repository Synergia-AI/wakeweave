# apps · 进程入口与装配

[English](apps.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

`apps/` 装配各个进程。`apps/bridge/` 接 Telegram，`apps/engine/` 提供对话后端与 daemon，`apps/terminal/` 提供终端入口，`apps/workers/` 驱动记忆、事件卡和状态卡，`apps/console/` 与 `apps/supervisor/` 提供控制台与监督入口，`apps/scripts/` 提供维护命令。

## 对外契约

桥和 daemon 使用引擎调用接口与本地套接字协议。仓库根入口负责转发启动。

## 状态归属

各入口读取部署根的 `config.json`、适用的环境文件与部署选择。桥持有轮询游标和 Telegram 收件账，引擎持有会话与事件账，worker 持有各自的后台产物。持久化操作由装入的渠道、核心、记忆和服务模块执行。

## 依赖

依赖渠道、核心契约、选定的人格和档案，以及实际安装的模型、记忆、工具和安全实现。

## 调用方

Docker 监督、系统服务单元、终端用户和维护命令调用这些入口。

## 测试

`test/public/engine-assembly.test.cjs` 覆盖示例装配，`test/offline/apps/` 覆盖桥的收信周期、启动提示和记忆服务接线。

## 可替换点

从 `apps/engine/composition/turn-ports-composition.js` 找回合适配器，从 `apps/engine/engine-backend.js` 找后端分派。桥传入同进程引擎或 daemon 客户端。
