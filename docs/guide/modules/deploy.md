# deploy · 部署档案

[English](deploy.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

管理本地选择和档案制品。安装器按档案生成进程旁的伴随配置，并可暂存服务单元。

## 对外契约

`deployProfile` 导出档案主题，包含路径、端点和可选的控制台与线路库配置。各档案的 `companions.json` 约定档案制品到安装位置的映射。Docker 入口在 `deploy/docker/`，安装和升级脚本在 `deploy/install/`。

## 状态归属

装档器读取选中的档案模板，写伴随文件和暂存服务单元。Docker 安装器写主机安装目录的 Compose 文件及项目选择，应用数据保存在挂载到 `/data` 的命名卷。

## 依赖

用应用层选择器解析选定的包目录，使用核心的部署字段契约验证入口。

## 调用方

桥、daemon、终端、worker 和独立服务读取各自的部署值和生成文件。

## 测试

`test/offline/deploy/example-configuration.test.cjs` 核对公开示例的安装与装配，`test/offline/install/install.test.cjs` 用夹具覆盖 Docker 安装与升级。

## 可替换点

用部署档案选择变量或本地 JSON 更换档案。见[部署档案指南](../deploy-profile.md)。
