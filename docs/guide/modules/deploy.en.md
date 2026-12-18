<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# deploy · Deployment profiles

[中文](deploy.md) · [Architecture](../architecture.en.md)

## Responsibility

Deployment code manages local selection and profile artifacts. The profile installer generates companion files for the runtime and can stage service units.

## Interface

The `deployProfile` export supplies paths, endpoints and optional console and station library settings. A profile's `companions.json` maps its artifacts to installation paths. The Docker entry point is under `deploy/docker/`, and installation and upgrade scripts are under `deploy/install/`.

## State

The profile installer reads the selected templates and writes companion files and staged units. The Docker installer writes Compose files and the project settings to the host installation directory. Application data is stored in the named volume mounted at `/data`.

## Dependencies and callers

The installer resolves the selected package directory through the application selector. The core deployment contract validates profile fields. The bridge, daemon, terminal, workers and standalone services read their own settings and generated files.

## Tests and extension points

`test/offline/deploy/example-configuration.test.cjs` checks public example installation and assembly. `test/offline/install/install.test.cjs` uses fixtures to exercise Docker installation and upgrade.

Change the deployment profile through the selection environment variable or local JSON file. See [Deployment profiles](../deploy-profile.en.md).
