<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 可选记忆服务 v1 / Optional memory service v1

[接入指南](../../docs/guide/connect-memory.md) · [Setup](../../docs/guide/connect-memory.en.md) · [JSON 请求和响应 / Wire examples](examples.json)

## 中文

引擎在启动时按 `memoryService.type` 选择实现。默认 `none` 保留桥内卡片、折叠和本地关键词摘录。外部检索返回空数组，外部工具不注册，直接调用写接口返回 `not_configured`。控制台显示未接记忆库。选择 `http` 后，桥向自备服务发送查询和显式写入，不上传历史库。服务负责持久化、授权和可见性筛选。

### 进程内接口

入口创建一个服务实例，自动召回、手动工具和阶段回执共用它。替换实现提供 type、base 和 adapter 标识，以及六个异步方法。search(params, options)、get(id, options)、watch(params, options) 和 receipt(traceId, body) 返回 {status, data}。status 对应下文状态码。未确认群场景时返回 data=null、contextConfirmed=false。options 包含 context，读取可附 timeoutMs、readSignal，自动召回另传 recallAdapter。读取中断时向调用方报告失败。remember(body, options) 返回 writeOutcome 和 result 或 error，可带心跳证据。health() 返回 backend、connection 和可选 mode、writable。未接服务时 backend=local、connection=null，已接入时 backend=hub、connection 为 connected、rejected 或 unavailable。

### 传输与调用

在 `baseUrl` 后追加表中路径，保留路径前缀。使用 UTF-8 JSON。可选 `token` 只在该连接发送为 `Authorization: Bearer <token>`，不跟随重定向。服务按凭据确定身份。搜索、读、写和穿戴请求必须有 `X-Hub-Context`，值为 `dm` 或 `group:telegram:<有符号十进制群号>`。服务应先鉴权再按场景过滤。群响应包括错误必须返回唯一、值相同的 `X-Hub-Effective-Context`，否则桥丢弃正文。拒绝访问用 401 或 403，不要退回私聊权限。

| 操作 | HTTP 与预算 | 数据 |
| --- | --- | --- |
| 检查 | GET `/api/search?q=connectivity-probe&mode=fts&limit=1`，再 GET `/api/status`，合计 2500 ms | 按 dm 探测，首个响应 2xx 且为 application/json 视为连通。可选状态返回 instance.mode 为 configured 或 example，writable 为布尔值。缺失显示写能力未知。 |
| 搜索 | GET `/api/search`，q 超过 300 个 Unicode 码点或有 context_lines 时 POST 同路径 | GET 查询参数或 POST JSON。主动搜索 intent=manual_search，mode=fts，limit 默认 8、最多 20，15 秒。自动召回 intent=auto_recall，limit=5，fts 3 秒，必要时补查 both 15 秒。 |
| 全文 | GET `/api/memories/{id}`，15 秒 | 200 返回 content，可带 owner、status、created_at。403/404 表示不可读。 |
| 写入 | POST `/api/memories`，120 秒 | content 为非空文本，category 默认 facts，importance 默认 5。见下表。 |
| 召回回执 | POST `/api/recall-traces/{trace_id}/receipts`，750 ms | 可选，2xx 即成功。按授权身份和 trace_id 关联原场景，不另带场景头。 |
| 穿戴扩展 | GET `/api/operator-state/watch`，15 秒 | 可选的只读 JSON，[查询样例](../interop/owner-watch/cases.json)。 |

自动召回带 `X-Hub-Recall-Adapter: engine_bridge` 和 recall_signal（history/question/none）。群话题窗用 context_lines（序列化的 JSON 字符串）、recall_focus 和 recall_gate（signal/window）。搜索返回 200 和 items、total。每项含 pool、正安全整数 id、content_preview，可带 owner、status、source_path、excerpt。自动召回仅渲染前五项中 pool=memory 且摘要非空的项。空命中返回空数组。首次 401、403、429、5xx 或连接失败不扩查，补查失败保留已有结果。

响应提供正整数 trace_id 且有实际渲染项时，回执带 adapter、stage、refs（只含渲染项的 pool 与 id）、roles=["dynamic_recall"]。阶段为 adapter_rendered 和 provider_submitted，失败时后者可附 failure_reason。回执失败不阻断回复。相同身份、trace、adapter、stage 和内容的重复确认应幂等，冲突返回 409。

### 写入判定

| writeOutcome | 判据 |
| --- | --- |
| stored | 201 或 200 且 outcome=recovered，均须正安全整数 memory_id。补登记不得同时带失败、冲突或人工复核标记。 |
| rejected | 409，至少一个代码且所有代码均为 duplicate_exact、similar_existing、duplicate_or_similar 或 duplicate_or_similar_private。私密重复无有效编号见下一行。 |
| manual_review | 上行含 duplicate_or_similar_private 且无有效编号。人工核对。 |
| unknown | 其余情况，包括 202 pending_reconciliation、非重复冲突、超时、网络中断、拒绝访问、异常响应或群确认缺失。 |

重复代码来自 error.code、code、conflict、outcome。错误可带 error.message。桥不自动重发写入或回执，查询的 both 是补充检索。写入没有客户端幂等键，服务应在授权身份与场景内对同一写入意图去重，返回稳定编号或明确冲突。结果不确定时先查后核，禁止盲重发。

## English

The bridge selects `memoryService.type` at startup. The default `none` keeps local cards, folding and keyword excerpts. External searches return no items, remote tools are absent and direct writes return `not_configured`. The console reports no connected service. With `http`, your service receives queries and explicit writes. It owns persistence, permissions and visibility. The bridge does not upload its history store.

### In-process interface

The entry point shares one instance across automatic recall, manual tools and receipts. Supply type, base, adapter and six async methods. search(params, options), get(id, options), watch(params, options) and receipt(traceId, body) return {status, data} using the codes below. Unconfirmed groups return data=null and contextConfirmed=false. Options carry context, optional timeoutMs and readSignal for reads, and recallAdapter for automatic search. Propagate aborted reads. remember(body, options) returns writeOutcome with result or error and optional heartbeat evidence. health() returns backend, connection and optional mode and writable. Local mode uses backend=local and connection=null. Remote mode uses backend=hub with connected, rejected or unavailable.

### Transport and operations

Append each path to `baseUrl`, retaining its prefix. Use UTF-8 JSON. The optional token travels only on that connection as `Authorization: Bearer <token>`. Redirects fail. Derive identity from authentication. Searches, reads, writes and watch requests carry `X-Hub-Context` set to `dm` or `group:telegram:<signed decimal ID>`. Authorize and filter by context. Every group response, including errors, must echo exactly one matching `X-Hub-Effective-Context` or the bridge discards the body. Deny access with 401 or 403. Never fall back to private access.

| Operation | HTTP and budget | Data |
| --- | --- | --- |
| Health | GET `/api/search?q=connectivity-probe&mode=fts&limit=1` then GET `/api/status`, 2500 ms total | Probe in dm. A 2xx application/json search response means connected. Optional instance.mode is configured or example and writable is boolean. Otherwise write capability is unknown. |
| Search | GET `/api/search`, POST to the same path for q over 300 Unicode code points or with context_lines | Query parameters or JSON. Manual intent=manual_search, mode=fts, limit defaults to 8 and caps at 20, 15 s. Automatic intent=auto_recall, limit=5, fts 3 s and optional both 15 s. |
| Read | GET `/api/memories/{id}`, 15 s | 200 with content and optional owner, status and created_at. 403/404 means unavailable. |
| Write | POST `/api/memories`, 120 s | Nonempty content. Defaults are facts for category and 5 for importance. |
| Recall receipt | POST `/api/recall-traces/{trace_id}/receipts`, 750 ms | Optional. Any 2xx succeeds. Bind to the original context by authenticated identity and trace ID. No context header. |
| Watch extension | GET `/api/operator-state/watch`, 15 s | Optional read-only JSON. See [examples](../interop/owner-watch/cases.json). |

Automatic queries add `X-Hub-Recall-Adapter: engine_bridge` and recall_signal (history/question/none). Group windows add context_lines (a JSON string), recall_focus and recall_gate (signal/window). Return 200 with items and total. Each item has pool, positive safe integer id and content_preview. Optional fields include owner, status, source_path and excerpt. Automatic recall uses only nonblank memory previews from the first five entries. Return an empty array for no matches. No expansion follows 401, 403, 429, 5xx or a transport failure. Failed expansion preserves lexical hits.

A positive integer trace_id and rendered evidence enable receipts with adapter, stage, refs (pool and id of rendered items only) and roles=["dynamic_recall"]. Stages are adapter_rendered and provider_submitted. The latter may include failure_reason. Receipt failure does not block replies. Accept identical receipts for the same identity, trace, adapter and stage idempotently. Return 409 for conflicting content.

### Write outcomes

| writeOutcome | Rule |
| --- | --- |
| stored | 201 or 200 with outcome=recovered. Both require a positive safe integer memory_id. Recovery must be free of errors, conflicts and review flags. |
| rejected | 409 with one or more codes, all in duplicate_exact, similar_existing, duplicate_or_similar or duplicate_or_similar_private, except the case below. |
| manual_review | The preceding set includes duplicate_or_similar_private without a valid ID. Check manually. |
| unknown | All other results including 202 pending_reconciliation, other conflicts, timeouts, disconnects, denial, invalid responses and unconfirmed group writes. |

Codes come from error.code, code, conflict and outcome. Errors may include error.message. The bridge never automatically retries writes or receipts. The optional both query supplements search. There is no client idempotency key. Deduplicate the same write intent within the authorized identity and context and return a stable ID or explicit conflict. Search and reconcile uncertain results before any manual resubmission.
