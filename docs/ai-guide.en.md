<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave AI Architecture & Codebase Map Guide

[中文](ai-guide.md) · [README](../README.en.md) · [Architecture](guide/architecture.en.md) · [Documentation Index](guide/README.en.md)

This guide is written specifically for **AI coding agents and engineering collaborators** reading, modifying, extending, or debugging the WakeWeave codebase. If you are only walking an operator through Docker installation step by step, use [Set up with your AI](setup-with-ai.en.md) instead.

After reading this page, you should be able to answer five questions in under three minutes: **which processes make up the system, which exact file owns any feature, how messages and thought chains flow end to end, which state ledgers and invariants must never be broken, and how to verify changes completely offline.**

---

## 1. 30-Second System Overview & Hard Constraints

| Dimension | Fact |
| --- | --- |
| Three-layer naming | **WakeWeave**: overall framework; **WakeWarp**: the multi-backend agent runtime and message bridge in this repository; **WakeWeft**: the built-in continuity memory system (rolling folding, daily/weekly/event cards, semantic verification), requiring no external database. |
| Core design | **One persona, one continuous history**: private chats, groups, terminal sessions, and autonomous heartbeats all share the same engine history while execution backends (OpenAI-compatible APIs ↔ AGY CLI sessions) can be hot-swapped seamlessly. |
| Runtime stack | The default public runtime uses pure **Node.js 24 / 26 standard library** (no third-party `node_modules`) for zero-dependency deployment; custom forks may extend as needed. |
| Key boundaries | Local state and secret files default to `0600` (private dirs `0700`); core modules stay one-way layered to prevent circular init; upstream repo style conventions are optional for forks (see Section 8). |
| Default timezone | Cards, heartbeats, and alarms operate in **UTC+8** by default. |
| Scope | One deployment serves one Telegram bot and one owner. |

---

## 2. Process Topology & Entry-Point Map

WakeWeave runs in three topologies: **in-process mode** (lightweight/dev where the bridge embeds the engine directly), **local daemon mode** (native systemd/launchd where processes communicate over `.agent-engine.sock` under the deploy root), and **Docker supervisor mode** (`apps/supervisor/index.cjs` manages all child processes under umask `0077` and exposes status/restart controls to the web console).

| Public Entry File | Assembly Module | Responsibility |
| --- | --- | --- |
| `agent-engine.js` | `apps/engine/agent-engine.js` | Session engine daemon: owns conversation history, model chains, AGY executor, thought translation, heartbeat controller, and `.agent-engine.sock` RPC server |
| `bridge.js` | `apps/bridge/bridge.js` | Telegram bridge: long polling, durable inbox/outbox ledgers, group batching, owner commands, heartbeat delivery, and thought-bubble delivery |
| `agent-terminal.js` | `apps/terminal/agent-terminal.js` | Local terminal client: connects over `.agent-engine.sock` to chat and run admin operations on the same engine |
| `agent-memory-worker.js` | `apps/workers/agent-memory-worker.js` | Background memory worker: consumes committed history, performs rolling folds, writes daily and weekly cards |
| `agent-event-worker.js` | `apps/workers/agent-event-worker.js` | Event & semantic worker: extracts event cards, semantic memories, and runs evidence verification |
| `agent-status-worker.js` | `apps/workers/agent-status-worker.js` | Status-card worker: maintains owner status cards compiled into turn context |
| `agy-tools-mcp-shim.cjs` | `providers/agy/tools/agy-tools-mcp-shim.cjs` | MCP tool shim allowing AGY CLI sessions to safely invoke memory search, file reading, diary, search, and drawing tools |
| `apps/console/index.cjs` | `services/console/server/index.cjs` | Web console HTTP server (default `127.0.0.1:8787`): first-run wizard, station library, persona packs, AGY pool controls |
| `apps/supervisor/index.cjs` | `apps/supervisor/processes.cjs` | Container supervisor: child-process lifecycle, `0077` umask, and console control socket |

---

## 3. Repository Top-Level Directory Map (14 Modules)

| Top Directory | Core Responsibility | Key Subdirectories |
| --- | --- | --- |
| `apps/` | Process entry points, engine/bridge assembly, supervisor, ops & test scripts | `apps/engine/` (daemon, RPC, `composition/`), `apps/bridge/`, `apps/workers/`, `apps/supervisor/`, `apps/terminal/`, `apps/console/`, `apps/scripts/` |
| `channels/` | Channel adapters (Telegram & terminal) | `channels/telegram/commands/` (owner DM commands), `channels/telegram/group/` (batching/limits/delivery), `channels/telegram/media/` (attachments/images/Lottie), `channels/telegram/transport/` (poller/router/outbox/thought bubbles), `channels/terminal/` |
| `core/` | Core engine abstractions & durable primitives (no imports from upper layers) | `core/contracts/` (lowest-layer pure contracts), `core/config/` (`deploy-root.js` & policies), `core/durable/` (durable inbox & outbox), `core/history/`, `core/session/` (`agent-engine-client.js`), `core/turn/`, `core/transport/`, `core/text/`, `core/time/` |
| `providers/` | Model stations & execution backends | `providers/openai-compatible/` (HTTP/SSE transport), `providers/routing/` (multi-chain routing & probing), `providers/helpers/` (fold dispatch & background fetch), `providers/agy/` (`executor/`, `acp/`, `accounts/`, `thoughts/`, `tools/`) |
| `memory/` | WakeWeft continuity memory system | `memory/context/` (prompt compiler), `memory/fold/` (rolling fold), `memory/cards/` (daily/weekly/event cards), `memory/semantic/` (extraction & verification), `memory/recall/` (local & external HTTP recall), `memory/worker/` (ticket reconciliation) |
| `heartbeat/` | Autonomous heartbeat subsystem | `heartbeat/alarm/`, `heartbeat/burst/`, `heartbeat/controller/`, `heartbeat/core/`, `heartbeat/experience/`, `heartbeat/mind/`, `heartbeat/policy/`, `heartbeat/publication/`, `heartbeat/round/` |
| `safety/` | Output review & delivery verification | Upstream refusal template detection, redraw policy, wrapper-leak guards, delivery review |
| `tools/` | Model tools & security policies | Memory search, code search, read-file, diary, `tools/drawing/`, plus `tools/shell-policy.cjs` and `tools/tool-policy.cjs` write boundaries |
| `persona/` | Persona pack system | `persona/example/` (built-in example pack), `persona/handover/` (window transition templates) |
| `services/` | Standalone & companion services | `services/console/` (web console), `services/coord/` (cross-host coordination), `services/drawing-service/`, `services/agy-helpers/` (login/switch helpers), `services/sol-runner/` |
| `shared/` | Cross-channel pure modules | `shared/bot-limits/`, `shared/downtime/`, `shared/group-flow/`, `shared/owner-care/`, `shared/stickers/` |
| `contracts/` | Public cross-repo interface contracts | `contracts/memory-service/` (external memory HTTP contract), `contracts/interop/` (AGY admin RPC & recall interop fixtures) |
| `deploy/` | Container build, installer template & deployment profiles | `deploy/docker/`, `deploy/install/` (`install.sh` template), `deploy/profiles/` |
| `test/` | Public contract gates, offline unit suites & smoke tests | `test/public/`, `test/offline/`, `test/smoke/`, `test/fixtures/`, `test/helpers/` |

---

## 4. Feature-to-File Precision Map (Where to Look First)

| Feature or Issue Area | Primary Entry File | Key Collaborating Modules |
| --- | --- | --- |
| Telegram long polling & `offset` advancement | `channels/telegram/transport/bridge-telegram-poller.cjs` | `channels/telegram/transport/poll-watchdog.js`, `core/durable/durable-inbox.js` |
| DM admission, routing & outbound retry | `channels/telegram/transport/bridge-message-router.cjs` | `channels/telegram/transport/bridge-private-message.cjs`, `channels/telegram/transport/bridge-outbound-messages.cjs` |
| Durable inbox & compressed block ledgers | `core/durable/durable-inbox.js` | `apps/bridge/bridge-inbox-runtime.cjs`, `apps/scripts/cutover/inbox-v1.cjs` |
| Owner DM admin commands (model/backend/reset/rewind/flow) | `channels/telegram/commands/bridge-admin-commands.cjs` | `bridge-model-commands.cjs`, `bridge-backend-command.cjs`, `bridge-session-commands.cjs`, `bridge-flow-command.cjs` |
| Owner DM AGY thought-toggle command `/agent_thought` | `channels/telegram/commands/bridge-thought-command.cjs` | `providers/agy/thoughts/thought-delivery-config.js`, `apps/engine/agent-engine-rpc.js` |
| Group batching, rate limits, cross-batch carry & delivery | `channels/telegram/group/group-batcher.cjs` | `bridge-group-ingress.cjs`, `group-rate-limit.cjs`, `group-carry.js`, `bridge-group-delivery.cjs`, `shared/group-flow/` |
| Attachments, images, quoted images & Lottie stickers | `channels/telegram/media/attachment-adapter.cjs` | `attachment-budget.cjs`, `quoted-images.cjs`, `sticker-lottie.cjs`, `apps/bridge/bridge-lottie-renderer.cjs` |
| Foreground turn execution & context compilation | `core/turn/foreground-turn.js` | `core/turn/foreground-turn-context.js`, `apps/engine/composition/turn-ports-composition.js` |
| OpenAI-compatible stations, chains & probing | `providers/routing/engine-provider-registry.js` | `providers/routing/provider-configuration.js`, `providers/openai-compatible/openai-compatible-turn-provider.js` |
| AGY main executor (API/AGY switching, redraw, rewind, live screen) | `providers/agy/executor/agy-main-executor.js` | `agy-turn-attempt.js`, `agy-turn-settle.js`, `agy-segment-sender.js`, `agy-rewind-client.js`, `agy-admin.js` |
| AGY ACP transport & session protocol | `providers/agy/acp/agy-acp-client.js` | `agy-acp-connection.js`, `agy-acp-rpc.js`, `agy-acp-turns.js`, `agy-goal-guard.js` |
| AGY account pool, quota reads & live enrollment | `providers/agy/accounts/agy-account-pool.js` | `agy-account-switch.js`, `agy-account-usage.js`, `agy-enrollment-pool.js`, `services/agy-helpers/` |
| AGY thought head-start parallel translation & soft-refusal fallback | `providers/agy/thoughts/thought-translator.js` | `thought-delivery-runtime.js`, `thought-delivery-config.js`, `providers/routing/provider-configuration.js` |
| AGY thought silent DM collapsible bubble delivery | `channels/telegram/transport/thought-bubble-sender.cjs` | `apps/bridge/bridge-engine-host.cjs`, `apps/engine/agent-engine.js`, `core/session/agent-engine-client.js` |
| WakeWeft memory: history, folds, daily/weekly/event cards | `memory/context/turn-memory-context.js` | `memory/fold/history-fold-port.js`, `memory/cards/`, `memory/semantic/`, `apps/workers/` |
| Optional external memory service HTTP client | `memory/recall/hub-memory-transport.js` | `memory/recall/memory-service.js`, `contracts/memory-service/README.md` |
| Autonomous heartbeat, alarms, bursts & outbox | `heartbeat/controller/heartbeat-controller.js` | `heartbeat/alarm/`, `heartbeat/round/heartbeat-round-executor.js`, `heartbeat/publication/heartbeat-outbox.js` |
| Upstream refusal detection, redraw & delivery review | `safety/provider-output-review.js` | `safety/candidate-output.js`, `safety/group-refusal.js`, `safety/provider-wrapper-leak.js`, `apps/bridge/bridge-delivery-review.cjs` |
| Model tools & shell/file security policies | `tools/bridge-tool-registration.js` | `tools/shell-policy.cjs`, `tools/tool-policy.cjs`, `tools/read-file-tool.js`, `tools/memory-search-tool.js`, `tools/drawing/` |
| Web console backend & frontend UI | `services/console/server/index.cjs` | `services/console/server/*-routes.cjs`, `services/console/web/app.js`, `services/console/web/i18n/` |
| Cross-host coordination & downtime guards | `services/coord/` | `apps/bridge/coord-wiring.js`, `shared/downtime/` |
| Public export lock, line cap & dep-graph checks | `apps/scripts/export/verify-agent-public.cjs` | `apps/scripts/refactor/dep-graph.cjs`, `apps/scripts/refactor/check-source-lines.cjs`, `apps/scripts/export/check-release-names.cjs` |

---

## 5. Four Core Data Flows

### 5.1 Durable Foreground Turn Flow (DM & Group)
1. **Durable ingress**: `bridge-telegram-poller.cjs` fetches updates → persists them into `core/durable/durable-inbox.js` BEFORE advancing `offset.txt` (zero message loss across crashes). Group traffic is coalesced via `group-batcher.cjs` under rate/burst limits.
2. **Context compilation & execution**: `apps/bridge/bridge-conversation.cjs` → `bridge-engine-host.cjs` calls engine `ask` → `foreground-turn.js` compiles active history, folded summaries, daily/weekly cards, status cards, and optional recall via `turn-memory-context.js` → dispatches to the active execution backend (OpenAI-compatible chain or `providers/agy/executor/agy-main-executor.js`).
3. **Output review & commit**: `safety/provider-output-review.js` inspects candidates for upstream refusal templates, wrapper leaks, and truncation, redrawing when policy permits. Accepted outputs commit to active history/transcript (`afterCommit`) and enqueue background memory tickets.
4. **Durable egress**: Committed reply parts enter the bridge outbound buffer and are sent via `bridge-outbound-messages.cjs` with receipt tracking. Uncertain outcomes (including 5xx) are preserved for delivery review instead of blind replay.

### 5.2 AGY Thought Head-Start Translation & Silent DM Bubble Flow
1. **Head-start pre-translation**: On the first body `onChunk` or first `onTool` pause of an AGY turn, `thought-delivery-runtime.js` starts `thought-translator.js` asynchronously, deduplicated by `sourceSha256` in-flight Promise so final commit reuses the exact same work with near-zero wait.
2. **Speed & soft-refusal resilience**: Dispatches first to explicit keyless local `thoughtTranslateEndpoint` (for self-hosted uncensored local models) and order-preserving `thoughtTranslateModelChain`, falling back to fast non-reasoning models in `foldModelChain` (`temperature: 0`, 2400-char chunks, 3-way concurrency). `isTranslationRefusal` catches Chinese/English soft refusals returned in `HTTP 200` bodies, automatically fails over to the next station, never persists refusals into `.agy-thought-translations.jsonl` (`0600`), and filters poisoned cache lines on read.
3. **Committed-only isolated transport**: Only on `afterCommit` (never for discarded/redrawn drafts) and when the matching lane is enabled in `.agy-thought-delivery.json` (defaults `{ dm: true, heartbeat: true, group: false }`), the engine emits a dedicated `thought_delivery` live frame (with a 20-item / 5-minute in-memory reconnect replay buffer that never pollutes `.agent-terminal-events.jsonl`).
4. **Safe splitting & display**: `thought-bubble-sender.cjs` hard-asserts positive numeric owner DM IDs (never posts to groups), sends `<blockquote expandable>` silently (`disable_notification: true`), splits oversized messages strictly **all translation chunks BEFORE original chunks** while preserving UTF-16 surrogate pairs and HTML escaping, and deduplicates via `.thought-notice-sent.json` (`0600`). It bypasses inbox/history/publication ledgers completely while allowing owner manual DM replies to carry quoted thought context.

### 5.3 WakeWeft Continuity Memory Pipeline
Committed turns land in `.agent-conversation-history.json` and `.transcript.jsonl` → `agent-memory-worker.js` rolls older turns into `.summary-archive.jsonl` and generates UTC+8 daily/weekly cards → `agent-event-worker.js` extracts event cards and verified semantic claims → `agent-status-worker.js` updates status cards → `memory/context/turn-memory-context.js` compiles budgeted slices into the next turn.

### 5.4 Autonomous Heartbeat & Proactive Delivery Flow
`heartbeat/controller/heartbeat-controller.js` evaluates activity projections, due alarms (`heartbeat/alarm/`), and idle engine capacity → `heartbeat-round-executor.js` executes an autonomous turn → deliverable drafts enter `heartbeat/publication/heartbeat-publication.js` → the bridge pumps `heartbeat/publication/heartbeat-outbox.js` and records delivery receipts back to the engine.

---

## 6. Engine Unix Socket RPC Protocol & Control-Plane ACL

The daemon listens on `.agent-engine.sock` (`0600`) under the deploy root; all operations dispatch in `apps/engine/agent-engine-rpc.js`:

- **Turn execution**: `ask` (streaming response frames and completion metadata).
- **Session lifecycle** (requires `authorizeManagement`): `reset`, `init`, `replace`, `rewind`, `import_turns`.
- **Model & backend controls** (requires `authorizeManagement`): `describe_models`, `list_models`, `probe_model`, `set_model`, `set_main_backend` (`api` / `agy`), `set_agy_model`, `set_lane_backend` (`heartbeat` / `group` per-lane `api` / `agy`), `read_switch_history`.
- **Thought delivery toggles** (requires `authorizeManagement`): `get_thought_delivery`, `set_thought_delivery`.
- **AGY account pool & enrollment** (requires `authorizeManagement`): `set_agy_account`, `refresh_agy_usage`, plus live enrollment commands in `agy-enrollment-engine-op.js` (see `contracts/interop/agy-admin-rpc/README.md`).
- **Memory & heartbeat ops**: `maintain_memory`, `maintain_semantic_memory`, `queue_semantic_partial_review`, `invalidate_memory`, and `heartbeat_*` RPCs.

**ACL invariant**: `authorizeManagement` admits ONLY `trustZone === 'terminal'` or `trustZone === 'dm'` with `senderId` in `managementOwners`. Any group, external caller, or non-owner receives `OwnerAclError`.

---

## 7. Runtime Config & State Files (Relative to `AGENT_DEPLOY_ROOT` / `/data`)

For full permissions and rollback checklists, see [Where data lives](guide/architecture.en.md#where-data-lives). Key files encountered during development and debugging:

- **Config & secrets (`0600`)**: `config.json`, `selection.json`, `.env`, `.env.openrouter`, `stations.json`, `secrets/stations.json` (dir `0700`).
  - Optional thought-translation routing: `thoughtTranslateModelChain` (`["station:model"]`, strict order) and `thoughtTranslateEndpoint` (`{ url, model, apiKey? }`, keyless local models supported) in `config.json`, or env vars `THOUGHT_TRANSLATE_URL`, `THOUGHT_TRANSLATE_MODEL`, `THOUGHT_TRANSLATE_API_KEY`.
- **Conversation & memory stores**: `.agent-conversation-history.json`, `.transcript.jsonl`, `.summary-archive.jsonl`, `.agent-conversation-history.json.memory-worker/`, `.agent-conversation-history.json.event-worker/`, `status-card/`.
- **AGY journals & thought state (`0600`)**: `.agy-rounds.jsonl`, `.agy-thoughts.jsonl`, `.agy-thought-delivery.json` (3-lane toggles), `.agy-thought-translations.jsonl` (content-addressed cache), `.thought-notice-sent.json` (bridge dedup), `.agy-live-screen.json`.
- **Durable transport & checkpoints**: `offset.txt`, `telegram-live.jsonl`, `.bridge.lock`, `.agent-engine.sock`, `.agent-engine.lock`, `.agent-terminal-events.jsonl`, `.agent-notification-checkpoint.json` (plus `.high-water`, `.ledger`, `.outbox`).
- **Heartbeat & diagnostics**: `.heartbeat/`, `.heartbeat-bridge/`, `.openrouter-usage.jsonl`, `.provider-timeline.jsonl`.

---

## 8. Runtime Invariants vs. Upstream Repo Conventions

Guidelines below are split into two groups: **runtime invariants** prevent message loss, secret leaks, and crashes in any deployment; **upstream repo conventions** only apply when contributing PRs back to this repository—**if you are forking or customizing WakeWeave for yourself, feel free to relax them.**

### 8.1 Runtime Invariants (Breaking These Causes Data Loss, Leaks, or Bugs)

1. **Durability & isolation invariants**: Persist Telegram updates to the durable inbox before advancing `offset`; never wipe unconfirmed `.outbox` handoffs; keep thought frames out of `.agent-terminal-events.jsonl`; never publish discarded/redrawn drafts or persist soft-refusal text into caches.
2. **Zero secret leaks & file boundaries**: Never log, commit, or hardcode real/token-shaped secrets in source or fixtures; keep sensitive files `0600` and directories `0700`; preserve dual raw + `realpath` boundary checks in `tools/shell-policy.cjs` and `tools/tool-policy.cjs`.
3. **Resolve paths via `deploy-root.js`**: Resolve deploy and code paths through `core/config/deploy-root.js` instead of hardcoding host-specific absolute paths that break across hosts or Docker volumes.
4. **One-way core layering**: Keep `core/` free of imports from `apps/`, `channels/`, `providers/`, or `services/`, and keep `core/contracts/` implementation-free so module initialization never hits circular-require bugs.
5. **Encoding & timezone boundaries**: Telegram HTML splitting must measure UTF-16 code units without bisecting surrogate pairs (emojis) or HTML entities; daily/weekly cards and heartbeat scheduling currently assume UTC+8 unless updated together.

### 8.2 Upstream Repo Conventions (Optional for Custom Forks)

- **500-line file cap**: This repository keeps production source files ≤ 500 lines as an internal collaboration style (checked by `node apps/scripts/refactor/check-source-lines.cjs`); custom forks do not need to enforce this limit.
- **Zero third-party npm runtime dependencies**: The upstream release stays dependency-free for lightweight self-hosting; your own fork can add packages freely.
- **Bilingual doc parity & diagram sync**: Only required when opening upstream PRs or building official release packages (`test/public/documentation.test.cjs` and `test/public/architecture.test.cjs`).

---

## 9. Offline Verification & Troubleshooting Playbook

Run from the root of a public snapshot (Node.js 24 or 26; requires no internet, no Docker, and no real credentials).

Install the offline example profile on first run:

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
```

Run the full public verification suite (lock check + `public` / `offline` / `shared` tests):

```sh
npm run verify:public
```

Run dependency-layering and optional upstream checks (`check-source-lines.cjs` is only required for upstream PRs):

```sh
npm run check:deps
node apps/scripts/refactor/check-source-lines.cjs
node apps/scripts/export/check-release-names.cjs .
```

Run targeted module tests while iterating (docs/architecture, thought translation & bubbles):

```sh
node --test --test-concurrency=1 test/public/documentation.test.cjs test/public/architecture.test.cjs
node --test --test-concurrency=1 test/offline/providers/agy/thought-delivery.test.cjs test/offline/channels/telegram/thought-bubble-sender.test.cjs
```

Run the Dockerless end-to-end smoke test (console wizard + synthetic Telegram + synthetic model API):

```sh
node apps/scripts/console/e2e-local.cjs
```

### First Places to Look When Debugging

- **Missing or duplicated Telegram messages**: Inspect `channels/telegram/transport/bridge-telegram-poller.cjs`, `core/durable/durable-inbox.js`, `offset.txt`, and `telegram-live.jsonl`.
- **Upstream refusals, empty replies, or wrong failover**: Inspect `.provider-timeline.jsonl`, `.openrouter-usage.jsonl`, `safety/provider-output-review.js`, and `providers/routing/`.
- **AGY thoughts missing in DM or showing refusal text**: Check `.agy-thought-delivery.json` toggles, `.agy-thoughts.jsonl` (`adopted: true` and `thoughtChars > 0`), `.agy-thought-translations.jsonl`, and soft-refusal failover logs from `providers/agy/thoughts/thought-translator.js`.
- **Console cannot inspect or restart engine**: Check `apps/supervisor/control-server.cjs`, `services/console/server/supervisor.cjs`, and `CONSOLE_SUPERVISOR_SOCKET`.
- **Recovery or reconciliation logs after upgrade**: Consult [Upgrade log messages](guide/install.en.md#upgrade-log-messages) before touching checkpoint files.

---

## 10. Further Reading

- [Architecture & Mermaid Sequence Diagrams](guide/architecture.en.md)
- [16-Module Reference Index](guide/README.en.md)
- [Optional Memory Service HTTP Contract](../contracts/memory-service/README.md)
- [AGY Admin RPC Interop Contract](../contracts/interop/agy-admin-rpc/README.md)
- [Contributing](../CONTRIBUTING.md) · [Changelog](../CHANGELOG.md) · [Security Policy](../SECURITY.md)

---

*Written by **Syner** — every module path, RPC operation, state file, and verification command was verified directly against the WakeWeave public source tree.*
