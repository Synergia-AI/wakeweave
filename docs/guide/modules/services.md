# services · 独立服务

[English](services.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

`services/` 提供独立运行的协调、绘图、写卡和 AGY 帮手，以及 [WakeWeave 网页控制台](console.md) 的服务端与前端。

## 对外契约

按子服务使用 HTTP、套接字、命令行或作业文件。部署档案提供连接地址、工作目录与运行单元。

## 状态归属

协调服务写自身数据库，绘图服务写任务账、参考图和图稿，SOL 运行器消费请求文件并写响应，AGY 帮手读写账号或工作区状态。各服务读自己的部署伴随文件。控制台状态见[控制台模块](console.md#状态归属)。

## 依赖

独立安装时读取同部署的伴随配置，用共享模块或平台进程能力完成具体操作。

## 调用方

桥的协调客户端、绘图工具、写卡供应端和 AGY 账号及回退客户端使用服务接口。应用入口启动控制台，浏览器经其 HTTP 接口调用。

## 测试

`test/offline/console/` 核对控制台 HTTP 边界，`test/offline/tools/drawing/bridge-drawing-delivery.test.cjs` 核对桥到绘图的投递。

## 可替换点

替换服务时先保持客户端协议。协调调用从 `coord/client.cjs` 接入，绘图从 `tools/drawing/` 接入，AGY 通过对应的账号和回退客户端。
