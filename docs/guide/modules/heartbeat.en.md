<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Heartbeat and autonomous turns

[中文](heartbeat.md)

[Architecture](../architecture.en.md)

## Responsibility

Configuration, activity and the clock determine when to prepare an autonomous turn. The runtime maintains internal and experience records, candidate output, pending messages and receipts. Docker starts with heartbeat disabled. After setting up private chat, prepare a writable `diaryDir`, set `heartbeatEnabled: true` and restart the bridge and engine. See [heartbeat delivery verification](../install.en.md#enable-and-verify-heartbeat-delivery) to match a Telegram message to an acknowledged receipt.

## Alarm follow-ups

If an alarm turn delivers a private message to the owner and no qualifying reply is recorded within 5 minutes, follow-ups can begin immediately, even overnight. The next interval depends on elapsed time since follow-ups began at the last reference point (delivery or turn end). It is 5 minutes for the first 30 minutes, 15 until 2 hours, 30 until 6 hours and 60 thereafter. Later letters and readiness can delay the next turn. A scheduled turn need not send a message.

A new private message from the owner (not an edit) or a recorded group response directed to the bot, such as a reply or mention, ends follow-ups. Ordinary group chatter does not count. `cancel_reminder` only cancels pending alarms. To pause scheduling, set `heartbeatEnabled` to `false` and restart both processes as in the [installation guide](../install.en.md#enable-and-verify-heartbeat-delivery).

## Interface

`controller/heartbeat-rpc.js` exposes controls. `round/heartbeat-contract.js` defines autonomous turn output. `publication/` handles outgoing messages and acknowledgments. For pending drafts, use [delivery review](safety.en.md) to distinguish a send from reporting its receipt.

## State

The engine records turns, publications and other events under `.heartbeat/` in the deployment. The bridge keeps ingress activity and delivery records in `.heartbeat-bridge/`, reads pending messages and acknowledges them to the engine. The activity projection reads `telegram-live.jsonl`. Timers and queued runtime state are process-local.

## Dependencies and callers

The runtime uses core turns, history, durable records, tools, output checks and Telegram delivery. The selected memory backend supplies context. The engine and bridge call its control and delivery interfaces.

## Tests and extension points

`test/public/engine-assembly.test.cjs` checks that the example heartbeat resources load in the engine. Scheduling and delivery have no bundled tests, so verify changes with the [heartbeat check](../install.en.md#enable-and-verify-heartbeat-delivery). Engine wiring supplies the turn executor, clock and delivery interface. A new output shape needs corresponding contract and history metadata updates.
