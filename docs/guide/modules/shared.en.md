<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# shared · Shared modules

[中文](shared.md) · [Architecture](../architecture.en.md)

## Responsibility

Shared modules provide group messaging state, rate limiting, shutdown policy and related utilities. `MANIFEST.tsv` registers the bundled copies and shared lookup keys.

## Interface

`core/config/deploy-root.js` resolves shared modules from a directory specified by `AGENT_SHARED_ROOT`, a workspace shared directory or the bundled copy.

## State

`shared/MANIFEST.tsv` ships with the source. Shared utilities read state paths supplied by callers. Group rate limiting and shutdown components can maintain records at deployment-configured locations. Enabled features determine which files are created.

## Dependencies and callers

Shared modules use peers, the standard library or files provided by the deployment. The bridge, channels, services and verification scripts reuse these implementations.

## Tests and extension points

Public tests under `shared/` cover group flow, rate limits and shutdown state. `test/public/engine-assembly.test.cjs` verifies bundled compatibility keys.

Select a compatible shared directory through the shared-root environment setting, or use the bundled mapping. Preserve lookup keys and exports when replacing implementations. The manifest records keys and bundled paths.
