<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# AGY live snapshot v1 (“His screen”)

[中文](agy-live-screen.md) · [AGY enrollment](guide/agy-enrollment.en.md)

## When to expect a file

The executor writes the latest frame only when a tracked AGY turn reaches drafting. Enrollment alone and ordinary API chat do not create a snapshot. It may contain unpublished drafts, thought fragments and tool status. Check only permissions, timestamps and status. Keep the file out of public logs. Check Telegram and delivery receipts for delivery.

- Look for `.agy-live-screen.json` in the deployment root by default (`/data` in Docker). It sits beside the AGY state file. If `agyMain.stateFile` is set in `config.json`, look in its parent directory. Otherwise the state file follows the conversation history directory.
- The runtime user writes the file with mode 0600. At startup the executor reads the previous frame to mark interruptions. The bundled web console does not display it. A separately authorized local viewer with file access can reopen it every 4 seconds, parse a newline-terminated UTF-8 JSON object and render plain text. Read turn history separately from `.agy-rounds.jsonl`.
- To hide the display, stop the viewer’s live reads or remove its mount. There is no separate switch for writing. To stop new frames, verify the API route and switch every AGY route to API. To disable the executor completely, preserve account settings, set `agyMain.enabled` to `false` in `config.json` and restart the engine and bridge (`docker compose restart app` in Docker). This also disables associated AGY features. The old snapshot remains. Deleting it cannot prevent future writes.
- Viewers should show “unavailable” for missing or corrupt data. At startup a missing file is skipped and a parse failure produces a diagnostic only. A later turn can replace it. The snapshot is never replayed as input. Write failures do not block replies.

## Fields

| Field | Meaning |
|---|---|
| `v` | Integer 1 |
| `turnId` | Startup ID and process-local turn number separated by a colon. Match a nonempty turn ID in the turn log. Connection failure can precede assignment and records can arrive after the final frame. |
| `entry` | `dm`, `terminal`, `heartbeat` or `group` |
| `attempt` | Starts at 0 before the main prompt. Each send, including redraws and account switches, increments this value and resets all three fragment types. |
| `status` | See below. |
| `startedAt`, `updatedAt` | Turn budget start and frame sampling time |
| `endedAt` | null while running, otherwise equal to `updatedAt`. Recovery uses the time the interruption was detected. |
| `expiresAt` | 10 seconds after `updatedAt` while running, otherwise null. All timestamps use UTC ISO 8601 with milliseconds, e.g. `2026-12-12T08:01:02.003Z`. |
| `text`, `thought` | ACP draft and thought tails, initially empty strings. Raw fragments can include retry notices and discarded material. |
| `tools` | Up to 24 entries in ascending order of last update. Only `name`, `kind` and `status` are kept as strings or null. Missing or non-string upstream status becomes null. |
| `truncated` | Boolean flags for omissions in `text`, `thought` and `tools` |

## Status and reading

| Status | Meaning |
|---|---|
| `running` | Preflight passed. Connecting, generating, waiting for tools or evaluating a draft. |
| `completed` | Draft accepted. Check `committed` in the turn record for history persistence. |
| `error` | Connection or generation failure, timeout, rejected draft or API fallback. API continuation does not extend the snapshot. |
| `stopped` | Shutdown, yielding, explicit abort or upstream cancellation. Deadline cancellations count as errors. |
| `interrupted` | At startup the executor found a running frame and marked it interrupted. |

Show activity only while `status` is `running` and the current time precedes `expiresAt`. Show a stale frame as interrupted or disconnected until a fresh one arrives, including after a crash, failed final write or rollback. Treat missing or unreadable files, invalid JSON, files over 128 KiB and unknown versions or malformed fields as unavailable. Turn records are still independent.

Use one engine per directory. The newest concurrent turn owns the screen. Earlier turns continue replying and recording independently. Intermediate drafts, short turns and previous final frames can be missed. Replace whole frames by `turnId` and `attempt`. Never splice frames or order different startups by turn number. Direct API output, window handoffs and preparatory material are excluded.

## Limits and writing

- Text and thought each keep the last 8,192 UTF-16 code units. Incomplete boundary pairs are dropped and internal malformed units replaced with U+FFFD. Overflow sets the corresponding flag. The separate thought archive retains full text.
- Repeated `toolCallId` updates replace the previous entry and move it to the end. The oldest entry drops out after 24. Empty, non-string or over-256-unit IDs are ignored. Name, kind and status keep the first 96, 32 and 32 units with incomplete characters replaced by U+FFFD. Skips, evictions and clipping set `truncated.tools`. IDs, titles, arguments, results, input prompts and exception objects are excluded.
- Initial and final writes are requested immediately. Intermediate frames refresh every 1,500 ms even without new fragments. Two ring buffers use 32 KiB total. Each path has at most one timer, one open temporary file, one active and one pending write. Slow disks keep only the latest pending frame. Generation does not wait.
- The executor exclusively creates `.agy-live-screen.json.tmp` with mode 0600, closes it after writing and renames it over the snapshot. Ignore the temporary file. On failure it cleans up its own temporary file and logs at most one fixed diagnostic per turn. A failed final write gets one retry unless superseded. Shutdown waits concurrently for up to 500 ms within the executor’s shutdown budget.
- Startup cleans the dedicated temporary file and marks only running v1 frames interrupted. Final frames stay until replaced. Conflicts with configured history, state, turns, thoughts or window input preserve the original files and log a diagnostic. Snapshot writing does not emit terminal events, consume notification sequence numbers or change tool delays or reply callback timing.
