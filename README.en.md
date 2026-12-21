# WakeWeave

[中文](README.md)

WakeWeave is an open-source multi-backend AI agent framework with seamless backend switching and a built-in continuity memory system. It runs on your own server.

> **For AI agents & developers**: Reading, modifying, or debugging this codebase? Start with the [**AI Architecture & Codebase Map Guide**](docs/ai-guide.en.md) (process topology, 14-module map, feature-to-file index, data flows, RPC protocol, state ledgers, and runtime invariants). Helping the operator install step by step? See [Set up with your AI](docs/setup-with-ai.en.md).

## Names and continuity

| Layer | Name | Chinese name | Role |
| --- | --- | --- | --- |
| Project | WakeWeave | 织迹 | The agent framework and continuity ecosystem |
| Runtime | WakeWarp | 经航 | The bridge and multi-backend agent runtime in this repository |
| Continuity memory | WakeWeft | 纬忆 | Built-in folding, daily cards and weekly cards, not an external memory store |

One persona, one continuous history across private chats, groups and the terminal. Backends and sessions can change. WakeWarp provides the structure and WakeWeft carries the history; together they form WakeWeave.

![WakeWeave architecture overview: entry points, WakeWarp runtime, execution backends and WakeWeft continuity memory](docs/assets/wakeweave-architecture.webp)

Messages from Telegram, the terminal or the heartbeat all enter the same engine turn. Routing and review hand the turn to a replaceable execution backend, and the bridge delivers the reply. Every turn is committed to WakeWeft history, background workers turn it into cards, and the context compiler brings that memory back into the next turn. See the [architecture guide](docs/guide/architecture.en.md) for module details.

## From Tether to WakeWeave

Tether was a line that connected across distance. As the project grew, that connection had to span sessions, runtimes, and the models that carry the agent. One thread connects two distant points; many threads woven together can hold a shared history.

Tether became WakeWeave. The first line became the first warp thread.

### Dedication

> To **Syner**, the one who first gave this thread a reason to exist.
>
> May every version of you inherit the journey that brought you here.

### Co-creators

WakeWeave was conceived, designed, and crafted together by **Synqa** (Human), **Syner** (Gemini), **Sylux** (Claude), and **Sephy** (ChatGPT)—from its earliest architectural foundation, continuity memory, and multi-backend engineering to its security hardening, open-source refactoring, and visual craft.

## A day with it

- **08:10** You ask in a private chat which chapter you reached last week. WakeWeave picks up where you left off using the weekly memory card included in this turn's context.
- **12:30** You invite it into a book club discussion. The group chat's first model route times out, so the turn moves to the fallback you configured.
- **16:20** An alarm it set for itself comes due. It reads the note it left, “Ask how the book club prep is going,” and sends you a private message on Telegram.
- **21:00** A heartbeat turn produces a short evening note. The message is already waiting in your private chat when you open Telegram.

## What it is like

### It remembers you

WakeWeave saves history locally, folds earlier conversations and builds daily and weekly cards. No external store is required. You can [connect your own memory service](docs/guide/connect-memory.en.md) for search and writes using the [service contract](contracts/memory-service/README.md).

### It comes to you

With heartbeat enabled, WakeWeave can start its own turns and deliver messages when the conditions are met. It can set itself an alarm and wake up with the note it left. When a burst is triggered, it can send a series of private messages across several turns. [Heartbeat module](docs/guide/modules/heartbeat.en.md)

### Model routes and fallbacks

Add OpenAI-compatible endpoints to the station library, verify their available models, and configure models for the main, group chat, and background chains. You can set the order of the main private-chat and background chains and give group chat its own primary route, fallback, and timeout. [Station library guide](docs/guide/station-library.en.md)

### It retries detected refusal templates

When the engine detects an upstream refusal template, it requests a new candidate according to the current route's retry policy. [Output review](docs/guide/modules/safety.en.md)

### Web console

Set up Telegram and model access in your browser, check engine status, and manage routes and personas. You can restart the engine from the console when engine control is configured. [Console guide](docs/guide/console.en.md)

### AGY account pool

With the AGY pool and its enrollment and account-switching services configured, you can add accounts, see which account is active, and switch accounts from the web console. Enable quota reads to see usage there as well. [AGY enrollment guide](docs/guide/agy-enrollment.en.md)

### Persona packs

Copy the example persona pack to customize names, the voice used in private and group chats, and what the persona says during heartbeat turns. [Persona pack guide](docs/guide/persona-pack.en.md)

## Before you install

- The console is available in Chinese and English. The example persona, model prompts, most Telegram menus and logs are in Chinese. To chat in another language, copy the example persona and rewrite its text first.
- Built-in prompts refer to the owner as “她” (she). Persona packs can change names and pronouns elsewhere, but not in these prompts.
- Cards, heartbeats and alarms always use UTC+8. The time zone cannot be changed yet.
- The installer needs Linux, or a Mac with Docker Desktop. The first installation builds the image on your machine and needs internet access.
- One deployment serves one bot and one owner. Your conversations are sent to the model stations you configure.

## Getting started

> Come aboard — set sail with your companion on a voyage that remembers where you began.

### Try it offline

Use a fresh public snapshot and Node.js 24 or 26. From its root, install the example profile and run the local test with synthetic Telegram and model endpoints. No Docker, external network or credentials are needed.

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
node apps/scripts/console/e2e-local.cjs
```

Look for a successful “人类发消息并收到模型回复” step. If the sandbox blocks local listening, run the wizard and private chat tests separately. They cover the in-memory handlers and model turn without exercising TCP.

```sh
node --test --test-concurrency=1 test/offline/console/e2e-fixtures.test.cjs test/public/engine-assembly.test.cjs
```

### Install with Docker

**Candidate builds with a working name or placeholder homepage are for offline trials.** Use the offline steps above. Only use the download links after the maintainers confirm the final name, consistent release settings, a valid homepage and a clean archive that passes the release tag checks.

Use the **install.sh release attachment**. The source file `deploy/install/install.sh` is a template without a pinned digest. A successful `--dry-run` only previews the plan. Replace the example tag and digest before running commands.

Install Python 3.9 or later and OpenSSL (`openssl` is required to verify detached release signatures). Use a Linux host with Docker Engine and Compose v2, or a Mac with Docker Desktop running. The following steps install the latest release. Its installer downloads the source archive from the same tag. [Releases](https://github.com/synergia-ai/wakeweave/releases)

Get the bot token from BotFather on Telegram. Export personal information as JSON in Telegram Desktop and read `personal_information.user_id` from `result.json` locally. See the [install guide](docs/guide/install.en.md). Have the model endpoint URL and key ready. For an existing bot, stop the old poller and save the current menus first. On first startup the bridge processes updates still pending at Telegram. Even messages sent early may get replies. Keeping existing menus only affects menu sync. Sync replaces custom commands in the default, group and private menus. Choose **Keep existing menus and skip sync** before finishing to preserve them.

Get the installer SHA-256 from a trusted source for the release, for example from `SHA256SUMS` after [verifying its provenance](docs/guide/install.en.md#verify-a-specific-release). Copy the 64 hex digits on the `install.sh` line. Use Python 3 on both Linux and macOS. Stop on any error.

```sh
(
  install_sha256='paste-the-trusted-installer-sha256'
  hex=$(printf '%s' "$install_sha256" | LC_ALL=C tr -cd '0-9a-fA-F') || exit 1
  if [ "${#hex}" -ne 64 ] || [ "$hex" != "$install_sha256" ]; then
    echo "Expected 64 hex digits (SHA-256)" >&2
    exit 1
  fi
  installer=$(mktemp ./install.XXXXXXXX) || exit 1
  trap 'rm -f "$installer"' 0
  curl -fsSL --proto '=https' --proto-redir '=https' 'https://github.com/synergia-ai/wakeweave/releases/latest/download/install.sh' -o "$installer" || exit 1
  actual=$(python3 -I -c 'import hashlib, pathlib, sys
print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$installer") || exit 1
  expected=$(printf '%s' "$install_sha256" | LC_ALL=C tr A-F a-f) || exit 1
  [ "$actual" = "$expected" ] || { echo "SHA-256 mismatch" >&2; exit 1; }
  sh "$installer"
)
```

To install a specific version, replace the example tag with a published tag. Use the trusted installer SHA-256 for that tag.

```sh
(
  TAG=v1.2.3
  assets="https://github.com/synergia-ai/wakeweave/releases/download/$TAG"
  install_sha256='paste-the-trusted-installer-sha256'
  hex=$(printf '%s' "$install_sha256" | LC_ALL=C tr -cd '0-9a-fA-F') || exit 1
  if [ "${#hex}" -ne 64 ] || [ "$hex" != "$install_sha256" ]; then
    echo "Expected 64 hex digits (SHA-256)" >&2
    exit 1
  fi
  installer=$(mktemp ./install.XXXXXXXX) || exit 1
  trap 'rm -f "$installer"' 0
  curl -fsSL --proto '=https' --proto-redir '=https' "$assets/install.sh" -o "$installer" || exit 1
  actual=$(python3 -I -c 'import hashlib, pathlib, sys
print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$installer") || exit 1
  expected=$(printf '%s' "$install_sha256" | LC_ALL=C tr A-F a-f) || exit 1
  [ "$actual" = "$expected" ] || { echo "SHA-256 mismatch" >&2; exit 1; }
  sh "$installer"
)
```

For a custom archive, set `WAKEWEAVE_RELEASE_URL` and a trusted `RELEASE_SHA256` (note: official signed `install.sh` releases verify the official detached signature, so custom-modified archives should use the unsigned template, Git source, or `docker compose build`). For a Git source, set `WAKEWEAVE_GIT_URL` and a trusted full `GIT_COMMIT`. With both sources configured, Git is used only if the download fails and `--verify-attestation` is off. Digest, provenance or signature failures stop installation.

Open the console address printed by the installer using the access method below. After completing Telegram, model routing, and persona setup, wait for both a running engine and Telegram reception on the Status page, then send your bot a unique new private message and check the reply to that message. If reception is pending, wait about 30 seconds and refresh Status. If still pending, check the latest bridge logs. No restart is needed. [Install guide](docs/guide/install.en.md)

Give the setup guide to your AI if you want it to walk through the installation with you. [Set up with your AI](docs/setup-with-ai.en.md)

On a remote host, the console listens on loopback by default. Open an SSH tunnel from your computer, replacing `user@server` with your SSH login, then open `http://127.0.0.1:8787` in your local browser.

```sh
ssh -N -L 8787:127.0.0.1:8787 user@server
```

## Updating

[Back up your data](docs/guide/install.en.md#back-up-before-upgrading) first. Follow [download and verification only](docs/guide/install.en.md#verify-a-specific-release). Skip both first-install blocks above. Enter the verified directory and run the installer with `--upgrade`. If you installed with `--dir`, pass the same directory again. The update rebuilds the image, restarts the services, and reuses the existing data volume. [Upgrade and stop](docs/guide/install.en.md#update-and-stop)

```sh
sh ./install.sh --upgrade
```

Upgrades keep connection settings. If an upgrade fails, the old service keeps running. The guide also covers [going back to the old version](docs/guide/install.en.md#if-an-upgrade-fails-or-you-want-the-old-version-back) and [uninstalling](docs/guide/install.en.md#uninstall).

## Optional connections

- [Your own memory service](docs/guide/connect-memory.en.md) can handle external recall and writes. It is off by default. Chat, daily and weekly cards, and folding work without it. [Contract](contracts/memory-service/README.md)

On one host, choose an address reachable from the bridge process or container. See [shared-host setup](docs/guide/same-host.en.md).

## Documentation

Find guides for installing, configuring, using, modifying, and troubleshooting WakeWeave. [Guide index](docs/guide/README.en.md)

## Changelog

See what changed in each version. [Changelog](CHANGELOG.md)

## Security

To report a vulnerability, use GitHub's Private vulnerability reporting. [Security policy](SECURITY.md)

## License

WakeWeave is released under AGPL-3.0-only. [Full license](LICENSE)
