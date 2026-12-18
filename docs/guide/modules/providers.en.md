<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# providers · Model providers

[中文](providers.md) · [Architecture](../architecture.en.md)

## Responsibility

This module handles OpenAI-compatible requests and SSE, manages AGY sessions, execution and account pools, and routes requests and records attempts according to the station configuration. Card writing and folding use dedicated request adapters.

## Interface

The API turn path implements `TurnProvider`. The AGY backend implements the engine call interface. Account, fallback and tool helpers use their respective client protocols.

## State

The station library owns `stations.json` and `secrets/stations.json` under the deployment root and reads model chains from `config.json`. Provider requests use the applicable credentials and record usage and route attempts. When AGY is enabled, model sessions and the route switch ledger use the state locations in the engine configuration and deployment profile.

See the [AGY live snapshot](../../agy-live-screen.en.md) for draft privacy, storage and how to stop recording. Enrollment alone does not create a snapshot.

The status worker selects configured background stations in `config.json`’s `foldModelChain` order. It reports the obsolete keys `statusCardModel` and `statusCardOpencodeModel` at startup so operators can remove them.

## Dependencies and callers

Providers use core contracts, request context, deployment profiles and service clients. The AGY full-turn adapter reuses memory, tool and autonomous turn contracts. The engine wires in the model backends, and memory uses the folding and card-writing adapters.

## Tests and extension points

`test/offline/providers/` covers model route status, background routes, the AGY switch ledger and turn increments. `test/public/station-library.test.cjs` checks the station library. Offline transports use synthetic responses and never contact a real station.

API providers connect through `openai-compatible/openai-compatible-turn-provider.js`. Backend selection lives in `apps/engine/engine-backend.js`, the account interface in `agy/accounts/agy-account-client.js`, and folding transport in `helpers/fold-dispatch-adapter.js`.
