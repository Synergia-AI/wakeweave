<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Message channels

[中文](channels.md)

[Architecture](../architecture.en.md)

## Responsibility

Channels turn Telegram updates and terminal input into engine requests. Transport, group, command and attachment components under `channels/telegram/` handle Telegram input and output. `channels/terminal/` parses terminal commands. A registered owner enables a new group by sending `/agent_on` in that group. Sending `/agent_quiet` there enables quiet mode. In quiet mode, a name match, @mention or reply to the bot can wake it. See [group verification](../install.en.md#test-a-group-chat) to identify the route used for a reply.

When a human sends a recognized stop instruction such as `停止回复`, the batcher records affected update and turn IDs for that chat in a `group-stop:` inbox entry. This can cancel a draft in progress and covers earlier retries and pending separate messages from the same turn. The decision survives restarts, inbox compaction and unmuting. Messages already sent stay in the chat.

## Interface and state

Inbound Telegram turns carry a source, trust zone and message IDs. The sender returns durable delivery results and receipts. The bridge keeps the polling cursor in `offset.txt` and inbox activity in `telegram-live.jsonl`. The channel advances the cursor, records updates and receipts, and maintains `telegram-images/` and `telegram-files/`. The terminal submits input through the engine socket, reads engine events and keeps its activity display in memory.

The hidden `.drop-pending-done` marker supports older versions. If migration left the cursor or marker invalid, keep the bridge stopped and follow [Incomplete migration](../install.en.md#incomplete-migration).

## Dependencies and callers

Channels use core request context, durable delivery, the persona contract and shared batching. Telegram groups and model menus integrate heartbeat, memory, model routing and output checks. The bridge, terminal entry point and heartbeat delivery use these channels.

## Tests and extension points

`test/offline/channels/` tests group context and transport. Standalone tests provide fake Telegram API and daemon clients. A replacement channel supplies inbound context, output formatting and delivery receipts.
