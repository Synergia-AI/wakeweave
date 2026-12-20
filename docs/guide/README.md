<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave 文档目录

[English](README.en.md)

## 装

- [Docker 安装](install.md)涵盖下载验真、首次安装、首次向导、本机和远程访问、群聊与心跳验收、备份、升级、退回旧版和卸载。 [English](install.en.md)
- [让 AI 陪你安装](../setup-with-ai.md)把安装、验证和报错排查分成可以逐步完成的操作。 [English](../setup-with-ai.en.md)
- [可选接入自己的记忆服务](connect-memory.md)介绍本地模式和 [HTTP 契约](../../contracts/memory-service/README.md)。 [English](connect-memory.en.md)
- [同宿主部署](same-host.md)说明原生进程和容器怎样访问服务。 [English](same-host.en.md)

## 配

- [线路库与三条模型链](station-library.md)说明怎样验证站点、选择模型，并给主链、群聊链和后台链安排线路。 [English](station-library.en.md)
- [AGY 账号登记](agy-enrollment.md)说明怎样部署登录帮手、在运行中收号并排查登记失败。 [English](agy-enrollment.en.md)
- [「他的屏幕」实况快照](../agy-live-screen.md)说明文件位置、权限、过期判断和停用方法。 [English](../agy-live-screen.en.md)
- [自定义部署档案](deploy-profile.md)说明怎样选择运行路径和端点，并生成服务伴随文件。 [English](deploy-profile.en.md)

## 用

- [网页控制台](console.md)说明首次领取、日常设置、AGY 账号管理和引擎控制。 [English](console.en.md)
- [AGY 号池读数](agy-account-readings.md)解释在用状态、冷却、额度窗口及未读取的值。 [English](agy-account-readings.en.md)

## 改

- [AI 架构与代码地图指南](../ai-guide.md)面向 AI 编程助手与开发者，一次讲清进程拓扑、功能到文件索引、核心数据流、RPC 协议、状态文件与运行时不变量。 [English](../ai-guide.en.md)
- [自定义人格包](persona-pack.md)说明怎样改称呼、提示和语气，以及如何核对修改后的快照。 [English](persona-pack.en.md)
- [架构与模块索引](architecture.md)给出桥、引擎和服务间的调用关系与核心契约。
- [英文架构导览](architecture.en.md)介绍系统的数据流和各模块共用的接口。
- [apps · 进程入口与装配](modules/apps.md)列出桥、引擎、终端和后台进程的装配入口。 [English](modules/apps.en.md)
- [channels · 消息渠道](modules/channels.md)说明 Telegram 和终端如何构造输入、投递消息并返回回执。 [English](modules/channels.en.md)
- [core · 会话核心](modules/core.md)说明回合、历史、耐久状态和核心模块契约。 [English](modules/core.en.md)
- [deploy · 部署档案](modules/deploy.md)介绍部署选择、安装制品及进程如何读取它们。 [English](modules/deploy.en.md)
- [docs · 公开文档](modules/docs.md)说明指南导航与公开文档校验。 [English](modules/docs.en.md)
- [heartbeat · 自主回合](modules/heartbeat.md)介绍心跳触发、自主回合及投递接口。 [English](modules/heartbeat.en.md)
- [memory · 会话记忆](modules/memory.md)介绍会话折叠、卡片、上下文及外部记忆召回。 [English](modules/memory.en.md)
- [persona · 人格包](modules/persona.md)说明人格主题的接口以及进程如何选包。 [English](modules/persona.en.md)
- [providers · 模型供应端](modules/providers.md)介绍模型请求、路由、备用策略和 AGY 边界。 [English](modules/providers.en.md)
- [safety · 输出检查与投递复核](modules/safety.md)说明上游模板检测、重抽与投递复核的分工。 [English](modules/safety.en.md)
- [services · 独立服务](modules/services.md)列出协调、绘图、写卡和 AGY 帮手的连接方式。 [English](modules/services.en.md)
- [services/console · 网页控制台模块](modules/console.md)说明 HTTP 接口、持久化和进程控制接线。 [English](modules/console.en.md)
- [shared · 共享模块](modules/shared.md)介绍共享模块的查找顺序及兼容键。 [English](modules/shared.en.md)
- [apps/supervisor · 监督进程](modules/supervisor.md)说明容器子进程生命周期和控制套接字。 [English](modules/supervisor.en.md)
- [test · 验证与夹具](modules/test.md)说明公开与维护测试的范围和夹具使用方式。 [English](modules/test.en.md)
- [tools · 模型工具](modules/tools.md)解释引擎如何选择和调用记忆、搜索、文件及绘图工具。 [English](modules/tools.en.md)

## 排错

- [Docker 升级日志说明](install.md#升级日志说明)解释通知补收和记忆 worker 的票据对账。 [English](install.en.md#upgrade-log-messages)
- [发布流程](../release.md)写给仓库维护者，涵盖公开导出、标签、附件验收和撤版。 [English](../release.en.md)
