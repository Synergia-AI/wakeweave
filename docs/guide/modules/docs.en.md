<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# docs · Public documentation

[中文](docs.md) · [Architecture](../architecture.en.md) · [Guide index](../README.en.md)

## Responsibility

`docs/guide/` explains installation, configuration, operation and module boundaries for users and contributors.

## Interface

The [guide index](../README.en.md) is the starting point. Both language versions of the architecture guide link to module interfaces, state and tests.

## State

Contributors maintain Markdown and Mermaid sources. The release exporter copies files listed in the public manifest. Runtime processes do not write to the documentation directory.

## Dependencies and callers

The documentation follows public source, deployment examples and tests. Readers arrive through the repository README or the guide index.

## Tests

`test/public/documentation.test.cjs` checks links, anchors and index coverage. `test/public/architecture.test.cjs` checks architecture references, diagram modules and bilingual structure.
