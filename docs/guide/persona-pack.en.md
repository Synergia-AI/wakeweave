<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Customize a persona pack

[中文](persona-pack.md)

A persona pack is a local CommonJS module selected by the operator. Processes load it at startup and read text and templates through `section(name)`. Copy the full example and preserve section names, field types and function parameters. The roster supplies names to templates. Load packs only from directories you trust.

## Copy the example

Run this in the repository root with a fresh destination. For Docker, use this local copy to develop and inspect the pack, then apply edits to a copy on the app volume as described below. Capture a baseline from the unmodified copy. The modules in the command read files relative to the repository root.

```sh
mkdir -p deploy/local
cp -R persona/example deploy/local/persona
node -e '
  const { installPersonaPack, requirePersonaSection } = require("./core/contracts/persona-pack.js")
  installPersonaPack(require("./deploy/local/persona").personaPack)
  const { groupModeSystemRules } = require("./core/turn/group-prompt-text.js")
  console.log(JSON.stringify({ names: requirePersonaSection("names"), group: groupModeSystemRules() }, null, 2))
' > deploy/local/persona-before.json
```

Edit `deploy/local/persona`. Keep `module.exports = { personaPack }` at its entry point and return these sections from `section`.

| Section | What to customize |
| --- | --- |
| `names` | Names and search aliases for the persona, owner, group and peers. The example roster names the owner 林禾 (Lin He), the persona 松岚 (Song Lan) and the group 松间小组. |
| `dm` | Private-chat voice, output conventions, tool availability and trial greeting. |
| `group` | Reply timing, evidence, citations and correction templates. Write plain text with blank lines between bubbles. Replies target the latest message by default. Optional markers include `[回复:123]`, `[全群]`, `[贴纸:name]`, `[沉默]` and `[表情:👀]`. A final line starting with `[感受]` and everything after it stay private. The bridge still reads legacy JSON. |
| `agy` | Capability descriptions, handoffs, helper sections and draft handling. |
| `heartbeat` | Autonomous notes, communication, reminders and follow-up. |
| `heartbeat-burst` | Voice and closing for a series of messages. Keep the stages, counts and `publicText`. |
| `memory` | Instructions for folding history, gathering evidence, summarizing and writing cards. |
| `status` | Status proposals, scene attribution and evidence quotations. |
| `ui` | Menus, bridge and terminal status, maintenance feedback. `ui.js` combines channel modules. Keep revision lists as arrays. |

Templates produce text or data. Put accounts, working directories and endpoints in the [deployment profile](deploy-profile.en.md), and supply credentials through the runtime’s credential source.

## Select and verify

### Docker

In the console’s **Persona** page, copy the example and set the copy as active. The deployment root defaults to the application volume’s mount at `/data`. This sets `personaPack` in `$AGENT_DEPLOY_ROOT/selection.json` to the volume copy at `$AGENT_DEPLOY_ROOT/console/persona/<id>/`. Edit the files in that copy. To apply a locally edited `dm.js`, run the following from the installation directory, replacing `my-pack` with the ID of the copy you created. Repeat with the appropriate filename for each edited section. The app user writes the new file on the volume.

```sh
docker compose --env-file .env -f compose.yaml exec -T app node -e '
  const fs = require("node:fs");
  const { writeText } = require("/app/services/console/server/files.cjs");
  const id = process.argv[1];
  const { join } = require("node:path");
  writeText(join(process.env.AGENT_DEPLOY_ROOT, "console", "persona", id, "dm.js"), fs.readFileSync(0));
' my-pack < /path/to/edited/dm.js
```

To select a pack manually, edit `personaPack` in the volume’s `$AGENT_DEPLOY_ROOT/selection.json` to an absolute path inside the container. Reload **Persona** and check the displayed active pack. Use **Status → Restart engine** to reload the engine, bridge and workers together. Wait for the engine to show as running, then send a private test message and check for the edited name or wording. If a Compose override sets `AGENT_PERSONA_PACK`, remove that override and recreate the app with all its existing Compose files so the selection file can take effect.

### Native

Set `personaPack` in the source root’s `deploy/local/selection.json` to the absolute path of the editable copy, such as the local copy created above. For a copy created by the console, edit the one under `$AGENT_DEPLOY_ROOT/console/persona/<id>/` instead. A named pack in the source root’s `persona/` can also be selected by directory name. If `AGENT_DEPLOY_SELECTION_FILE` is set, use that absolute file path and give the console and runtime services the same setting. Remove any `AGENT_PERSONA_PACK` override from their launch environments to use the file selection. Restart the engine, bridge and any persona-consuming workers using your service manager, then check the active pack in **Persona** if you use the console and verify the edited wording in a private test turn. Restart the console as well if you changed its launch environment.

### Compare prompt snapshots

Use the same pack-loading interface to capture the revised group snapshot. The comparison should produce no output for an unchanged copy. After editing, review the diff for the intended changes to names, voice and group format.

```sh
node -e '
  const { installPersonaPack, requirePersonaSection } = require("./core/contracts/persona-pack.js")
  installPersonaPack(require("./deploy/local/persona").personaPack)
  const { groupModeSystemRules } = require("./core/turn/group-prompt-text.js")
  console.log(JSON.stringify({ names: requirePersonaSection("names"), group: groupModeSystemRules() }, null, 2))
' > deploy/local/persona-after.json
diff -u deploy/local/persona-before.json deploy/local/persona-after.json
```
