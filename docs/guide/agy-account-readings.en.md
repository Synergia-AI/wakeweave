<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Engine account pool readings

[中文](agy-account-readings.md)

The Telegram control panel reads `agyMain.accounts` from `describe_models`. The section is omitted when AGY or its account pool is disabled. See the synthetic [agy-accounts-describe.json](../../test/fixtures/agy-accounts-describe.json) fixture.

## Top-level fields

| Field | Type | Meaning |
| --- | --- | --- |
| `enabled` | `true` | The account pool is enabled. |
| `switching` | Boolean | An account switch is in progress. |
| `active` | String or `null` | The active account ID, possibly `_main` outside the pool. |
| `pool` | Array | Pool accounts in configuration order. See the next table. |
| `accounts` | Array | The per-account model and current group cooldown view for older panels. |
| `lastSwitch` | Object or `null` | The latest switch result recorded in the pool, whether it succeeded or failed. |
| `busyUntil` | Unix milliseconds or `null` | When the pause for AGY-wide congestion ends. Returns `null` once it expires. |
| `usage` | Object | Quota summary for the active account. |

## Per-account readings

| Field | Type | Meaning |
| --- | --- | --- |
| `pool[].id`, `label` | String | Short account ID and display label. The label uses the short ID. For the reserved account `_main` outside the pool, the display label means “main account.” |
| `pool[].state` | Enum | In priority order, `needs-login`, `active`, `cooling`, `no-model`, `ready`. Cooldown and model compatibility are evaluated for the selected model. |
| `pool[].cooldowns` | Map | Active cooldowns by model group, with endpoints in Unix milliseconds. |
| `pool[].usage` | Object or `null` | The latest reading for this account. `null` until a reading is recorded. |
| `pool[].usage.at` | Unix milliseconds or `null` | Time of the latest successful reading. A failed refresh keeps the old timestamp and group data. |
| `pool[].usage.error`, `errorAt` | String and Unix milliseconds, each nullable | The reason and time of the latest failed reading. Cleared on success. |
| `pool[].usage.groups` | Array | Model groups and quota windows from the latest successful reading. |

`groups[].key` and `name` are strings. Recognized keys include `gemini`, `gemini-argon` and `third-party`. Other keys are derived from the reported group name. Each group has a `buckets` array. The window’s `id` and `window` are nullable strings. Common windows are `5h` and `weekly`. `remaining` is a fraction from 0 to 1 or `null`, and `resetAt` is Unix milliseconds or `null`. Display `0` as exhausted and `null` as unknown. Missing groups or windows are represented by empty arrays.

`accounts[]` has `id`, `label`, the booleans `active` and `needsLogin`, and the current model group’s `cooldownUntil` (ISO 8601 or `null`), `cooldownBasis` and `cooldownReason` (strings or `null`). `modelFit` is `true`, `false` or `"unknown"`. `models` is an array of strings or `null`. `modelsAt` is ISO 8601 or `null`.

`lastSwitch` contains `at` (Unix milliseconds or `null`), `from` (short account ID or `null`), `to` (short account ID), `reason` (`manual`, `quota`, `auth`, `early` or `model-missing`, with `null` possible in older stored state), `ok` (boolean), `detail` (string or `null`) and `ms` (number or `null`).

The top-level `usage` reports only the active account. It contains the boolean `enabled`, `account` (ID or `null`), `at`, `error` and `groups` in the same format. `describe_models` reads the recorded state. `refresh_agy_usage` refreshes the reading for the active account.
