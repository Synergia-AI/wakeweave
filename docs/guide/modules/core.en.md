<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# core · Conversation engine

[中文](core.md) · [Architecture](../architecture.en.md)

## Responsibility

The core handles configuration, sessions, turns, the tool loop, history and durable inbound and outbound state. `core/contracts/` defines shared data and dependency interfaces.

## Interface

`core/contracts/` defines the interfaces for models, output, tools, memory, drawing, folding and configuration. `core/session/` provides the daemon client.

## State

`core/config/` reads and writes deployment configuration. `core/history/` writes active history and raw transcripts. `core/durable/` defines inbox and outbound persistence. The bridge holds its Telegram inbox ledger and records delivery receipts. `core/session/` defines daemon request and result messages.

## Dependencies and callers

The core uses the standard library and its own code. Entry points supply model and tool implementations, and channels report delivery through receipts. Application entry points, channels, heartbeat, memory, tools and services use core contracts or state formats.

## Tests

`test/offline/core/` covers durable ledgers, transport and turn attempt timelines. `test/public/engine-assembly.test.cjs` checks the example assembly.

## Extension points

Supply adapters during engine composition. Register response formats in `core/turn/response-contract-registry.js`. Folding follows `core/contracts/fold-port.js`.
