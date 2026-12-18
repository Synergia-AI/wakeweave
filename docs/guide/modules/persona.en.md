<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# persona · Persona packs

[中文](persona.md) · [Architecture](../architecture.en.md)

## Responsibility

Persona packs supply names, prompt templates and interface wording. The example pack demonstrates the full interface.

## Interface

The CommonJS entry point exports `personaPack`. Its `section(name)` method returns the requested section.

## State

The example loads from `persona/example/` and supplies wording and templates. In Docker, the console writes custom packs under `console/persona/` in the deployment root and records the choice in `selection.json`. Applications load the chosen pack on startup.

## Dependencies and callers

The example loads only files in its own pack. The core defines section fields and parameters with its callers. Process entry points install the selected pack, then the core and channels read sections through the contract.

## Tests and extension points

`test/offline/deploy/example-configuration.test.cjs` assembles a group turn with the example persona. Compare edited text with the before-and-after snapshots in the [persona guide](../persona-pack.en.md).

The selector can load a different pack that preserves the sections, fields and template parameters. See [Customize a persona](../persona-pack.en.md).
