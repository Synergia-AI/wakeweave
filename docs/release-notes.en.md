<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave v0.1.1

[中文](release-notes.md)

This is the second public release, and the first with a signed source archive. WakeWeave is an open-source multi-backend AI agent framework with seamless backend switching and a built-in continuity memory system. It runs on your own machine and uses your own model stations.

One persona, one continuous history across private chats, groups and the terminal. Backends and sessions can change.

## What changed

- The installer checks the source archive signature with the project release key and stops if the signature is missing or does not match. Signature checks require OpenSSL.
- Signature URLs are pinned per release, so older installers keep verifying after new releases.
- The project homepage moved to https://non-standard-protocol.space/wakeweave/.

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
