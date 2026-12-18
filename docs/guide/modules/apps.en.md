<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# apps · Process entry points and wiring

[中文](apps.md) · [Architecture](../architecture.en.md)

## Responsibility

`apps/` assembles the processes. `apps/bridge/` connects to Telegram, `apps/engine/` runs the conversation backend and daemon, `apps/terminal/` provides the terminal entry point, and `apps/workers/` drives memory, event cards and status cards. `apps/console/` and `apps/supervisor/` provide the console and process supervisor. `apps/scripts/` contains maintenance commands.

## Interface

The bridge and daemon use the engine call interface and local socket protocol. The entry points at the repository root forward startup to the application modules.

## State

Each entry point reads `config.json`, the applicable environment files and the deployment selection. The bridge owns the polling cursor and Telegram inbox ledger. The engine owns conversation and event ledgers, and the workers own their respective background outputs. The wired channel, core, memory and service modules perform persistence.

## Dependencies and callers

The entry points use channels, core contracts, the selected persona and deployment profile, and the configured model, memory, tool and output review implementations. The Docker supervisor, service units, terminal users and maintenance commands invoke these entry points.

## Tests and extension points

`test/public/engine-assembly.test.cjs` exercises the example assembly. `test/offline/apps/` covers the bridge polling lifecycle, startup messages and memory service wiring.

`apps/engine/composition/turn-ports-composition.js` wires turn adapters. `apps/engine/engine-backend.js` selects the backend. The bridge can receive an in-process engine or a daemon client.
