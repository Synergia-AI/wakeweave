# providers · 模型供应端

[English](providers.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

处理 OpenAI-compatible 请求和 SSE，管理 AGY 的会话、执行与账号池，按线路配置路由和记录尝试。写卡和折叠也有专用请求适配器。

## 对外契约

API 主回合实现 `TurnProvider`。AGY 后端履行引擎调用接口。账号、回退及工具帮手使用各自的客户端协议。

## 状态归属

线路库持有部署根的 `stations.json` 与 `secrets/stations.json`，并读取 `config.json` 中的链设置。模型请求读取适用的凭据，记录用量和线路尝试。启用 AGY 后，模型会话与线路切换账采用引擎配置及部署档案中的状态位置。

仅登记账号不会生成快照。草稿保密、存放位置和关闭方法见[「他的屏幕」实况快照](../../agy-live-screen.md)。

状态卡按 `config.json` 的 `foldModelChain` 顺序选用已配置的后台站点。旧键 `statusCardModel`、`statusCardOpencodeModel` 可移除。状态 worker 启动时会报告仍存在的旧键。

## 依赖

依赖核心契约、请求上下文、部署档案和服务客户端。AGY 整轮适配复用记忆、工具和自主回合契约。

## 调用方

引擎组装模型后端，记忆使用折叠和写卡适配器。

## 测试

`test/offline/providers/` 覆盖模型线路状态、后台线路、AGY 切换账和回合增量，`test/public/station-library.test.cjs` 覆盖线路库。离线传输使用合成响应，不访问真实站点。

## 可替换点

API 通过 `openai-compatible/openai-compatible-turn-provider.js` 接入。后端选择在 `apps/engine/engine-backend.js`，账号边界在 `agy/accounts/agy-account-client.js`，折叠传输在 `helpers/fold-dispatch-adapter.js`。
