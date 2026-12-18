<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# docs · 公开文档

[English](docs.en.md) · [返回架构与模块索引](../architecture.md) · [指南目录](../README.md)

## 职责

`docs/guide/` 为使用者和贡献者说明安装、配置、运行与模块边界。

## 对外契约

[指南目录](../README.md)是指南入口。架构页中英对应，并链接到各模块的接口、状态和测试说明。

## 状态归属

贡献者维护静态 Markdown 和 Mermaid 源。发布时由公开导出工具按清单复制。运行进程无需写入文档目录。

## 依赖与调用方

文档依据公开源码、部署示例与测试，主 README 和指南目录是读者的导航入口。

## 测试

`test/public/documentation.test.cjs` 核对链接、锚点与目录覆盖。`test/public/architecture.test.cjs` 核对架构引用、模块图和双语结构。
