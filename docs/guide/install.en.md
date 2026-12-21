<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Install with Docker

[中文](install.md)

Install Python 3.9 or later and OpenSSL (`openssl` is required to verify detached release signatures). Use a Linux server with Docker Engine and the Compose v2 plugin or a Mac running Docker Desktop. Have your Telegram bot token, your numeric Telegram ID and the URL and key for at least one OpenAI-compatible API ready. The bridge image uses Node.js 26 on Debian Trixie slim. The HTTPS proxy uses Caddy Alpine. Image references pin both the tag and digest.

## Try it offline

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

## Download and verify

**Candidate builds with a working name or placeholder homepage are for offline trials.** Use the offline steps above. Only use the download links after the maintainers confirm the final name, consistent release settings, a valid homepage and a clean archive that passes the release tag checks.

Use the **install.sh release attachment**. The source file `deploy/install/install.sh` is a template without a pinned digest. A successful `--dry-run` only previews the plan. Replace the example tag and digest before running commands.

### Verify a specific release

From the public source root with Node.js 24 or 26 and an authenticated GitHub CLI (`gh`), enter the published tag when prompted. Use the same tag for all three assets. The last command prints the verified directory only after all three attestations and both hashes pass.

```sh
(
  set -e
  printf 'Release tag: '
  read -r TAG || exit 1
  case "$TAG" in
    v[0-9]*)
      case "$TAG" in *[!A-Za-z0-9._+-]*) echo 'Invalid release tag' >&2; exit 1 ;; esac ;;
    *) echo 'Invalid release tag' >&2; exit 1 ;;
  esac
  RELEASE_REPO=$(node -p 'new URL(require("./release/public/release.json").repositories.agent).pathname.slice(1)') || exit 1
  ASSET_DIR=$(mktemp -d "${TMPDIR:-/tmp}/release.XXXXXXXX") || exit 1
  trap 'rm -f "$ASSET_DIR/install.sh" "$ASSET_DIR/source.tar.gz" "$ASSET_DIR/SHA256SUMS"; rmdir "$ASSET_DIR"' 0
  gh release download "$TAG" --repo "$RELEASE_REPO" --dir "$ASSET_DIR" -p install.sh -p source.tar.gz -p SHA256SUMS || exit 1
  cd "$ASSET_DIR" || exit 1
  for asset in install.sh source.tar.gz SHA256SUMS; do
    gh attestation verify "$asset" --repo "$RELEASE_REPO" --source-ref "refs/tags/$TAG" --signer-workflow "$RELEASE_REPO/.github/workflows/release.yml" || exit 1
  done
  verified=$(python3 -I - <<'PYTHON'
import hashlib, pathlib, sys
expected = []
for name in ("install.sh", "source.tar.gz"):
    with open(name, "rb") as source:
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    expected.append(f"{digest.hexdigest()}  {name}\n")
if pathlib.Path("SHA256SUMS").read_bytes() != "".join(expected).encode("ascii"):
    sys.exit("Invalid SHA256SUMS or SHA-256 mismatch")
print("OK")
PYTHON
  ) || exit 1
  [ "$verified" = OK ] || exit 1
  trap - 0
  printf '%s\n' "$ASSET_DIR"
)
```

Enter the printed directory and use its installer for the first run or upgrade below. Skip the download examples if you already verified those files. If you already have a trusted digest, choose one download below and run it in a new, empty directory. Only a verified installer is saved as `install.sh`.

The following steps install the latest release. The installer downloads the source archive from its own release tag and builds it locally with Compose.

Get the installer SHA-256 from a trusted source for the release, for example from `SHA256SUMS` after [verifying its provenance](#verify-a-specific-release). Copy the 64 hex digits on the `install.sh` line. Use Python 3 on both Linux and macOS. Stop on any error.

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
  ln "$installer" ./install.sh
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
  ln "$installer" ./install.sh
)
```

For a custom archive, set `WAKEWEAVE_RELEASE_URL` and a trusted `RELEASE_SHA256`. For a Git source, set `WAKEWEAVE_GIT_URL` and a trusted full `GIT_COMMIT`. With both sources configured, Git is used only if the download fails and `--verify-attestation` is off. Digest, provenance or signature failures stop installation. The archive root must contain `public-export.lock.json` and `deploy/docker/Dockerfile`. Maintainers can consult the [release procedure](../release.en.md).

The installation directory defaults to `~/wakeweave`. Run `sh ./install.sh --dir "/path/to/wakeweave"` to change it. Pass `--help` to see the options or `--dry-run` to preview the steps even on a machine without Docker. Downloading the release and building the image require internet access. Use Compose v2 with support for `up -d --wait --wait-timeout 150`. The installer waits up to 150 seconds for readiness.

For a new deployment, choose one of the two first-run commands below after verification succeeds. If you already have an installation, see [Update and stop](#update-and-stop).

With an installer from a tagged release, add `--verify-attestation` to your chosen command to verify the source archive’s build provenance with GitHub CLI. The check is bound to the repository, tag, and release workflow.

## First run on loopback

```sh
sh ./install.sh
```

The default console listens on the host’s `127.0.0.1:8787`. On the Mac running Docker, open `http://127.0.0.1:8787`. For a remote Linux host, replace the SSH login below and run this on the computer with your browser. Leave the session open and visit the same address.

```sh
ssh -N -L 8787:127.0.0.1:8787 user@server
```

## First run with a domain and HTTPS

> First-release note: this domain and HTTPS path is covered by offline tests but has not yet been run on a real host. Please open an issue if it fails. The default loopback install is not affected.

Point the domain’s DNS record at the Docker host and allow inbound TCP 80 and 443. Download and verify the installer as above, then substitute your domain in the following command. It enables Caddy to obtain a certificate and serve the console over HTTPS.

```sh
sh ./install.sh --domain console.example.com
```

Open the HTTPS address printed by the installer to complete setup. The console uses this origin for cookie security and write requests. Caddy and the console share a dedicated Compose network. Check for overlap with `172.30.87.0/24` before installation. Installation and upgrades copy `compose.yaml` from the release each time. For a custom network, update the subnet, allocation range, Caddy address and `CONSOLE_TRUSTED_PROXY` together in your build’s Compose template, then regenerate the public snapshot and digest.

See [shared-host setup](same-host.en.md) for separate services on the same machine.

## Complete the wizard

1. Enter the claim code and set a password of at least 12 characters. The code expires after 15 minutes. The installer prints it when run in a terminal. Without a terminal, follow the private-file instructions it prints. Automation can request the code with `--print-claim-code`. If it expires before you set a password, run `docker compose restart app` in the installation directory. Once the claim page is available again, read the new code from the mode-0600 file with `docker compose exec -T app sh -c 'cat "$AGENT_DEPLOY_ROOT/console/setup-code"'`.
2. For an existing bot, stop the old poller and save the current menus first. On first startup the bridge processes updates still pending at Telegram. Even messages sent early may get replies. Keeping existing menus only affects menu sync. Sync replaces custom commands in the default, group and private menus. Choose **Keep existing menus and skip sync** before finishing to preserve them. Get the token from BotFather. Enter the Telegram bot token and your numeric ID. The console verifies the bot and saves your owner ID as unverified. To find your own ID, export your account data locally as machine-readable JSON in Telegram Desktop. Include personal information and read `personal_information.user_id` in `result.json`. Use the positive integer, keeping the export private.
3. Add the provider URL and key in the station library and verify the station. If the model list is missing, empty, unreadable or restricted, enter a supported model when prompted and run the one-token probe. Choose routes for the main, group and background chains from verified stations.
4. Copy the example persona, enter the names and activate the copy. Select **Next** at the AGY step. Finish the wizard. Refresh Status until the engine is running and Telegram is receiving updates. The bridge logs `[telegram] 已开始收信` after the first successful long poll, which can take 30 seconds even when idle. If reception is pending, wait about 30 seconds and refresh Status. If still pending, check the latest bridge logs. No restart is needed.
5. Reception can start while the bridge is still processing earlier messages. Once it starts, use the registered account to send a unique new private message. Check the reply to that message.

See the [console guide](console.en.md) for the wizard or give the [guided setup instructions](../setup-with-ai.en.md) to your AI. A memory service is optional and off by default. If you run your own, [connect it](connect-memory.en.md) after installation.

### Incomplete migration

If startup reports an invalid `offset.txt` or `.drop-pending-done`, keep the bridge stopped.

1. Stop the old poller and any automatic restart. Stop the app with `docker compose stop` using the original project and overrides, or stop the native bridge, engine and console. Keep a complete private copy of both data directories, including hidden files and permissions.
2. Confirm the bot and deployment root. Docker stores app state on the original data volume under `/data`. Native installs use `AGENT_DEPLOY_ROOT`. Check that your copy includes hidden files. Compare the next update ID in `offset.txt`, the regular file `.drop-pending-done`, the inbox and delivery receipts in `telegram-live.jsonl`, and `telegram-live.jsonl.compact-floor.json` if present, all from the same backup.
3. Recover the complete, consistent set only after checking later updates and actual deliveries against the original. If any delivery is uncertain, keep the originals and pause for manual review. Never reset the cursor to zero, make up a marker, or resend blindly. After recovery start just one poller, wait for reception, then test with a unique new message.

### If the first private reply does not arrive

First run `docker compose logs app` from the installation directory. Check the latest startup and reception lines. For getMe failures check connectivity. For 401 or 404 check the entire `BOT_TOKEN` from BotFather, including the colon. For 404 also check the Bot API base (`TELEGRAM_API_BASE` and any `CONSOLE_TELEGRAM_API_BASE` override). For 409 stop competing pollers. Telegram settings only change the owner ID.

**Docker** reads the token from **`.env` under `/data`** in the app volume (`$AGENT_DEPLOY_ROOT/.env`). The host installation directory’s `.env` configures Compose. To replace an existing token line with the app running, use a private terminal in the original installation directory with the same Compose options. The command prompts silently, checks format only, preserves other settings and restarts the app on success. Paste the token at the prompt, never in the command.

```sh
bash -c 'set +x; IFS= read -rs -p "BOT_TOKEN: " value && printf "%s" "$value"' |
docker compose exec -T app node -e '
  const fs = require("node:fs");
  const { writeText } = require("./services/console/server/files.cjs");
  const token = fs.readFileSync(0, "utf8");
  if (!/^\d+:[a-zA-Z0-9_-]+$/.test(token)) throw Error("Invalid BOT_TOKEN format");
  const file = require("node:path").join(process.env.AGENT_DEPLOY_ROOT, ".env");
  const before = fs.readFileSync(file, "utf8");
  const line = /^[^\S\r\n]*BOT_TOKEN[^\S\r\n]*=[^\r\n]*/gm;
  if (!line.test(before)) throw Error("Missing BOT_TOKEN line");
  writeText(file, before.replace(line, "BOT_TOKEN=" + token), { expected: before });
' && docker compose restart app
```

**Native** users can use a private editor on the deployment root’s `.env` (0600). Replace the `BOT_TOKEN=` line without quotes and [restart the engine and bridge in order](console.en.md#start-the-native-engine-and-bridge). In either deployment check for duplicate overrides in `.env.openrouter`, which is read later. Keep credentials out of terminal output and logs.

Wait for the engine and a fresh `[telegram] 已开始收信` line. If replies are still missing, check the model route and correct the sending account’s numeric ID in **Telegram settings**. After changing it, choose **Status → Restart engine** and confirm in Docker, or restart both processes in the native order. Once reception resumes, send a distinct new private message and check its reply.

## Test a group chat

In BotFather, allow group membership with `/setjoingroups`. To receive ordinary group messages, disable privacy mode with `/setprivacy`. Remove and re-add the bot if it was already in the group when that setting changed. Add it to a test group. From the owner account registered in the wizard, send `/agent_on@YourBot` in that group, substituting the bot’s username. Wait for confirmation. To enable quiet mode, where a name match, @mention or reply to the bot can wake it, use `/agent_quiet@YourBot` instead. Ask a question mentioning the bot’s @username and check for its reply in the same group. Finishing the wizard saves the current console language for the example persona’s group confirmations and owner-only refusals. To change it later, save the language under **Status** and reload the bridge.

From the agent installation directory, inspect model requests at the time of your test. Find the entry with `outcome=accepted` in the turn’s `attempts` and read its `station`, `model` and `callKind`. With a group primary configured, `candidate` identifies the primary attempt, `group-fallback` a group fallback, and `group-main-fallback` or `group-main-cooldown` the main chain. When earlier attempts failed, use the model on the successful request.

```sh
docker compose logs --since 10m app | grep -F '[provider-timeline]'
```

## Enable and verify heartbeat delivery

**Before enabling**, an alarm that delivers a private message to the owner can start repeated follow-ups after 5 minutes without a qualifying reply, even overnight. The intervals increase from 5 to 15, 30 and 60 minutes, subject to readiness. Send a new private reply to end follow-ups. Cancelling a pending alarm cannot stop one that has fired. See [reply rules and timing](modules/heartbeat.en.md#alarm-follow-ups).

New installations set `heartbeatEnabled` to `false`. After the private chat test, run the following in the agent installation directory. It keeps existing settings, prepares a writable diary directory and restarts the container so both the engine and bridge read the change. The first entry in `privateUserIds` is the owner’s private-chat destination.

```sh
docker compose exec -T app node <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const { createConfigJsonStore } = require('./core/config/config-json-store.js');
const root = process.env.AGENT_DEPLOY_ROOT;
createConfigJsonStore(path.join(root, 'config.json')).update(config => {
  if (!config.privateUserIds?.length) throw Error('Complete Telegram setup first');
  config.diaryDir ||= path.join(root, 'diary');
  fs.mkdirSync(config.diaryDir, { recursive: true, mode: 0o700 });
  config.heartbeatEnabled = true;
});
JS
docker compose restart app
```

Keep the services running until an autonomous turn chooses to message the owner. Activity and the turn’s decision affect timing. Look for the new unsolicited message in Telegram. To confirm its receipt, find the `publication_commit` intent with `source=heartbeat` and `chatRef=owner_dm` in the deployment volume’s `.heartbeat/events.*.jsonl`. Match its `effectId` to a `publication_result` or `publication_reconcile` with `status=acked` and the Telegram IDs in `receipt.messageIds`. A turn record alone confirms scheduling. If startup fails, check the owner ID and that the container user can write to the diary directory.

**To disable**, set `heartbeatEnabled` back to `false` in the deployment root’s `config.json`. In Docker rerun the block above after changing only `config.heartbeatEnabled = true;` to `config.heartbeatEnabled = false;`. On native systems restart the engine and bridge. This pauses scheduling and preserves the ledger. Reply first to end an active follow-up.

## Update and stop

If Compose reports a port conflict, check the host binding `127.0.0.1:8787` and, for HTTPS, ports 80 and 443. Free the conflicting port. Once `.env` and `compose.yaml` exist, use the printed Compose retry command in that same directory. Keep all the original options. Running the first installation again will encounter the existing project. After a successful first-install retry, read the current claim code as printed in that directory, open the original console address and set the password in step 1. Restart the app only if the code expired before password setup.

### Back up before upgrading

Run this in the original installation directory. The app stops briefly and starts again when the archive is complete. The backup contains your bot token, model keys and chat history, so keep it where only you can read it.

```sh
(
  set -e
  umask 077
  backup="data-$(date +%Y%m%d-%H%M%S).tar.gz"
  docker compose stop app
  trap 'docker compose start app' 0
  docker compose run --rm --no-deps -T app tar -C /data -czf - . > "$backup"
  tar -tzf "$backup" > /dev/null
  printf '%s\n' "$backup"
)
```

The backup succeeded only if a file name is printed. Also save a copy of `.env`, `compose.yaml` and any override files you added.

### Upgrade

An upgrade rewrites the host `.env`, Compose file and Caddyfile and can remove the previous source tree. Save local edits separately. Only the managed settings such as project name and domain carry over. The named volume contains the application data. Previewing an upgrade does not validate the installation directory.

For a native console configured for remote listening, [check the browser origin before upgrading](console.en.md). Match `publicOrigin` to the scheme, host and port used by the browser.

Follow [download and verification only](install.en.md#verify-a-specific-release). Skip both first-install blocks in the README. Enter the verified directory and run the installer with `--upgrade`. If you used `--dir` on installation, pass the same directory again. Keep `.env` and `source-path` in that directory.

```sh
sh ./install.sh --upgrade
```

Upgrades retain your memory settings. To change or disconnect your service, see [connection settings](connect-memory.en.md).

An upgrade rebuilds the image and restarts the services using the original Compose project, domain and data volume. Telegram settings, routes, password, persona and history live in the named volume `<Compose project>_data`, mounted at `/data`. The installation’s `.env` records the project name. HTTPS certificates use a separate named volume.

The installer verifies the source archive before extraction and build. Without a signing key, it reports that the detached signature was not verified. For Git sources it checks the pinned commit and reports that archive digest, provenance and detached signature checks were skipped. Builds, startup and queries use the recorded project name. The application supervisor passes only the environment variables needed by its child processes. Use the wizard for Telegram and station credentials. For manually maintained built-in routes, put credentials in `.env.openrouter` under the container deployment root.

Public profiles log redacted upstream errors by default. To diagnose chat 4xx responses, set `AGENT_DUMP_400_DIR` in the application environment. The app removes known secrets before writing mode-0600 files under `provider-rejections`, with up to 64 KiB per record and 1 MiB total. New records are skipped when full. While active, cleanup runs once a minute and removes records older than 24 hours.

### Inbox migration and downgrade

New installations start with an empty inbox. Before upgrading, back up your data and leave space for another copy on the same filesystem. During its startup check the bridge automatically compresses legacy heartbeat delivery snapshots larger than 256 KiB into blocks. All receipts and deduplication records are retained. Disk size alone cannot predict memory use. Compaction processes the payload in batches, while indexes grow with the event count. For Docker, check bytes with `docker compose exec -T app sh -c 'wc -c "$AGENT_DEPLOY_ROOT/telegram-live.jsonl"'`, container memory with `docker stats --no-stream`, and `[spool]` messages in `docker compose logs app`. If compaction fails or stops early, check free space and the error code. Appends can continue and the next check after 30 minutes retries compaction.

**Before downgrading to a version without block support, stop all writers and back up the latest data volume.** Keep writers stopped and check the ledger for `heartbeat-publication-block` records. If present, run the first command from the new source root with `INBOX` set to the absolute path of the latest ledger. The destination must be new. For Docker, use the second block instead from your installation directory.

```sh
node apps/scripts/cutover/inbox-v1.cjs "$INBOX" "$INBOX.v1-new"
```

Docker

```sh
docker compose stop app
docker compose run --rm --no-deps -T app sh -c 'inbox="$AGENT_DEPLOY_ROOT/telegram-live.jsonl"; node apps/scripts/cutover/inbox-v1.cjs "$inbox" "$inbox.v1-new"'
```

The tool creates a legacy copy only. Open it offline with the old version and compare the delivery chain tip, acknowledgements and pending entries. Keep the latest `offset.txt`, `.drop-pending-done` and matching state. Check ownership and mode 0600, then atomically replace the ledger on the same filesystem before starting the old version. Test restart on a copy first. The expanded ledger may trigger another compaction and exhaust memory on the old version. If conversion fails, progress differs or delivery is uncertain, keep the original and pause the downgrade for manual review. Restoring an earlier backup after new traffic risks lost updates or duplicate sends.

### If an upgrade fails or you want the old version back

If the download, verification or build fails, the installer stops and says why. The old service keeps running and the installation directory is unchanged. Fix the cause and run the same command again.

If the build succeeds but the new version does not start, try the printed command first, then read `docker compose logs app`. Before proceeding, complete the [inbox checks](#inbox-migration-and-downgrade) above.

1. Download and verify the three assets of the **old** version as described in [Verify a specific release](#verify-a-specific-release).
2. Run the old `install.sh` with `--upgrade`. Pass the same directory if you used `--dir` on installation. The data volume is kept.
3. If the old version cannot read the new data or the data looks wrong, restore the pre-upgrade backup only if no messages, state or cursor changes have occurred since that backup. Replace the file name with your own.

```sh
(
  set -e
  backup=data-YYYYMMDD-HHMMSS.tar.gz
  tar -tzf "$backup" > /dev/null
  docker compose stop app
  docker compose run --rm --no-deps -T app sh -c 'find /data -mindepth 1 -delete && tar -C /data -xzf -' < "$backup"
  docker compose start app
)
```

Restoring empties the data volume before writing the backup. Chat history and settings from after the backup are lost. Messages already sent to Telegram are not withdrawn. Afterwards, wait until Telegram is receiving updates, then send a new private message.

### Upgrade log messages

- `跨机协调启动检查失败：COORD_UNAVAILABLE`, `[flow-ack] 恢复失败` and `[migrate] 通知仍待恢复` can appear on every start. They concern an optional coordination service for several bots on several machines. With a single bot there is no such service. Private chats and ordinary groups are unaffected, so you can ignore these lines.

- `[engine-checkpoint] 缺少首次换版种子；请求现存事件` means the bridge found existing engine events without a notification checkpoint and requested the retained events again. A routine Docker upgrade needs no maintenance seed. Leave the services running while replay finishes. If a notification seems missing or duplicated, look for its event ID and `delivery=confirmed` in `docker compose logs app`, check the matching receipt or pending entry in the data volume’s `.agent-notification-checkpoint.json`, and compare it with your Telegram chat.
- `[memory-worker] 文件中继临时票据对账未完成` means startup could not finish matching temporary file-relay tickets with queued jobs. A routine upgrade needs no manual reconciliation when jobs continue to finish. Let the worker run and wait for the expected card. If it remains missing or the message recurs, use the job ID to check the same job’s `done` or `failed` record in the worker queue and look for the reported error code in `docker compose logs app` before retrying.

### Uninstall

**To stop using it but keep the data**, run `docker compose --profile https down` in the installation directory. This removes the containers and networks and keeps the volumes. Keep the directory, and `docker compose up -d --wait` starts it again as it was.

**To remove everything**, [make a backup](#back-up-before-upgrading) first. The command below deletes this project’s containers, images and data volumes. Chat history, cards, keys and certificates cannot be recovered.

```sh
docker compose --profile https down -v --rmi all
```

Then delete the installation directory yourself. If you no longer need the bot, revoke its token with `/revoke` or remove it with `/deletebot` in BotFather, and disable the keys at your model stations. If you installed AGY helpers, disable their systemd units on the host.

For native deployments, see [stopping, upgrading and retiring](console.en.md#stop-upgrade-or-retire-a-native-installation).

### Pause, resume or rebuild

In the original installation directory, choose **one line** for the desired action, in order of pause, resume, remove containers while keeping volumes, or recreate from the retained volumes. Keep the same project and files. This also applies to the backup, restore and uninstall commands. For overrides, insert the original `--env-file .env -f compose.yaml`, then `-f compose.agy.yaml` or `--env-file .env.memory -f compose.memory.yaml` as applicable after `docker compose`. Leave out `-v` to keep your data.

```sh
docker compose stop
docker compose start
docker compose --profile https down
docker compose up -d --wait
```

For HTTPS, use the corresponding line below.

```sh
docker compose --profile https stop
docker compose --profile https start
docker compose --profile https down
docker compose --profile https up -d --wait
```
