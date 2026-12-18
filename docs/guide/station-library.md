<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 线路库与三条模型链

[English](station-library.en.md)

在控制台线路库中填写站名、OpenAI 兼容 API 的基址和密钥。使用不含凭据、查询参数或片段的 HTTP(S) 地址。保存时移除末尾斜杠和 `/chat/completions` 后缀，缺少 `/v1` 时自动补上。例如 `https://models.example.invalid/` 保存为 `https://models.example.invalid/v1`。站名会生成固定站键，改名后已保存的线路仍引用原站键。

验证依次请求 `GET /models`，以及需要时的 `POST /chat/completions`。第二次请求用你填的探测模型，只请求一个 token。验证单次请求的上限是 8 秒。模型清单端点缺失、返回的清单为空或不可用、权限受限时，可改用探测模型验证。控制台提示需要填写探测模型时，填一个该站支持的模型再验证。鉴权失败、限速、超时、网络故障和无效响应有独立错误分类。添加线路时，未通过验证的站也会保存，改地址、改密钥或重新验证后可恢复使用。

验证通过后，在主链、群聊链和后台链中选站和模型并排列顺序。主链需要 1 到 8 档。群聊首选和备选可用不同站，首选超时 `groupSlowTimeoutMs` 默认为 20000 毫秒，保存时填正整数毫秒。公开示例部署档案允许把已验证的线路库站用于后台链。已有环境凭据的内置站在列表里只读。保存后按部署方式重启引擎和已启用的后台工作进程，让它们重读配置。

在已保存的线路旁选择「改地址」，编辑当前接口地址，再点「保存并验证」。只改路径时会沿用保存的密钥。更换协议、主机或端口时，填写新地址的 API 密钥。若提示需要探测模型，在同一表单填入模型再提交，跨源重试时也要重新填密钥。新地址验证通过后才保存，站键和三条链里的引用继续沿用。验证失败时，原地址、密钥、模型和验证状态保持原样。通过 API 提交地址变更时适用相同规则。

新密钥验证成功后才保存。复验失败单独显示，站点沿用上次发布的配置。引擎启动时记录并跳过已保存主链中不可用的档位，其余线路顺序不变。

## 模型出站设置

验证和兼容模型回合默认屏蔽回环、私网、链路本地等敏感地址。部署者可在 `deployProfile.modelOutbound.allowHosts` 中列出明确允许的主机名或 IP 地址，例如 `['127.0.0.1', 'model.example.invalid']`。每次新建连接都会使用当次通过校验的 DNS 地址。

默认只跟随同源跳转。部署者可将 `redirects` 设为 `follow` 以允许跨源跳转，或设为 `manual` 以停在首个跳转响应。`verificationRedirects` 可单独设置控制台验证的跳转策略。所有连接的目标仍受地址策略约束。

在同一节以字节填写 `verificationBytes`（默认 1 MiB）、`errorBytes`（1 MiB）、`responseBytes`（32 MiB）和 `streamFrameBytes`（8 MiB）。这些限制按解码后的字节计数。流式回合同时检查单帧和累计字节，超限时整份候选按上游错误处理。

| 部署根内文件 | 内容与权限 |
| --- | --- |
| `stations.json` | 站名、地址、模型及验证结果，文件权限 `0600`。 |
| `secrets/stations.json` | 线路库密钥，目录权限 `0700`，文件权限 `0600`。控制台只显示密钥末尾至多四位的提示。 |
| `config.json` | 主链 `privateModelChain`、群聊 `groupModel` 与 `groupModelChain`、后台 `foldModelChain`。原有权限和其他配置字段继续保留。 |

代码入口为 `createStationLibrary({ root, verifier, now })` 和 `createChainSettings({ root, library })`，两者取同一个部署根。写入用同目录临时文件、同步、原子替换，再同步目录。三链保存带读取时的 `expectedRevision`，遇到版本冲突重新读取再保存。删除站点时，控制台提交 `usedBy(id)` 的结果，让线路库返回正在引用该站的链。
