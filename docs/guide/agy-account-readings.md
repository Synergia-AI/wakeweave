# 引擎号池读数契约

[English](agy-account-readings.en.md)

Telegram 配电面板读取 `describe_models` 的 `agyMain.accounts`。引擎未启用 agy 或号池时，该节省略。合成夹具见 [agy-accounts-describe.json](../../test/fixtures/agy-accounts-describe.json)。

## 顶层字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `enabled` | `true` | 号池已启用 |
| `switching` | 布尔 | 有换号操作在途 |
| `active` | 字符串或 `null` | 现役号 ID。也可为池外的 `_main`，或为 `null` |
| `pool` | 数组 | 每个池内账号依配置顺序排列，见下表 |
| `accounts` | 数组 | 兼容旧面板的每号模型和当前组冷却视图 |
| `lastSwitch` | 对象或 `null` | 最近一次记入号池的换号结局，可能成功或失败 |
| `busyUntil` | Unix 毫秒或 `null` | agy 全线拥挤暂缓结束时刻。到期后返回 `null` |
| `usage` | 对象 | 当前现役号的额度读数摘要 |

## 每号读数

| 字段 | 类型 | 含义 |
|---|---|---|
| `pool[].id`、`label` | 字符串 | 短号 ID 和显示标签。标签取短号 ID，池外 `_main` 的显示名为「大号」 |
| `pool[].state` | 枚举 | 按优先级为 `needs-login`、`active`、`cooling`、`no-model`、`ready`。冷却与模型匹配按当前所选模型判定 |
| `pool[].cooldowns` | 字典 | 仍有效的冷却，键为模型组，值为截至时刻的 Unix 毫秒 |
| `pool[].usage` | 对象或 `null` | 此号的最近读数。尚无读数记录时为 `null` |
| `pool[].usage.at` | Unix 毫秒或 `null` | 最近一次成功读数的时点。失败时保留旧时点和旧组数据 |
| `pool[].usage.error`、`errorAt` | 字符串／Unix 毫秒，各可为 `null` | 最新一次失败的原因和时点。成功后清空 |
| `pool[].usage.groups` | 数组 | 最近一次成功读数的模型组及额度窗口 |

`groups[].key` 和 `name` 都是字符串。已识别的组键为 `gemini`、`gemini-argon`、`third-party`。其他键由原报告组名决定。每组有 `buckets` 数组，窗口的 `id`、`window` 为可空字符串，常见窗口是 `5h`、`weekly`。`remaining` 为 0 到 1 的比例或 `null`，`resetAt` 为 Unix 毫秒或 `null`。界面应保留 `0`（读到已用尽）和 `null`（读不到）的区别。无组或窗口时对应数组为空。

`accounts[]` 的字段为 `id`、`label`、布尔值 `active` 和 `needsLogin`、当前模型组的 `cooldownUntil`（ISO 8601 或 `null`）及 `cooldownBasis`、`cooldownReason`（字符串或 `null`）。`modelFit` 为 `true`、`false` 或 `"unknown"`，`models` 为字符串数组或 `null`，`modelsAt` 为 ISO 8601 字符串或 `null`。

`lastSwitch` 字段为 `at`（Unix 毫秒或 `null`）、`from`（短号 ID 或 `null`）、`to`（短号 ID）、`reason`（`manual`、`quota`、`auth`、`early`、`model-missing`，旧盘可能为 `null`）、`ok`（布尔）、`detail`（字符串或 `null`）、`ms`（数字或 `null`）。

顶层 `usage` 只读现役号视图，包含布尔值 `enabled`、`account`（ID 或 `null`）、`at`、`error` 和同形的 `groups`。`describe_models` 只读取这份状态。`refresh_agy_usage` 沿原有接口刷新现役号。
