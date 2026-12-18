<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Administration console

[中文](console.md)

For Docker, follow the [install guide](install.en.md). Use Node.js 24 or 26 for a manual start. By default Status shows “No memory service connected (local)”. After you [connect your own service](connect-memory.en.md), the Memory section shows the selected backend, whether the memory service is reachable and whether it accepts writes. It identifies the read-only example. If an older service omits the status fields, write capability appears as unknown. Local memory is stored as plain files, by default in `memory/` under the deployment root, with folds in `folds/` and daily and weekly cards in `cards/`.

## Start and claim the console

Run these commands from the source root. For a separate deployment, give the console, bridge and engine the same `AGENT_DEPLOY_ROOT`. The bridge needs a `WORKDIR` entry in the deployment root’s `.env`. Set it to your working directory before starting the bridge. These commands start only the console.

The native example and Docker profile both default to the official Telegram endpoint for messaging and `getMe` verification. For a local Bot API in a native deployment, set `TELEGRAM_API_BASE` in the deployment root’s `.env` (overriding `endpoints.telegramApi`) and set `console.telegramApiBase` in your own profile to the same loopback URL. The Docker profile reads both defaults from `CONSOLE_TELEGRAM_API_BASE`.

For a fresh install, use a short, writable, persistent directory in all three terminals. Unix socket limits count bytes in the full path including `/.agent-engine.sock`. Reuse the existing directory for an installed system. If it is too long, stop services first, back up and move the entire directory, and update `AGENT_DEPLOY_ROOT`, any `WORKDIR` pointing there and absolute paths in the persona selection file.

```sh
umask 077
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
export AGENT_DEPLOY_ROOT="$HOME/.agent-data"
mkdir -m 700 -p "$AGENT_DEPLOY_ROOT"
deploy/install-profile --units-dir deploy/local/units
test -e "$AGENT_DEPLOY_ROOT/.env" || printf 'WORKDIR=%s\n' "$AGENT_DEPLOY_ROOT" > "$AGENT_DEPLOY_ROOT/.env"
test -e "$AGENT_DEPLOY_ROOT/config.json" || printf '%s\n' '{"engineMode":"daemon","backendMode":"openrouter","heartbeatEnabled":false,"privateUserIds":[],"allowedGroups":{}}' > "$AGENT_DEPLOY_ROOT/config.json"
npm run console
```

Open `http://127.0.0.1:8787`. Read the current claim code from `console/setup-code` under the deployment root (mode 0600). It expires after 15 minutes or as soon as you use it. Claim the console and set a password of at least 12 characters. If setup times out before you set a password, restart the console and read the file again. Sign in again after 12 idle hours. On the first visit, the console uses your browser language. You can switch languages on the claim, password setup and login pages.

To reach a remote host, start this tunnel locally.

```sh
ssh -N -L 8787:127.0.0.1:8787 operator@example-host
```

Keep the connection open and visit `http://127.0.0.1:8787` locally. The profile’s `deployProfile.console` section can set `port`. For a different listening address, set `host` and `allowRemote: true`. Startup logs record the address. For direct TLS, set `tls: { certFile, keyFile }` to PEM paths on the server. For a reverse proxy, list its IP addresses in `trustedProxies`. The console honors forwarded headers only from these direct peers. Configure the proxy to overwrite client-supplied forwarding headers or append the actual peer address. The default hosts are `localhost`, `127.0.0.1` and `[::1]`. Write requests with an Origin must match the scheme, host and port in use. Loopback callers omitting Origin still need a session and CSRF token for writes. Set `publicOrigin` for a reverse proxy or native console using another domain. Its host is allowed, its scheme sets the cookie’s Secure attribute and writes must supply that exact origin.

After upgrading a native console, use the entry point for your deployment to verify sign-in and a save.

- **Standalone loopback** (no `publicOrigin`). Open `http://127.0.0.1:8787` on the console host, or open it locally after starting the SSH tunnel above. Sign in with the administrator password, open Status, switch the console language and save. Reload to confirm that the saved setting persists.
- **Configured remote `publicOrigin`**. Before upgrading, check that the scheme, host and port in `deployProfile.console.publicOrigin` match the address you use, such as `http://192.0.2.20:8787`. After restarting, open that full address in your browser, sign in, save a language change and reload to confirm it. The SSH loopback entry is read-only. It can load the page and `GET /api/v1/session`. Claiming the console, signing in and saving are unavailable through that entry.

## Wizard and files

1. Enter the Telegram bot token and owner’s numeric ID. After verifying the bot, the console stores the owner ID as unverified and updates `BOT_TOKEN` in the deployment’s `.env` and `privateUserIds` in `config.json`, preserving other settings.
2. Add a station in the [station library](station-library.en.md). The library manages `stations.json` and the keys in `secrets/stations.json`.
3. Select the main, group and background chains. The deployment’s `config.json` stores these choices.
4. Select the example persona or copy it, enter the names and activate it. Docker mounts the application volume at the deployment root, `/data`. The selection is stored in `$AGENT_DEPLOY_ROOT/selection.json` and the editable copy in `$AGENT_DEPLOY_ROOT/console/persona/<id>/` on the application volume. Native installs default to the source root’s `deploy/local/selection.json` and store console copies in `$AGENT_DEPLOY_ROOT/console/persona/<id>/`. Edit the saved copy and use the [persona guide](persona-pack.en.md#select-and-verify) to reload the processes and verify the active pack and a test turn.
5. For an existing bot, stop the old poller and save the current menus first. On first startup the bridge processes updates still pending at Telegram. Even messages sent early may get replies. Keeping existing menus only affects menu sync. Sync replaces custom commands in the default, group and private menus. Choose **Keep existing menus and skip sync** before finishing to preserve them. Select **Next** at the AGY step. Finish the wizard. Docker starts the services automatically. For native use, follow the steps below. If you use AGY, open **AGY accounts** to enroll the first account.

Keeping menus saves `"syncCommandMenu": false` in the deployment root’s `config.json`. Both startup and periodic sync are skipped. Text commands still work. Set it to `true` to resume sync on the next check or restart.

The deployment’s `console/` directory uses mode 0700. Password hashes and sessions are stored in `auth.json`, progress in `wizard.json`, and language in `preferences.json`. These files, the code, generated persona files and the two Telegram settings files are written with mode 0600.

The console server verifies stations on behalf of administrators. By default, model-list and short-probe requests follow same-origin redirects. Each request allows eight seconds and up to 1 MiB of decoded response data. Deployers can explicitly allow local or private-network models in the [model outbound settings](station-library.en.md#model-outbound-settings). The console shows an error category if verification fails. After restoring a station-library backup, make sure the runtime user owns `secrets/` and `secrets/stations.json`. Library access resolves real paths and restores modes 0700 (directory) and 0600 (key file).

### Start the native engine and bridge

The example above initializes missing files for a fresh API deployment. Choose a short writable path for the socket and set `WORKDIR` to the absolute working directory. The profile installer writes companions into the source tree. The units directory only contains copies. The native example runs the console alone and has no engine adapter, so `unknown` is expected. If port 8787 is busy, free it or edit `deployProfile.console.port` in your own profile. Keep the console open. After the wizard, use two more terminals in the same source root with the same selection file. Start the engine first.

```sh
export AGENT_DEPLOY_ROOT="$HOME/.agent-data"
node agent-engine.js
```

Wait for `engine daemon 已启动`, then start the bridge in the other terminal.

```sh
export AGENT_DEPLOY_ROOT="$HOME/.agent-data"
node bridge.js
```

Wait for `[telegram] 已开始收信` and send a unique private message. Check the reply to that message. The example command `/agent_status` also reports reception. Stop the bridge before the engine. Docker manages the workers as well.

### Stop, upgrade or retire a native installation

1. In the three foreground terminals press Ctrl+C in the bridge, then the engine, then the console. Wait for each to exit. Stop managed services through their manager in the same order.
2. Back up the entire deployment root including hidden files, history and `console/persona/`, plus any external work directory. Save the source tree’s `deploy/local/selection.json` or the actual absolute `AGENT_DEPLOY_SELECTION_FILE`, custom profiles and persona packs. To retire, leave the processes stopped, disable any configured autostart and keep these files private.
3. For an upgrade, extract the verified new package to a separate directory. Restore your custom profiles, packs and selection before running any commands. Correct absolute paths that still point into the old source. In each terminal use the same original `AGENT_DEPLOY_ROOT`, selection and overrides (`AGENT_PERSONA_PACK`, `AGENT_DEPLOY_PROFILE` if set). If the old data lived inside the source tree, point the deployment root explicitly at that data and keep it intact.
4. From the new source root run `deploy/install-profile --units-dir deploy/local/units`, then `npm run console`. Sign in, check the active persona and model chains, then [start the engine and bridge](#start-the-native-engine-and-bridge). Check reception and a new private reply. If the setup wizard unexpectedly returns, stop and check the original data and selection paths before proceeding.

## Consecutive bot replies

Use the **Bot reply limits** page to limit consecutive bot replies. A group override takes precedence over the member default and then the global default. Zero means unlimited. Clearing a setting inherits the next level. With all three unset, the bridge uses the group’s existing limit, defaulting to three. Enter a group ID and limit to add an override.

The example and Docker profiles use `bot-limits.json` under the deployment root, which is on the application volume in Docker. If you override `PROJECT_BOT_LIMITS_FILE`, give the bridge and console the same value. A custom profile can set `deployProfile.console.botLimits: true` and point `paths.telegramBotLimitsFile` at the shared file. The bridge picks up changes the next time it reads the table, without a restart. On a conflict, reapply your edits to the latest values shown.

To correct the owner ID after setup, go to [Telegram settings and reload instructions](install.en.md#if-the-first-private-reply-does-not-arrive).

## AGY account pool

Enrollment needs the console, a running engine and the AGY login helper. The console connects to the engine at `.agent-engine.sock` under the deployment root. The engine reads the pool from `config.json` in that same directory and contacts the helper at `/run/agent-agy-enrollment/enrollment.sock`. The helper runs the AGY CLI and stores credentials in the login directories and account store on the host.

### Linux Docker

The default app image has neither the AGY CLI nor Python. Follow the [AGY enrollment guide](agy-enrollment.en.md) to run the helper on the Linux Docker host. Use the example service units and companion configuration from this release. Set the host paths for the AGY CLI, working directory, login root and account store, and create the directories. The example supports enrolling the first account into an empty store. If the reserved main account `_main` exists, the helper still checks its identity.

Install `agent-agy-enrollment.socket` and its instance service, then enable and start the socket. In the socket unit, set `SocketUser` and `SocketGroup` to the host UID and GID mapped to the container process (both default to 1000). Keep `SocketMode=0600`. Use the helper’s isolated host user and group for the instance service’s `User` and `Group`, and that group for the tmpfiles lock.

From the installation directory, mount the host socket directory so the container can still reach the socket after systemd recreates it. The command uses the memory override and its environment file if you connected memory first. If you connect memory later, the [memory guide](connect-memory.en.md#docker) keeps the AGY override.

```sh
(
  set -e
  if [ ! -e compose.agy.yaml ]; then
    cp "$(cat source-path)/deploy/docker/compose.agy.yaml" ./compose.agy.yaml
  fi
  set -- --env-file .env -f compose.yaml -f compose.agy.yaml
  if [ -f compose.memory.yaml ]; then
    set -- "$@" --env-file .env.memory -f compose.memory.yaml
  fi
  docker compose "$@" up -d --wait app
)
```

Subsequent installer upgrades reuse `compose.agy.yaml`. If you use a different host socket directory, change `source` in the installed override and keep the socket name `enrollment.sock`.

With this override, the app creates an empty pool when `$AGENT_DEPLOY_ROOT/config.json` on the data volume has no `agyMain` section. The initial AGY session scope is empty, so chats continue to use the API routes. For an existing AGY configuration, check that both `agyMain.enabled` and `agyMain.accounts.enabled` are `true`. A new pool can use `agyMain.accounts.pool: []`. If your Docker setup cannot mount the host Unix socket (for example, on Docker Desktop), run the console, engine and [the same helper](agy-enrollment.en.md) natively on Linux and enable both settings there.

### Enrollment and status

After finishing the wizard, open **AGY accounts**. If the engine is still starting, wait until the Status page shows it is running, then return to AGY accounts and retry. Select **Add an account**. Open the Google login link in your browser, sign in and paste the authorization code or complete landing-page URL into the console. Submitting clears the input. The page updates as enrollment progresses, and you can cancel while it is running.

After enrollment, the engine rereads the pool and the page refreshes the list. To switch accounts or read quota, continue with the host service below.

### Switch accounts and read quota in Linux Docker

1. On the host, copy [`account_switch_helper.py`](../../services/agy-helpers/accounts/account_switch_helper.py) next to the generated `deploy-profile.sh` used by the enrollment helper. Set `AGY_PROFILE_ACCOUNTS_ROOT` to `$AGY_PROFILE_HOME/accounts` in that file so both helpers use the same store. Keep `AGY_PROFILE_BIN` pointed at the host AGY executable. Stage [`agent-agy-account.socket`](../../deploy/profiles/example/units/systemd/agent-agy-account.socket) and [`agent-agy-account@.service`](../../deploy/profiles/example/units/systemd/agent-agy-account@.service). Set the instance’s `ExecStart` and `WorkingDirectory` to the installed script and host working directory. Use the enrollment helper’s isolated `User` and `Group`, and set `HOME` to `AGY_PROFILE_HOME`. In the socket unit, use the mapped app UID and GID for `SocketUser` and `SocketGroup`, with `SocketMode=0600`.
2. The switching helper needs a known active account. Keep the existing live credential pair and `accounts/ACTIVE` if both are already set up. For a fresh pool, enroll the first account, then run the block below as the isolated helper user before starting the switching socket. Set `agy_home` to `AGY_PROFILE_HOME` and `first` to the enrolled ID. The block sets up the two live credential files and writes the active ID after both copies succeed. If the store already has live credentials but no marker, identify that account and check that it is in the store before populating `accounts/ACTIVE`.

```sh
(
  set -eu
  umask 077
  agy_home=/path/to/agy-home
  first=acct1
  cd "$agy_home"
  test ! -e accounts/ACTIVE
  for credential in \
    .gemini/antigravity-cli/antigravity-oauth-token \
    .config/antigravity/credential-user-scope
  do
    test -f "accounts/$first/$credential"
    test ! -e "$credential"
    test ! -L "$credential"
  done
  for credential in \
    .gemini/antigravity-cli/antigravity-oauth-token \
    .config/antigravity/credential-user-scope
  do
    mkdir -p "$(dirname "$credential")"
    install -m 0600 "accounts/$first/$credential" "$credential"
  done
  set -C
  printf '%s\n' "$first" > accounts/ACTIVE
)
```

3. Install the two edited systemd units on the host, reload systemd and enable the socket. Add the following bind under the existing `services.app.volumes` list in `compose.agy.yaml`, beside the enrollment directory mount.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now agent-agy-account.socket
```

```yaml
      - type: bind
        source: /run/agent-agy-account
        target: /run/agent-agy-account
        read_only: true
        bind:
          create_host_path: false
```

4. Rerun the AGY Compose block above to apply the extra mount. From the same installation directory run the block below to merge settings into the app volume’s `$AGENT_DEPLOY_ROOT/config.json`. It keeps the enrolled roster and the configured session scope. Then restart the engine from **Status**.

```sh
docker compose --env-file .env -f compose.yaml exec -T app node - <<'NODE'
const { createConfigJsonStore } = require('/app/core/config/config-json-store.js');
const { join } = require('node:path');
const store = createConfigJsonStore(join(process.env.AGENT_DEPLOY_ROOT, 'config.json'));
store.update(config => {
  config.agyMain.enabled = true;
  const accounts = config.agyMain.accounts;
  accounts.enabled = true;
  accounts.socketPath = '/run/agent-agy-account/account.sock';
  accounts.usage = { ...accounts.usage, enabled: true };
});
NODE
```

5. Check the active account in **AGY accounts**. If a new pool shows no active account yet, select the account you initialized and confirm so the engine syncs the active ID from the helper. With a second enrolled account and an idle engine, select it and confirm the switch by pressing the same button again. Check that the active account changes. Select **Refresh quota** on an active pool account and check the new timestamp and quota windows. The host helper does not read quota for `_main`. If the active account is missing or the refresh fails, check the socket and per-connection service journal. See [account readings](agy-account-readings.en.md) for the state and quota fields.

```sh
systemctl status agent-agy-account.socket
sudo journalctl -u 'agent-agy-account@*.service' -n 50
```

## Engine control

Choose an adapter in `deployProfile.console.engine` in your profile.

| Adapter | Profile fields | Behavior |
| --- | --- | --- |
| `none` | None | Default. The wizard returns manual restart instructions. |
| `systemd` | `unit` | Queries and restarts the selected `.service` unit with `/usr/bin/systemctl`. |
| `launchd` | `target` | Queries and restarts a service such as `gui/501/org.example.agent` with `/bin/launchctl`. |
| `supervisor` | `socketPath` | Restarts the conversation engine and its companion processes in the Docker deployment through the same user’s Unix socket. |
| `command` | `restart`, optional `status` | Arrays contain an absolute executable path followed by fixed arguments. Status prints JSON such as `{"state":"running","since":null}`. |

The profile and console runtime user supply the host permissions needed to restart services.
