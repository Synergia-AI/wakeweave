<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# apps/supervisor · Process supervisor

[中文](supervisor.md) · [Architecture](../architecture.en.md) · [Docker installation](../install.en.md)

## Responsibility

`apps/supervisor/` is the application entry point in the Docker container. It starts, stops and restarts child processes by role.

## Interface

The local Unix socket in `apps/supervisor/control-server.cjs` accepts status and restart requests. On shutdown, the supervisor closes processes in sequence. When restarting the runtime group, it first drains in-flight bridge requests.

## State

The first start writes the initial `.env`, `config.json` and selection file under the deployment root. The supervisor reads `console/wizard.json` to decide when to start the runtime group. In the public Docker layout, `CONSOLE_SUPERVISOR_SOCKET` in `deploy/docker/Dockerfile` sets the control socket path. The socket has mode 0600 and its directory has mode 0700. Process state and restart backoff are held in memory.

## Dependencies and callers

Docker invokes the supervisor. The supervisor starts the console, engine, bridge and three workers, reusing deployment paths, station definitions and private file helpers. The console queries status and requests restarts over the socket.

## Tests

`test/offline/supervisor/supervisor.test.cjs` covers process order, environment propagation, backoff and the control socket. `test/offline/install/install.test.cjs` covers installer Compose wiring.
