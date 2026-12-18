# persona · 人格包

[English](persona.en.md) · [返回架构与模块索引](../architecture.md)

## 职责

提供角色称谓、提示模板和界面用语。示例包可用作完整契约样板。

## 对外契约

CommonJS 入口具名导出 `personaPack`，其中 `section(name)` 返回主题值。

## 状态归属

示例从 `persona/example/` 加载，包只提供文案和模板。Docker 的控制台在部署根 `console/persona/` 写自定义包，以 `selection.json` 记录选项，由应用在启动时加载。

## 依赖

示例包只加载包内文件，主题字段和参数与核心调用方约定。

## 调用方

进程入口先装包，核心与渠道通过契约取主题。

## 测试

`test/offline/deploy/example-configuration.test.cjs` 用示例人格组装群回合。改过的文案按[人格包指南](../persona-pack.md#比较提示词快照)比较前后快照。

## 可替换点

选择器可载入另外的包。依照[人格包指南](../persona-pack.md)保持主题、字段和模板参数。
