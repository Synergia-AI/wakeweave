# 第三方署名和许可证

## 源码快照

桥与会话引擎共用一份公开源码快照。`public-export.lock.json` 按路径记录文件权限、大小和 SHA-256。两组移植的上游仓库和参照提交见下文「移植位置」；本次分发的具体内容可按锁中各文件的摘要定位。

| 来源 | 版权行 | 随包证据与 AGPL-3.0-only 兼容性 |
| --- | --- | --- |
| eggshell-memory | Copyright (c) 2026 蛋壳 & 墨安 | AGPL-3.0-only，与项目同许可。保留署名、改动说明及 [许可正文](LICENSE)，向远程交互用户提供相应版本的对应源码 |
| Codex-tg-Bridge | Copyright (c) 2026 Codex-tg-Bridge contributors | MIT，兼容。保留下列 11 份文件的原始署名和本页末尾的完整许可及免责声明 |

## 包依赖与外部环境

- **运行与分发**。公开 [package.json](package.json) 未声明运行、可选或对等依赖。7 份 Python 辅助脚本只导入标准库和同目录模块。快照没有 npm、pnpm 或 Python 包依赖锁，也没有捆绑安装目录。锁定的第三方包共 0 项，无随包 Apache NOTICE 待附。
- **开发与测试**。开发依赖 0 项。源码检查使用 Node.js 内置的 Acorn，持续集成工作流按提交引用外部构建工具，不分发工具本体。
- **宿主提供**。源码运行使用 Node.js 24 或 26，安装脚本的校验与解包使用 Python 3.9 或更新版本。可选写卡运行器从部署目录执行 `@openai/codex`，AGY 线路使用外部客户端。媒体处理可调用 `ffmpeg`、`ffprobe`、`textutil` 和部署侧的 Lottie 渲染器。这些程序的版本和许可随部署环境而定，打包它们前需另取同版许可、版权行和随附声明。
- **容器**。[Dockerfile](deploy/docker/Dockerfile) 固定 Node.js 基础镜像，[Compose](deploy/docker/compose.yaml) 的可选 HTTPS 配置固定 Caddy 镜像。源码包只含引用。分发镜像前需按各自摘要另核层内软件、版权、许可正文及随附声明。

## 移植位置

事件召回的证据窗口、日期出处约束和选择约束来自 eggshell-memory（[dankefox/eggshell-memory](https://github.com/dankefox/eggshell-memory)，参照提交 `ea1aed1dea9d8e3b12367621ab84f504ede0e289`，2026-09-07，移植时上游的最新版本），作者为蛋壳与墨安，版权与 AGPL-3.0-only 声明见 [事件召回实现](memory/recall/recall-event.js)。[LICENSE](LICENSE) 随本快照提供许可证全文。

[召回探针](test/smoke/memory/recall/probe-recall-event.cjs)也注明了这项移植的来源。[事件计划](memory/cards/event/memory-card-event-planning.js)、[状态裁决](memory/cards/status/status-card-adjudication.js)和[状态提案](memory/cards/status/status-card-proposals.js)沿用了同一做法，让模型只从给定编号里选，引文逐字核对。署名和许可同上。

以下文件含有来自 Codex-tg-Bridge 的 MIT 许可代码。上游仓库为 [SsssssSynqa/Codex-tg-Bridge](https://github.com/SsssssSynqa/Codex-tg-Bridge)，与本项目出自同一维护者；参照提交 `8d7a61afd3858239a8c3f723846c07ab41c8793b`（2026-08-30），表中三份上游文件自 `0c10fa92fdba9e0b38271642c5e68f4a1fbf13a3`（2026-08-03）起未再改动。源码头保留原始署名和 `AGPL-3.0-only AND MIT` 标识。

| 上游文件 | 随包源码 |
| --- | --- |
| `src/group-batcher.mjs` | [群消息合批](channels/telegram/group/group-batcher.cjs)、[群回复解析](channels/telegram/group/group-replies.cjs)、[优先级队列](core/session/priority-task-queue.js) |
| `src/rate-limit.mjs` | [群发送限流](channels/telegram/group/group-rate-limit.cjs) |
| `src/telegram-image-utils.mjs` | [图片入口](channels/telegram/media/image-utils.cjs)、[适配](channels/telegram/media/attachment-adapter.cjs)、[机器人接口](channels/telegram/media/attachment-bot-api.cjs)、[缓存](channels/telegram/media/attachment-cache.cjs)、[传输](channels/telegram/media/attachment-http.cjs)、[消息](channels/telegram/media/attachment-message.cjs)、[媒体类型](channels/telegram/media/attachment-mime.cjs) |

The event recall implementation and its probe credit eggshell-memory (AGPL-3.0-only). Event planning, status adjudication and status proposals follow the same approach of choosing only from given IDs and checking quotes word for word. The same credit and license apply to them. The upstream references are eggshell-memory at https://github.com/dankefox/eggshell-memory, commit ea1aed1dea9d8e3b12367621ab84f504ede0e289 (2026-09-07), and Codex-tg-Bridge at https://github.com/SsssssSynqa/Codex-tg-Bridge, commit 8d7a61afd3858239a8c3f723846c07ab41c8793b (2026-08-30), from the same maintainers as this project; the three Codex-tg-Bridge source files are unchanged since commit 0c10fa92fdba9e0b38271642c5e68f4a1fbf13a3. The table maps the MIT-licensed Codex-tg-Bridge sources to the files that incorporate them. See each source header and the MIT terms below. The package declares no npm dependencies. The public export lock records file modes, sizes and digests.

MIT License

Copyright (c) 2026 Codex-tg-Bridge contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
