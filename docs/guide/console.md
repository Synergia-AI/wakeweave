<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 开源控制台

[English](console.en.md)

Docker 安装请见[安装指南](install.md)。手动启动控制台时使用 Node.js 24 或 26。

默认显示「未接记忆库（本地）」。[接入自备记忆服务](connect-memory.md)后，「状态」页的记忆区显示当前后端、记忆服务连通情况和写入能力。只读示例会单独标出。旧版缺少状态字段时，写入能力显示为未知。本地记忆是普通文件，默认在部署根的 `memory/` 下，折叠在 `folds/`，日卡和周卡在 `cards/`。

## 启动与首次领取

在代码根执行以下命令。另开一套部署时，让控制台、桥和引擎使用同一个 `AGENT_DEPLOY_ROOT`。桥依赖部署根 `.env` 的 `WORKDIR`。在启动桥之前按自己的工作目录填写这一行。下方命令只启动控制台。

原生示例和 Docker 档案默认都用 Telegram 官方接口收发消息和验证 `getMe`。使用本机 Bot API 时，在原生部署根的 `.env` 设置 `TELEGRAM_API_BASE`（覆盖 `endpoints.telegramApi`），并将自用档案的 `console.telegramApiBase` 设为同一个回环地址。Docker 档案从 `CONSOLE_TELEGRAM_API_BASE` 同时读取两端的默认值。

首次安装请选短且可写的持久目录，三个终端用同一路径。Unix 套接字限制按完整路径的字节数计算，包含 `/.agent-engine.sock`。已有部署请沿用原目录。若路径太长，先停服务，备份并完整迁移原目录，同时更新 `AGENT_DEPLOY_ROOT`、指向旧目录的 `WORKDIR` 和人格选择文件中的绝对路径。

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

默认打开 `http://127.0.0.1:8787`。从部署根的 `console/setup-code` 文件读取当前领取码，权限为 0600。领取码有效期 15 分钟，使用后立即作废。领取后设置至少 12 个字符的口令。如果领取步骤超时且口令尚未设置，重启控制台后重新读文件。会话空闲 12 小时后需要重新登录。首次打开时使用浏览器语言，领取、设口令和登录页都可以切换语言。

从本地建立到远程主机的 SSH 隧道。

```sh
ssh -N -L 8787:127.0.0.1:8787 operator@example-host
```

保持 SSH 连接，打开本地 `http://127.0.0.1:8787`。部署档案的 `deployProfile.console` 可指定 `port`。使用其他监听地址时设置 `host` 和 `allowRemote: true`，启动日志会记录监听地址。直接启用 HTTPS 时可在同一节设置 `tls: { certFile, keyFile }`，两项均为部署机上的 PEM 文件路径。启用反代时，可在同一节用 `trustedProxies` 配置受信任代理的 IP 地址列表，只有直接来自这些代理的请求才使用转发头。代理需覆盖传入客户端转发头或追加实际连接来源。默认接受 `localhost`、`127.0.0.1` 和 `[::1]`，依实际访问端口校验写请求的 Origin。回环调用不带 Origin 时，写操作仍须有会话和 CSRF。反代或原生控制台使用其他域名时设置 `publicOrigin`。该地址加入 Host 允许列表，其协议决定 Cookie 的 Secure 属性，写请求须提供相同的 Origin。

升级原生控制台后，用实际部署的入口验收登录和保存。

- **回环独立部署**（未配置 `publicOrigin`）。在控制台宿主直接打开 `http://127.0.0.1:8787`，或建立上面的 SSH 转发后在本机打开。用管理口令登录，在控制台「状态」页把语言切换为另一项并保存。重新载入，确认语言仍为刚保存的设置。
- **已配置远端 `publicOrigin`**。升级前核对 `deployProfile.console.publicOrigin` 的协议、主机和端口与实际访问地址一致，例如 `http://192.0.2.20:8787`。重启后在浏览器打开这个完整地址，登录并保存一次语言设置，重新载入确认保存成功。SSH 转发的回环入口只供读取页面和请求 `GET /api/v1/session`，不能领取、登录或保存。

## 向导和文件

1. 输入 Telegram bot token 和人类的数字编号。机器人验证通过后，控制台以未验证状态保存人类编号，并更新部署根 `.env` 的 `BOT_TOKEN` 和 `config.json` 的 `privateUserIds`。其他配置项保留。
2. 在线路库添加站点。线路表在 `stations.json`，密钥在 `secrets/stations.json`。这些文件由线路库管理。 [线路库与三条模型链](station-library.md)
3. 选择主链、群聊链和后台链。链设置保存在部署根 `config.json`。
4. 选择示例人格或复制一份，填写称呼后启用。Docker 的部署根是应用卷挂载点 `/data`。选择保存在 `$AGENT_DEPLOY_ROOT/selection.json`，编辑卷内的 `$AGENT_DEPLOY_ROOT/console/persona/<id>/` 副本。原生安装默认用源码根的 `deploy/local/selection.json`，编辑控制台保存在 `$AGENT_DEPLOY_ROOT/console/persona/<id>/` 的副本。修改后按[人格指南](persona-pack.md#选择和验证)重载进程，核对当前包并试一轮对话。
5. 接入已有 bot 时，先停止旧轮询器并记下旧菜单。首次启动会处理 Telegram 仍保留的待收消息，提前发的消息也可能收到回复。保留原菜单只影响菜单同步。同步会覆盖默认、群聊和私聊范围的自定义命令菜单，完成向导前可选「保留原菜单，跳过同步」。在 AGY 步点「下一步」。完成向导。Docker 由监督进程启动服务，原生示例按下方步骤继续。需要 AGY 时，再从「AGY 号池」页登记首号。

保留菜单时，部署根 `config.json` 保存 `"syncCommandMenu": false`，启动和定期检查都会跳过菜单同步。文字命令仍然可用。改回 `true` 后，桥将在下次检查或重启时同步。

完成向导后可从[「Telegram 设置」更正人类编号并重新加载](install.md#收不到首条私聊回复时)。

部署根 `console/` 使用 0700 权限。口令散列与会话在 `auth.json`，进度在 `wizard.json`，语言在 `preferences.json`。这些文件、领取码、生成的人格文件和 Telegram 更新的两个文件均以 0600 写入。

线路验证由控制台服务器发起，仅控制台管理员可以提交。模型清单和短探测默认允许同源重定向，每次请求最多 8 秒，解码后的响应正文最多 1 MiB。部署者可在[模型出站设置](station-library.md#模型出站设置)中明确放行本机或内网模型。验证失败时控制台显示错误分类。恢复线路库备份后，确保 `secrets/` 和 `secrets/stations.json` 归运行用户所有。线路库读写时会恢复目录的 0700 和密钥文件的 0600 权限，目录和文件均使用实路径。

### 启动原生引擎和桥

上例为全新 API 部署补建缺少的文件。选短且可写的路径放套接字，`WORKDIR` 填工作目录绝对路径。装档命令把伴随文件写进实际源码树，单元目录只保存副本。原生示例只启动控制台，未配引擎控制适配器，显示 `unknown` 属正常现象。端口占用时释放 8787 或在自用档案修改 `deployProfile.console.port`。保持控制台运行，完成向导后另开两个终端，都进入同一个源码根目录，沿用同一份选择文件。先启动引擎。

```sh
export AGENT_DEPLOY_ROOT="$HOME/.agent-data"
node agent-engine.js
```

看到 `engine daemon 已启动` 后，在另一终端启动桥。

```sh
export AGENT_DEPLOY_ROOT="$HOME/.agent-data"
node bridge.js
```

看到 `[telegram] 已开始收信` 后，用人类账号私聊一条独特内容，确认回复针对这条消息。示例命令 `/agent_status` 也会报告收信状态。停机先停桥，再停引擎。Docker 完整部署还会管理后台工作进程。

### 原生停机、换包和退役

1. 三个前台终端依次在桥、引擎、控制台按 Ctrl+C，每个都等退出后再停下一个。托管部署按同样顺序用服务管理器停止。
2. 备份完整部署根，含隐藏文件、历史和 `console/persona/`，以及外置工作目录。另存源码树的 `deploy/local/selection.json` 或实际的 `AGENT_DEPLOY_SELECTION_FILE` 绝对路径所指文件，以及自建部署档案和人格包。退役时保持停机，关闭已配置的自动启动，私密保存这些资料。
3. 换包时将验真的新源码解到另一目录。先还原自建档案、人格包和选择文件，修正仍指向旧源码的绝对路径。三个终端都沿用原 `AGENT_DEPLOY_ROOT`、选择文件及已有的 `AGENT_PERSONA_PACK`、`AGENT_DEPLOY_PROFILE` 覆盖。原先数据放在源码内时，显式将部署根指向原数据目录并保留它。
4. 从新源码根执行 `deploy/install-profile --units-dir deploy/local/units`，再执行 `npm run console`。登录后核对当前人格和模型链，按[原生启动顺序](#启动原生引擎和桥)启动引擎和桥，确认收信及新私聊回复。如果意外回到首次向导，先停下核对原数据目录与选择路径。

## 节拍

在「节拍」页可调整连续机器人回复的上限。按群限额优先，其次是本成员默认，再到全局默认。填 0 表示不限。清空任一项并保存会沿用下一层。全部未配置时，桥使用群原有的上限，缺省为 3。新增例外时填写群聊 ID 和限额。

示例和容器档案都使用部署根的 `bot-limits.json`。容器里的部署根由应用数据卷持有。已有 `PROJECT_BOT_LIMITS_FILE` 覆盖时，让桥和控制台使用相同值。自定义档案可设置 `deployProfile.console.botLimits: true`，并在档案的 `paths.telegramBotLimitsFile` 指向同一份文件。保存后会在桥下次查阅节拍表时生效，无需重启。遇到并发修改时，页面会显示最新配置，需要重新填写改动。

## AGY 号池

登记需要控制台、已就绪的引擎，以及 AGY 登录小帮手。控制台通过部署根里的 `.agent-engine.sock` 调用引擎。引擎从同一个部署根的 `config.json` 读取号池，并通过 `/run/agent-agy-enrollment/enrollment.sock` 调用帮手。帮手运行 AGY CLI，在宿主的登录目录和号仓库保存凭据。

### Linux Docker

默认应用镜像没有 AGY CLI 和 Python 运行环境。按[AGY 登记指南](agy-enrollment.md)在 Linux Docker 宿主运行帮手。使用本版源码的示例单元与伴随配置，按宿主上实际 AGY CLI、工作目录、登录目录和号仓库填写路径并建立目录。示例支持从空仓登记首号，已有保留主账号 `_main` 时仍检查其身份。安装 `agent-agy-enrollment.socket` 与对应的实例服务，启用并启动 socket。在 socket 单元里将 `SocketUser`、`SocketGroup` 设为容器进程映射到宿主的 UID、GID（默认均为 1000），保留 `SocketMode=0600`。实例服务的 `User`、`Group` 以及 tmpfiles 锁的属组使用宿主上建立的帮手隔离账号和组。

从安装目录挂载宿主 socket 所在目录。systemd 重新建立 socket 后，容器仍可访问。若先接了记忆服务，命令会自动带上记忆服务覆盖和环境文件。之后才接记忆服务时，[记忆服务指南](connect-memory.md#docker)也会保留 AGY 覆盖。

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

后续使用安装器升级时会继续加入现有的 `compose.agy.yaml`。自定义宿主 socket 目录时，修改安装目录中覆盖文件的 `source`，目录内的 socket 名仍为 `enrollment.sock`。

该覆盖在数据卷的 `$AGENT_DEPLOY_ROOT/config.json` 没有 `agyMain` 时自动建立空号池。聊天继续使用 API 线路，种子配置的 AGY 会话范围为空。已有 AGY 配置时，确认 `agyMain.enabled` 和 `agyMain.accounts.enabled` 都为 `true`，新号池可用 `agyMain.accounts.pool: []`。无法从 Docker 挂载宿主 Unix socket 时（例如 Docker Desktop），可在 Linux 原生运行控制台、引擎和[同一套帮手](agy-enrollment.md)，在原生部署的配置中启用上述两项。

### 登记与状态

完成向导后打开「AGY 号池」，引擎未就绪时等状态页显示运行，再回到 AGY 页重试。点「添加账号」。等 Google 登录链接出现后，用自己的浏览器打开它并登录。把 Google 给出的授权码或落地页的完整网址粘贴回控制台，然后提交。输入框在提交时清空，页面自动更新进度，也可以在登记中取消。

登记成功后，引擎回读号池，页面刷新名单。还要切号或查额度时，继续配置下列宿主服务。

### Linux Docker 切号和额度

1. 在宿主上，把 [`account_switch_helper.py`](../../services/agy-helpers/accounts/account_switch_helper.py) 放到登记帮手生成的 `deploy-profile.sh` 旁。其中 `AGY_PROFILE_ACCOUNTS_ROOT` 设为 `$AGY_PROFILE_HOME/accounts`，让两个帮手共用登录凭据仓库。`AGY_PROFILE_BIN` 指向宿主 AGY 可执行文件。准备 [`agent-agy-account.socket`](../../deploy/profiles/example/units/systemd/agent-agy-account.socket) 和 [`agent-agy-account@.service`](../../deploy/profiles/example/units/systemd/agent-agy-account@.service)。实例服务的 `ExecStart` 和 `WorkingDirectory` 指向实际脚本和宿主工作目录，`User`、`Group` 沿用登记帮手的隔离账号，`HOME` 设为 `AGY_PROFILE_HOME`。socket 单元的 `SocketUser` 和 `SocketGroup` 使用应用进程映射到宿主的 UID、GID，保留 `SocketMode=0600`。
2. 切号帮手需要已知的现役账号。已有现役凭据和 `accounts/ACTIVE` 时沿用它们。新号池先登记首号，再在启动换号 socket 之前，以隔离账号运行下面的命令。`agy_home` 填 `AGY_PROFILE_HOME`，`first` 填已登记的短号 ID。两份现役凭据就位后命令才写入现役标记。已有现役凭据但缺少标记时，先核对它们对应的账号以及该账号已在号仓，再补 `accounts/ACTIVE`。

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

3. 在宿主安装改好的两个 systemd 单元，重读单元后启用 socket。在安装目录的 `compose.agy.yaml` 里把下面的挂载项加入现有 `services.app.volumes`，与登记目录挂载并列。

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

4. 重跑上面的 AGY Compose 命令，使新挂载生效。在同一个安装目录运行下面的命令，将设置合并到应用卷内的 `$AGENT_DEPLOY_ROOT/config.json`，保留已登记的名单和现有会话范围。然后在「状态」页重启引擎。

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

5. 打开「AGY 号池」核对在用账号。若新号池尚未标出在用账号，先在页面选择刚初始化的短号并确认，让引擎从帮手同步现役状态。已有第二个已登记账号时，等引擎空闲，选中该号并用同一个按钮再次确认切号，确认在用账号变更。选在用的池内账号点「刷新额度」，核对新时间和额度窗口。宿主帮手跳过 `_main` 的额度。没有在用账号或刷新失败时，检查 socket 单元及按连接启动的实例服务日志。状态和额度字段见[号池读数](agy-account-readings.md)。

```sh
systemctl status agent-agy-account.socket
sudo journalctl -u 'agent-agy-account@*.service' -n 50
```

## 引擎控制

在自用部署档案的 `deployProfile.console.engine` 中配置适配器。

| adapter | 档案字段 | 行为 |
| --- | --- | --- |
| `none` | 无 | 默认值。在向导结束时返回手动重启说明。 |
| `systemd` | `unit` | 通过 `/usr/bin/systemctl` 查询并重启指定的 `.service`。 |
| `launchd` | `target` | 通过 `/bin/launchctl` 查询并重启指定服务，例如 `gui/501/org.example.agent`。 |
| `supervisor` | `socketPath` | 通过同用户可访问的 Unix 套接字重启 Docker 部署中的引擎与配套进程。 |
| `command` | `restart`，可选 `status` | 数组第一项为可执行文件的绝对路径，其余是固定参数。状态命令在标准输出返回 `{"state":"running","since":null}` 形状的 JSON。 |

重启所需的宿主权限由部署档案和控制台运行用户提供。
