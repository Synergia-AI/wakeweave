# test · 验证与夹具

[English](test.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

`offline/` 按模块核对逻辑和契约。`public/` 核对说明、站点、安装器和发行锁，`smoke/` 是需要单独运行的探针。`verify:public` 的默认测试范围见下文。`helpers/` 和 `fixtures/` 提供可复用输入。

## 对外契约

测试以进程退出码和用例名报告结果。公开配置守护只需要示例资料和 Node 标准库。

## 状态归属

读取源码、公开导出锁和合成夹具。涉及文件和数据库的场景在测试临时目录生成状态，由用例清理。`test/public/documentation.test.cjs` 只读文件，`test/public/guide-commands.test.cjs` 还在临时目录用模拟命令验证指南步骤。

## 依赖

使用受测模块、可控时间、模拟端口和临时目录。

## 调用方

本地开发、CI 与发布验收使用这些结果。

## 测试

按[贡献指南](../../../CONTRIBUTING.md#本地测试)写入示例选择并安装示例档案。在公开快照运行 `npm run -s verify:public`，核对哈希锁并执行以下测试。

- `test/public/engine-assembly.test.cjs` 从示例选择装配共享模块、心跳资源和引擎，使用内存传输完成私聊回合并检查历史落盘。
- `test/public/documentation.test.cjs` 核对文档的相对链接、目录覆盖及双语 README 的结构和链接数。
- `test/public/architecture.test.cjs` 核对架构页引用、模块图集合及中英结构。
- 公开清单收录的 `test/offline/` 和 `shared/` 用例覆盖配置、持久化、传输、路由、记忆和共享协作。

所有用例都使用示例资料和合成传输。运行结果里会有少量跳过，每条都写明缺什么，例如上一版归档或系统允许的套接字监听，不影响结论。

## 可替换点

在独立子进程选择合成档案，通过核心端口注入假实现。优先复用同模块的已有夹具。
