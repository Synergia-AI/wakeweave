<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# test · Verification and fixtures

[中文](test.md) · [Architecture](../architecture.en.md)

## Responsibility

`offline/` checks module behavior and contracts. `public/` checks the docs, site, installer and release lock. `smoke/` holds probes that you run separately. See below for the default `verify:public` suites. `helpers/` and `fixtures/` provide reusable inputs.

## Interface

Test names and process exit codes report results. Public configuration checks use example data and the Node standard library.

## State

Tests read source, the release lock and synthetic fixtures. File and database tests use temporary directories and clean them up. `test/public/documentation.test.cjs` only reads files. `test/public/guide-commands.test.cjs` also runs selected guide steps with simulated commands in temporary directories.

## Dependencies and callers

Tests use the modules under test, controllable clocks, simulated interfaces and temporary directories. Local developers, CI and release checks consume the results.

## Tests

See the [contribution guide](../../../CONTRIBUTING.md#local-tests) for the example selection and deployment profile. In the public snapshot, `npm run -s verify:public` checks the release lock and runs the following suites.

- `test/public/engine-assembly.test.cjs` assembles shared modules, heartbeat resources and the engine with the example selection. It runs a private turn with an in-memory transport and checks history on disk.
- `test/public/documentation.test.cjs` checks relative links, guide coverage and bilingual README structure and link counts.
- `test/public/architecture.test.cjs` checks architecture references, diagram modules and bilingual structure.
- The exported `test/offline/` and `shared/` suites cover configuration, persistence, transport, routing, memory and shared behavior.

All suites use example data and synthetic transports. A few tests are skipped. Each skip states what it needs, such as a previous release archive or permission to listen on a socket. Skips do not indicate a failure.

## Extension points

Select a synthetic profile in an isolated subprocess and inject test implementations through core interfaces. Reuse fixtures from the same module where possible.
