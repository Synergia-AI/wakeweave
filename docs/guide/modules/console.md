<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# services/console · 网页控制台

[English](console.en.md) · [返回架构与模块索引](../architecture.md) · [控制台使用指南](../console.md)

## 职责

`services/console/` 管理 WakeWeave 的首次设置、模型线路、人格和引擎运行状态。

## 对外契约

`apps/console/index.cjs` 启动 HTTP 服务，供浏览器读取界面与调用 `/api/v1/`。控制台经引擎接口读取 AGY 号池，按部署选择引擎控制适配器。Docker 使用本地监督套接字。

## 状态归属

写部署根下 `console/auth.json`、`console/wizard.json`、`console/preferences.json` 与 `console/persona/`。Telegram 设置更新 `.env` 和 `config.json`，人格选择更新 `selection.json`，站点与密钥由线路库接口读写。控制台私有目录为 0700，生成的文件为 0600。

## 依赖与调用方

控制台依赖部署档案、线路库、引擎接口和可选的监督进程。装配入口启动服务，浏览器调用其 HTTP 接口。

## 测试

`test/offline/console/` 覆盖设置、认证与 AGY 接口，`test/offline/services/console/` 核对前端状态及假接口。公开套件还测线路库的 HTTP 接口。
