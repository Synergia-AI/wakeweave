<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# AGY 管理 RPC 线协议样本

`frames.ndjson` 首行登记样本版本 1、各入口现有的读帧上限和默认等待时间。后续每行是一条独立 JSON 记录。`operation` 行给出请求、原始回包以及入口的投影或错误映射，`stream` 行描述字节到达方式和预期结果。样本全部使用合成数据。

桥仓的长连接客户端、引擎管理控制台的短连接 RPC 和引擎 daemon 共跑本样本。CLI 和桥共享长连接客户端。请求 ID 由各客户端生成，测试把样本中的 `fixture-request` 绑定到当次请求。控制台开始登记时省略空 payload。桥发送完整规范化 context，控制台发最小终端 context。分组 ACL 行直接测引擎和长连接，控制台的管理传输固定使用终端 context。

- 长连接有 5 秒首次握手期限和 1 秒重连间隔。本样本未为连接中的管理回包登记独立截止时间或帧大小上限，断开即拒绝该请求，重连后新请求可用。桥的长连接保留登记原始错误及消息。
- 控制台每次新建连接，默认从拨号起计 5 秒，查额度 60 秒，手动换号 300 秒。忽略超过 1 MiB 的帧并继续取下一帧，超时或断开返回空。控制台投影自己的登记字段和错误编号。
- 两个上限都按 LF 前的字节计。带 `bytes` 的用例在首条有效回包的最后一个字符与 LF 之间补 ASCII 空格，按字节切片后送入真实读帧逻辑。带 `thenNext` 的行随后发送不同的有效回包。分片用例从多字节字符内部切开，迟到回包与广播用各自的请求 ID。引擎的请求侧沿用 daemon 的逐行解析，从同一份样本核对分片输入、ACL、分派和回包。


## AGY management RPC fixtures

The first line of `frames.ndjson` records version 1, read limits and default waits. Each remaining line is a synthetic JSON record. `operation` records requests, raw responses and client projections or errors. `stream` records byte delivery and expected results.

The bridge’s persistent client, engine administration console’s short-lived client and engine daemon share the fixtures. The CLI shares the bridge client. Tests bind `fixture-request` to each generated request ID. The console omits an empty enrollment-start payload. The bridge sends a normalized context, the console a minimal terminal context. Group ACL cases run against the engine and persistent client. The other management transports use terminal context.

- The persistent client has a 5-second handshake and a 1-second reconnect interval. The fixture defines no separate management reply deadline or size limit for an established connection. Disconnection rejects the pending request. New requests can use the next connection. The bridge preserves enrollment errors and messages.
- The console opens a connection per request. From dialing, the default is 5 seconds, usage refresh takes up to 60 seconds, and manual account switching up to 300 seconds. It ignores frames over 1 MiB and continues reading. Timeout or disconnection gives an empty result. Enrollment fields and error codes use the console projection.
- Both limits count bytes before LF. Cases with `bytes` pad the first valid response with ASCII spaces before LF and feed byte slices to the readers. `thenNext` supplies a different valid response. Fragmentation splits a multibyte character. Late replies and broadcasts carry their own IDs. The daemon parses requests line by line to check fragments, ACLs, dispatch and responses.

