<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# services/console · Web console

[中文](console.md) · [Architecture](../architecture.en.md) · [Console guide](../console.en.md)

## Responsibility

`services/console/` manages initial setup, model routes, personas and engine runtime state.

## Interface

`apps/console/index.cjs` starts the HTTP service, which serves the browser interface and handles `/api/v1/` requests. The console reads the AGY account pool through the engine interface and selects a control adapter from the deployment profile. Docker uses the local supervisor socket.

## State

The console writes `console/auth.json`, `console/wizard.json`, `console/preferences.json` and `console/persona/` below the deployment root. Telegram setup updates `.env` and `config.json`. Persona selection updates `selection.json`. The station library reads and writes stations and credentials. The console's private directory uses mode 0700 and its generated files use mode 0600.

## Dependencies and callers

The console depends on the deployment profile, station library, engine interface and optional supervisor. The application entry point starts the service. The browser calls its HTTP interface.

## Tests

`test/offline/console/` covers setup, authentication and the AGY interface. `test/offline/services/console/` checks frontend state and its fake API. The public suite also tests the station library HTTP interface.
