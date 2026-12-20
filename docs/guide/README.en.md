<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# WakeWeave documentation

[中文](README.md)

## Install and connect

- [Install with Docker](install.en.md) covers download verification, installation, the first-run wizard, local and remote access, group and heartbeat verification, backups, upgrades, rollback and removal.
- [Set up with your AI](../setup-with-ai.en.md) walks the operator through installation, verification and troubleshooting.
- [Optionally connect your own memory service](connect-memory.en.md) using the [HTTP contract](../../contracts/memory-service/README.md).
- [Shared-host setup](same-host.en.md) covers native and container addresses.

## Configure and use

- [Console and first-run wizard](console.en.md) covers claiming, Telegram setup, account management and engine control.
- [Stations and model chains](station-library.en.md) explains how to verify stations, select models and configure routes for the main, group and background chains.
- [AGY enrollment](agy-enrollment.en.md) covers deploying the login helper, enrolling accounts while the engine runs and troubleshooting enrollment. The [account readings reference](agy-account-readings.en.md) explains the active account, cooldowns, quota windows and readings that are still unknown.
- [AGY live snapshot](../agy-live-screen.en.md) covers file access, stale frames and how to stop recording.
- [Deployment profiles](deploy-profile.en.md) set paths and endpoints and generate service files.
- [Customize a persona](persona-pack.en.md) to change names, prompts and voice and compare its before-and-after snapshots.

## Architecture and development

Start with the [AI Architecture & Codebase Map Guide](../ai-guide.en.md) for a dense feature-to-file map, RPC reference, state ledgers, and runtime invariants ([中文](../ai-guide.md)). [Architecture](architecture.en.md) describes the data flow and contracts.

| Module | Responsibility |
| --- | --- |
| [Applications](modules/apps.en.md) | Process entry points and assembly |
| [Channels](modules/channels.en.md) | Telegram and terminal input, output and receipts |
| [Core](modules/core.en.md) | Turns, history, persistence and contracts |
| [Deployment](modules/deploy.en.md) | Profile selection and generated files |
| [Documentation](modules/docs.en.md) | Navigation and checks |
| [Heartbeat](modules/heartbeat.en.md) | Autonomous turns and delivery |
| [Memory](modules/memory.en.md) | Folding, cards, context and external recall |
| [Persona](modules/persona.en.md) | Sections and selection |
| [Providers](modules/providers.en.md) | Requests, routing, fallback and AGY |
| [Output review](modules/safety.en.md) | Template detection, retries and delivery review |
| [Services](modules/services.en.md) | Coordination, drawing, card writing and AGY helpers |
| [Web console module](modules/console.en.md) | HTTP interface, storage and process control |
| [Shared code](modules/shared.en.md) | Module lookup and compatibility keys |
| [Supervisor](modules/supervisor.en.md) | Container processes and control socket |
| [Tests](modules/test.en.md) | Public suites and their fixtures |
| [Tools](modules/tools.en.md) | Memory, search, file and drawing tools |

## Troubleshooting

- [Docker upgrade log messages](install.en.md#upgrade-log-messages) explain notification replay and memory-worker ticket reconciliation.
- The [release procedure](../release.en.md) is for repository maintainers. It covers the public export, version tags, asset verification and withdrawal.
