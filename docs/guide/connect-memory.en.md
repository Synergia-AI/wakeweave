<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Connect your own memory service (optional)

[中文](connect-memory.md)

The public example profile defaults to local memory. Owner private-chat turns and the local terminal search daily, weekly and monthly cards and fold logs by keyword, checking up to the latest 24 files per collection. Local recall reads only the last 64 KiB of each file and returns up to 5 excerpts per turn. These excerpts come from matching lines in the scanned tails, so earlier content may be out of reach.

No setup is required. Status shows “No memory service connected”. The bridge ships the client interface. See the [bilingual contract](../../contracts/memory-service/README.md) and [wire examples](../../contracts/memory-service/examples.json).

## HTTP

Implement search, full reads and writes in your service. Save the fragment as memory-connection.json readable only by the operator. Replace the example URL with an address reachable by the bridge. Path prefixes are allowed. Omit credentials, query and fragment from the URL. For authentication add a token string inside memoryService. Your service identifies the caller by its Bearer credential. Import replaces the entire connection, so omitting token removes the old credential.

```json
{"memoryService":{"type":"http","baseUrl":"https://memory.example.invalid/v1"}}
```

For native deployments run the following from the source root with AGENT_DEPLOY_ROOT pointing to the directory containing config.json. Restart the engine after a successful import.

```sh
node apps/scripts/memory/connect-memory.cjs < memory-connection.json
```

## Docker

If app can already reach the service, run the in-container import below via docker compose exec -T app from the installation directory, then restart app. For a separate network, place the fragment in the installation directory and replace MEMORY_PROJECT_default with your existing external network name. These commands retain the console and AGY networks. Upgrades reuse the override.

```sh
(
  set -e
  set -- --env-file .env -f compose.yaml
  if [ -f compose.agy.yaml ]; then set -- "$@" -f compose.agy.yaml; fi
  docker compose "$@" exec -T app \
    node /app/apps/scripts/memory/connect-memory.cjs < memory-connection.json || exit "$?"
  cp "$(cat source-path)/deploy/docker/compose.memory.yaml" ./compose.memory.yaml
  (umask 077; printf 'WAKEWEAVE_MEMORY_NETWORK=%s\n' 'MEMORY_PROJECT_default' > .env.memory)
  set -- "$@" --env-file .env.memory -f compose.memory.yaml
  docker compose "$@" up -d --force-recreate --wait app
)
```

## Verify and disconnect

Check Status in the console. Connected means search is reachable. Write support is unknown without status metadata. Send synthetic text through hub_remember, check for stored, then verify the ID and content via hub_search and hub_get. Search before resubmitting uncertain writes. Group replies must echo the group context and exclude private content. HTTP replaces local excerpts for retrieval. Local history, daily and weekly cards and folding continue.

To disconnect, import the fragment below and restart. Importing none also removes the saved address and credential.

```json
{"memoryService":{"type":"none"}}
```
