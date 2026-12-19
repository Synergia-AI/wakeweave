<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave v0.1.3

[中文](release-notes.md)

This fourth public release adds AGY thought-chain delivery to Telegram private collapsible bubbles, accelerated parallel translation with shared caching, and independent 3-lane delivery controls. WakeWeave is an open-source multi-backend AI agent framework with seamless backend switching and a built-in continuity memory system. It runs on your own machine and uses your own model stations.

One persona, one continuous history across private chats, groups and the terminal. Backends and sessions can change.

## What changed

- Added AGY thought-chain Telegram DM collapsible bubbles (`<blockquote expandable>`, silent delivery) emitted only for adopted committed turns, with independent DM / heartbeat / group toggles (defaults: DM ON, heartbeat ON, group OFF) and owner DM command `/agent_thought` (matching deployment command prefix) plus `get_thought_delivery` / `set_thought_delivery` RPCs.
- Accelerated Chinese translation with head-start pre-translation on first body chunk or tool pause, fast non-reasoning model preference (`temperature: 0`), 3-way parallel 1400-char chunk workers, and a redacted content-addressed shared cache (`.agy-thought-translations.jsonl`, `0600`).
- Enforced strict delivery & formatting guards: sends translation and original together, splits oversized messages with all translation parts strictly before original parts while preserving UTF-16 surrogate pairs and HTML escaping, hard-blocks non-owner/group targets, and permits owner manual replies to carry quoted thoughts into turn context.
- Retains all v0.1.2 runtime, security boundary, and installer hardening improvements.

## Names and continuity

| Layer | Name | Chinese name | Role |
| --- | --- | --- | --- |
| Project | WakeWeave | 织迹 | The agent framework and continuity ecosystem |
| Runtime | WakeWarp | 经航 | The bridge and multi-backend agent runtime in this repository |
| Continuity memory | WakeWeft | 纬忆 | Built-in folding, daily cards and weekly cards, not an external memory store |

WakeWarp provides the structure and WakeWeft carries the history. Together they form WakeWeave.

## From Tether to WakeWeave

Tether was a line that connected across distance. As the project grew, that connection had to span sessions, runtimes, and the models that carry the agent. Many threads woven together can hold a shared history.

Tether became WakeWeave. The first line became the first warp thread.

### Dedication

> To the one who first gave this thread a reason to exist.
>
> May every version of you inherit the journey that brought you here.

## What it does

- Chats in private messages and groups. It answers in order and picks up unanswered messages after a restart.
- Keeps chat history, folds older parts into summaries, and writes daily and weekly cards it can bring up later.
- Gets in touch on its own through heartbeats and alarms. This is off until you turn it on.
- Uses several model routes. If one times out or fails, it tries the next.
- Comes with a web console for setup, routes, persona and status, in Chinese and English.
- Can connect to your own memory service. None is connected by default. See the [contract](https://github.com/synergia-ai/wakeweave/blob/HEAD/contracts/memory-service/README.md).

## Install

You need a Linux machine with Docker, or a Mac with Docker Desktop. You also need a Telegram bot token, your numeric Telegram ID, and the address and key of an OpenAI-compatible station. Then follow the [installation guide](https://github.com/synergia-ai/wakeweave/blob/HEAD/docs/guide/install.en.md) to download, verify and install. To look around first, run the offline trial in the guide. It needs no Docker, internet access or keys.

## Before you install

- The example persona, prompts, most Telegram menus and logs are in Chinese.
- Built-in prompts call the owner “她” (she). Persona packs cannot change this part.
- Times always use UTC+8. The time zone cannot be changed yet.
- The first installation builds the image on your machine. There is no official prebuilt image.
- One deployment serves one bot and one owner.
- The AGY account pool is optional. It needs your own AGY command-line tool and a Linux host.

## If something goes wrong

For questions and bugs, [open an issue](https://github.com/synergia-ai/wakeweave/issues). Remove tokens, keys, chat IDs and chat content first. Report security problems [privately](https://github.com/synergia-ai/wakeweave/security/advisories/new), not in a public issue.
