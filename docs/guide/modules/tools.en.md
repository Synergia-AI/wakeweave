<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# tools · Model tools

[中文](tools.md) · [Architecture](../architecture.en.md)

## Responsibility

Give turns access to memory, search, files and drawing. The module selects tools based on turn context and configuration and extracts result evidence and visual artifacts.

## Interface

`turn-tools-adapter.js` implements `TurnTools`. `drawing/drawing-turn-adapter.cjs` implements `Drawing`. Dispatch and execution code check permissions and side effects.

## State

File tools read and write deployment-authorized targets and keep creation records, backups and a trash directory. Drawing tools use jobs and visual output from the drawing service. The bridge stores outbound delivery records. The core receives tool evidence in turn results and persists it with the session.

## Dependencies and callers

Tools use core request context and side-effect contracts and reuse memory, output review and deployment-connected services such as drawing. The foreground engine, model tool loop and autonomous turns select and invoke them.

## Tests and extension points

`test/offline/tools/drawing/bridge-drawing-delivery.test.cjs` covers drawing delivery.

The engine assembly accepts tool and drawing adapters. Replacements preserve tool names, arguments, evidence and visual result contracts.
