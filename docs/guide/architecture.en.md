<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave architecture

[中文](architecture.md) · [Guide index](README.en.md)

## Overview

![WakeWeave architecture overview](../assets/wakeweave-architecture.webp)

WakeWarp is the runtime: the Telegram bridge persists each message in the inbox ledger, the engine runs the turn and gets a reply through routing and review, and the bridge sends it against the outbox ledger and reconciles receipts. WakeWeft is the continuity memory: each turn is committed to history, background workers fold it and write cards, and the context compiler feeds a memory section back to the engine every turn. Execution backends can change; the history stays. The diagrams below expand on modules, one message and the heartbeat.

## Modules

The Telegram bridge handles incoming and outgoing messages. The engine runs a complete conversation turn, and the application entry points wire in model providers, memory, and tools. The terminal can submit a turn to the same engine.

```mermaid
flowchart LR
    subgraph apps["Application wiring · apps/"]
        assembly["Application wiring · apps/engine/"]
        supervisor["Process supervisor · apps/supervisor/"]
    end
    subgraph channels["Message channels · channels/"]
        telegram["Telegram bridge · channels/telegram/"]
        terminal["Terminal · channels/terminal/"]
    end
    subgraph core["Engine core · core/"]
        turns["Turns, history, and durable messaging · core/turn/"]
        contracts["Module contracts · core/contracts/"]
    end
    subgraph services["Shared services · services/"]
        drawingService["Drawing service · services/drawing-service/"]
        console["Web console · services/console/"]
    end
    providers["Model routes · providers/ · AGY providers/agy/"]
    safety["Refusal checks and retries · safety/"]
    heartbeat["Autonomous heartbeat · heartbeat/"]
    memory["Memory · memory/"]
    tools["Tools and drawing · tools/"]
    persona["Persona packs · persona/"]
    shared["Shared code · shared/"]
    deploy["Deployment profiles · deploy/"]
    docs["Documentation · docs/"]
    test["Tests and fixtures · test/"]
    externalMemory(["Your HTTP memory service"])

    deploy --> supervisor
    supervisor --> assembly
    supervisor --> console
    assembly --> telegram & terminal & turns
    assembly --> providers & safety & heartbeat & memory & tools & persona
    telegram --> shared
    turns --> contracts
    providers -.-> contracts
    memory -.-> contracts
    tools -.-> contracts
    tools --> drawingService
    memory -->|Optional recall| externalMemory
    test -->|Verifies| turns
    docs -.->|Documents| assembly
```

Solid arrows show the main wiring, calls, and service access. Dashed arrows show contract and documentation relationships. Bring your own [memory service](../../contracts/memory-service/README.md) if needed. The bundled web console manages WakeWeave's runtime and settings.

## One Telegram message

This is a typical direct message in the public Docker deployment. Group messages enter a batch before reaching the engine, and their delivery also checks durable receipts.

The first long poll uses the saved offset or zero. Pending messages follow the same admission and ledger rules as live traffic. Engine startup and Telegram reception are reported independently.

```mermaid
sequenceDiagram
    participant TG as Telegram
    participant Bridge as Bridge · channels/telegram/transport/bridge-telegram-poller.cjs
    participant Inbox as Inbox · core/durable/durable-inbox.js
    participant Engine as Turn · core/turn/foreground-turn.js
    participant Memory as Prompt memory · memory/context/turn-memory-context.js
    participant Provider as Model routing · providers/routing/
    participant Safety as Candidate review · safety/provider-output-review.js
    participant Outbox as Outbound buffer · core/durable/durable-outbound.js

    Bridge->>TG: Long-poll with getUpdates
    TG-->>Bridge: Return update
    Bridge->>Inbox: Persist update before advancing offset
    Inbox-->>Bridge: Return accepted update
    Bridge->>Engine: Request a turn via apps/bridge/bridge-conversation.cjs
    Engine->>Memory: Add history, cards, and optional recall via core/turn/foreground-turn-context.js
    Memory-->>Engine: Return memory block for this turn
    Engine->>Provider: Select route and request candidate
    Provider-->>Engine: Return candidate
    Engine->>Safety: Check for upstream refusal templates and truncation
    opt Route policy allows a retry
        Safety->>Provider: Request replacement candidate
        Provider-->>Safety: Return new candidate
    end
    Safety-->>Engine: Return accepted candidate or report failure
    Engine-->>Bridge: Return validated reply and result metadata
    Bridge->>Outbox: Buffer or recover committed reply chunks
    Outbox-->>Bridge: Hand over chunks for delivery
    Bridge->>TG: Send via channels/telegram/transport/bridge-outbound-messages.cjs
    TG-->>Bridge: Return message receipt
    Bridge->>Inbox: Record delivery outcome and completion
```

The engine supports local socket and in-process wiring. The bridge handles outbound buffering and send attempts for ordinary direct messages and records durable delivery in the inbox ledger. Replay skips acknowledged chunks. Keep the draft and receipts for any chunk that may have arrived and follow [delivery review](modules/safety.en.md). The inbox retains [group stop decisions](modules/channels.en.md).

## Heartbeat without a new message

When enabled, the controller periodically checks activity, the clock, alarms, and the engine's queue. If the trigger conditions hold, it can obtain an autonomous turn without a new Telegram update.

```mermaid
flowchart LR
    timer["Clock, activity, and alarms<br/>heartbeat/alarm/"]
    controller["Heartbeat controller<br/>heartbeat/controller/heartbeat-controller.js"]
    round["Autonomous engine turn<br/>heartbeat/round/heartbeat-round-executor.js"]
    publication["Register pending publication<br/>heartbeat/publication/heartbeat-publication.js"]
    outbox["Bridge claims, sends, and acknowledges<br/>heartbeat/publication/heartbeat-outbox.js"]
    tg["Telegram"]
    timer --> controller -->|Trigger conditions hold and queue is available| round
    round -->|Produces a deliverable publication| publication --> outbox --> tg
    tg -.->|Receipt| outbox
```

The bridge poll loop pumps pending heartbeat deliveries even when Telegram returns no updates. Heartbeat keeps publication state in its own ledger.

## Dependency rules

Production dependencies follow **apps → modules → core/contracts**. Entry points select implementations, contracts define their shape, and the core drives the turn. Modules may reuse core history, session, and durability code. Top-level modules should remain acyclic. The entry points inject concrete implementations. Core code cannot import higher-level modules, contracts cannot import implementations, and production modules cannot import application entry points or tests.

Run `npm run -s check:deps` in a Git checkout. It uses `apps/scripts/refactor/dep-graph.cjs` to resolve statically recognizable JavaScript imports among Git-tracked files. It rejects new file-level cycles and direction violations against `apps/scripts/refactor/dep-graph.baseline.json` and reports dynamic references and strongly connected groups of modules. The file-level baseline is empty. Cycles still appear when files are grouped by directory. The grouped results help track coupling, while the command's exit status is based on file-level cycles and direction violations. The public architecture test uses the same analyzer to get the module set from the release lockfile.

## Adapters and contracts

| Boundary | Contract | Implementation and replacement point |
| --- | --- | --- |
| Channels | `core/contracts/request-parts-contract.js` validates request parts, `core/contracts/response-contract.js` validates reply shape, and `core/contracts/inbox-engine-acks.js` translates engine acknowledgements into inbox records. | The Telegram bridge selects an in-process engine or daemon client via `apps/bridge/bridge-engine-host.cjs`. The terminal connects to the daemon from `apps/terminal/agent-terminal.js`. Wire new channels to the same request, reply, and acknowledgement boundaries. |
| Model routing | `core/contracts/turn-provider.js` defines candidate and follow-up requests. `core/contracts/output-guard.js` defines candidate cleanup and completion checks. | `providers/openai-compatible/openai-compatible-turn-provider.js` uses an OpenAI-compatible transport. Change stations and models in the station library. `providers/agy/` runs whole turns on the AGY main route, while `apps/engine/engine-backend.js` selects the standalone AGY backend. |
| Memory backend | `core/contracts/memory-context.js` compiles memory blocks, `core/contracts/context-contributor.js` contributes turn context, `core/contracts/memory-recall.js` defines recall and receipts, and `core/contracts/fold-port.js` defines folding. | `memory/context/turn-memory-context.js` uses local history and cards. `memory/context/turn-context-contributors.js` uses the injected service or local excerpts. `memory/fold/history-fold-port.js` implements folding. Replace the relevant port in engine composition. |
| Tools and drawing | `core/contracts/turn-tools.js` defines caller and evidence checks. `core/contracts/drawing.js` defines drawing tool selection and visual result extraction. | `tools/drawing/drawing-turn-adapter.cjs` implements the turn contract. `tools/drawing/drawing-port.cjs` connects to the separate service. Swap the turn adapter in composition or connect a compatible service using a deployment profile. |

`apps/engine/composition/turn-ports-composition.js` selects and validates turn ports. The public `test/public/engine-assembly.test.cjs` assembles the example deployment and runs a synthetic turn.

## Where data lives

Public Docker deployments mount the app volume at `/data`. The runtime user owns the deployment root with mode 0700, and the supervisor launches its children with umask 0077. The table shows paths relative to that root. Other deployments can specify paths with `AGENT_DEPLOY_ROOT` and the deployment profile.

<!-- deployment-paths -->
| Path relative to the deployment root | Writers and readers | Permissions |
| --- | --- | --- |
| `.env`, `config.json`, `selection.json` | The image or supervisor seeds defaults. The console saves Telegram, routing, and persona selections. Configuration commands can update settings. Bridge, engine, terminal, and workers read their fields. | Docker initialization and app writes use 0600. |
| `.env.openrouter`, `stations.json`, `secrets/stations.json` | An administrator configures built-in station credentials. The station library writes station metadata and local credentials. The console and model routing read them. | The station library writes files with 0600 and uses 0700 for the secrets directory. Use 0600 for manually configured credentials. |
| `auth.json`, `wizard.json`, `preferences.json`, and `persona/` under `console/` | The console saves authentication, claim and setup state, language preferences, and custom personas. The supervisor reads the wizard completion flag, and applications load the selected persona at startup. | Directories 0700, files 0600. |
| `.agy-live-screen.json` | [AGY live snapshot](../agy-live-screen.en.md) · The executor writes and checks the last frame. Authorized viewers can read it. | 0600 |
| `offset.txt`, `telegram-live.jsonl`, `telegram-images/`, `telegram-files/` | The bridge writes poll position, raw updates, and receipts and reads the ledger for recovery. Heartbeat reads the activity projection. The channel caches attachments, and turns read them as needed. | State and attachment files 0600, cache directories 0700. |
| `.bridge.lock`, `.dynamic-groups.json`, `group-context-cursors.json`, `group-carry-state.json` | The bridge holds its instance lock. When group features are enabled, the bridge and channel record dynamic groups, context cursors, and state carried across batches. Heartbeat can read group settings. | Owned by the Docker runtime user, with umask 0077 for new files. |
| `.agent-conversation-history.json` and its `.transcript.jsonl`, `.transcript-assets/`, `.summary-archive.jsonl`, and `.tool-results/` suffixes | The engine commits conversation history. Memory components and workers consume history, archives, or tool results to build context. | Active history and raw transcript 0600, private storage directories 0700. |
| `.agent-conversation-history.json.memory-worker/`, `.agent-conversation-history.json.event-worker/`, `status-card/` | The engine and workers advance background jobs. Workers generate snapshots, event cards, and status cards. Engine turns read the available results. | Private directories 0700. State files are written with runtime-user access. |
| `.heartbeat/`, `.heartbeat-bridge/` | The engine records autonomous turns and publications. The bridge writes ingress activity and delivery receipts, then acknowledges publications through the engine. | Directories 0700, heartbeat ledgers 0600. |
| `.agent-engine.sock`, `.agent-engine.lock`, `.agent-terminal-events.jsonl` | The daemon manages its socket and lock. The bridge and terminal connect to the socket, and the terminal reads engine events. | Runtime-user access. Socket, lock, and event file modes are 0600. |
| `.agent-notification-checkpoint.json`, `.agent-notification-checkpoint.json.high-water` | The bridge saves contiguous progress and pending notices. The engine separately persists the upper bound of each reservation of up to 1000 event IDs. | Runtime user only. |
| `.openrouter-usage.jsonl`, `.provider-timeline.jsonl` | Engine model routes log usage and request diagnostics for maintenance. | Owned by the Docker runtime user, with umask 0077 for new files. |

After draining, the engine stops issuing IDs and tries to return the unused part of its current reservation. Crash recovery voids only a tail proven unused. A gap alone establishes neither loss nor delivery. Issuance pauses while earlier records remain unverified. Uncertain notification sends, including 5xx responses from send requests, require manual review. Matching receipts are retained for all notices still available for replay, even beyond 1000 entries.

Before switching versions, back up the checkpoint, its `.ledger` and `.high-water` files, the entire `.outbox` directory and the event log together. Hidden `.waiting-*` files and their `.new` staging files may be the only copies of unnumbered notices. Before rolling back to a version that cannot read them, finish handoff on the current version or review each notice manually.

When Linux process identity is available, the engine writes a JSON lock containing `pid`, `boot_id` and `startTicks`. It still reads PID-only locks. A `.reclaim` guard coordinates recovery and another process can take over after the reclaimer exits.

The Docker supervisor creates its control socket at the path specified by `CONSOLE_SUPERVISOR_SOCKET` in `deploy/docker/Dockerfile`. The console uses it to check status and request restarts. The temporary directory uses 0700 and the socket uses 0600. Docker handles standard output and error. Your optional memory service and other separate services use their own storage configuration.

## File size and module index

Each source file is limited to 500 actual lines. Split oversized files by responsibility. The index includes deployment, documentation, and test directories to help you navigate the public source.

| Entry points and core | Turn capabilities | Services and maintenance |
| --- | --- | --- |
| [Application wiring](modules/apps.en.md) | [Model routing](modules/providers.en.md) | [Independent services](modules/services.en.md) |
| [Message channels](modules/channels.en.md) | [Memory](modules/memory.en.md) | [Web console](modules/console.en.md) |
| [Engine core](modules/core.en.md) | [Heartbeat](modules/heartbeat.en.md) | [Process supervisor](modules/supervisor.en.md) |
| [Persona packs](modules/persona.en.md) | [Output review](modules/safety.en.md) | [Shared code](modules/shared.en.md) |
| [Deployment profiles](modules/deploy.en.md) | [Tools and drawing](modules/tools.en.md) | [Tests and fixtures](modules/test.en.md) |
| [Documentation](modules/docs.en.md) | | |
