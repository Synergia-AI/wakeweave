<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# services · Standalone services

[中文](services.md) · [Architecture](../architecture.en.md)

## Responsibility

`services/` contains standalone coordination, drawing, card-writing and AGY helpers, along with the [web console](console.en.md) server and frontend.

## Interface

Each service uses HTTP, a socket, a command-line interface or job files. The deployment profile supplies endpoints, working directories and service units.

## State

The coordinator writes its own database. Drawing writes job records, references and images. The SOL runner reads request files and writes responses. AGY helpers read and write account or workspace state. Each service reads its own deployment companion files. See the [console state reference](console.en.md#state) for its files.

## Dependencies and callers

Standalone services read settings from the same deployment and use shared modules or platform process APIs. The bridge coordination client, drawing tools, card-writing provider and AGY account and fallback clients call these services. The application entry point starts the console, which serves browser requests over HTTP.

## Tests and extension points

`test/offline/console/` checks the console's HTTP boundary. `test/offline/tools/drawing/bridge-drawing-delivery.test.cjs` checks delivery from the bridge to drawing.

When replacing a service, preserve its client protocol. Caller entry points are `coord/client.cjs` for coordination, `tools/drawing/` for drawing and the respective account and fallback clients for AGY.
