<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# apps/supervisor · 监督进程

[English](supervisor.en.md) · [返回架构与模块索引](../architecture.md) · [Docker 安装](../install.md)

## 职责

`apps/supervisor/` 是 Docker 容器的应用入口，负责启动、停止和按职责重启子进程。

## 对外契约

`apps/supervisor/control-server.cjs` 的本地 Unix 套接字接受状态与重启请求。收到关停信号时，监督依次关闭进程，重启运行组时先排空桥的在途请求。

## 状态归属

首次启动写部署根的初始 `.env`、`config.json` 和配置的选择文件，读 `console/wizard.json` 决定何时启动运行组。在公开 Docker 布局下按 `deploy/docker/Dockerfile` 中的 `CONSOLE_SUPERVISOR_SOCKET` 创建控制套接字，目录为 0700，套接字为 0600。进程状态和重启退避保存在内存中。

## 依赖与调用方

Docker 调用监督入口。监督启动控制台、引擎、桥和三个 worker，复用部署路径、模型站点定义及私有文件读写。控制台通过其套接字获取状态和请求重启。

## 测试

`test/offline/supervisor/supervisor.test.cjs` 覆盖进程顺序、环境传递、退避和控制套接字。`test/offline/install/install.test.cjs` 覆盖安装器的 Compose 接线。
