<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# memory · Conversation memory

[中文](memory.md) · [Architecture](../architecture.en.md)

## Responsibility

`fold/` folds older history, `cards/` produces periodic, event and status cards, and `context/` builds turn context. `recall/` supports keyword excerpts from local files and recall through the optional memory service. `semantic/` handles semantic evidence and `worker/` queues background jobs.

## Interface

The module implements `MemoryContext`, `MemoryRecall`, `ContextContributor` and `FoldPort`. The entry point selects none or http via `recall/memory-service.js` and injects the [memory service](../../../contracts/memory-service/README.md) into tools and turns. See the [memory connection guide](../connect-memory.en.md) for local scan limits and external search configuration.

## State

Memory reads core history, raw transcripts and inbox activity. Folding maintains archives. The memory and event workers advance queues alongside deployment history and write cards and context snapshots. The status worker writes `status-card/`. The optional memory service owns its own records. The engine retrieves records and reports receipts through the recall interface.

## Dependencies and callers

Memory uses core history and durability contracts and reuses channel, heartbeat and output review formats. Application wiring supplies provider adapters for summarization and card writing. The engine reads turn context through memory interfaces, background workers run maintenance jobs, and heartbeat reuses prepared context.

## Tests and extension points

`test/offline/memory/` covers card storage, event cards and semantic projections. `test/smoke/memory/recall/probe-recall-event.cjs` is a standalone event recall probe. Run it separately.

Wire context contributors in `context/turn-context-contributors.js` and folding through `fold/history-fold-port.js`. The recall adapter boundary allows the external transport to be replaced.
