# 示例部署档案

复制这套档案作为自己的起点。这里的账号、群号、主机和业务目录用于演示。

## 桥、引擎和 worker

在 `index.cjs` 填齐各节。表中必填字段使用字符串，账号与群编号也保留字符串形式。地址填写调用方需要的完整 URL，`webSearchPrefix` 还需保留查询参数的前缀。文件和目录通常填写绝对路径。名称以 `HomeRelative` 结尾的两个字段相对于运行用户的主目录。

| 主题 | 填写内容 |
|---|---|
| `paths` | 工作目录、维护根、作品与卡片目录、缓存根和文件路径 |
| `endpoints` | 模型端点、记忆 Hub、Telegram、搜索、健康检查和 AGY 工具回环地址 |
| `telegram` | 心跳开场发送者、排除群和语义成员编号 |
| `heartbeatGroups` | 心跳路由名对应的获准 Telegram 群编号 |

在公开检出中，先按[贡献指南](../../../CONTRIBUTING.md#本地测试)选择示例人格并安装伴随文件。也可把下方两行保存为仓库根的 `install-local-deploy.cjs` 来预加载档案。预加载只负责装档，仍需选择人格包。可在公开仓库根运行以下命令，检查两个模块能否加载。

```js
const { installDeployProfile } = require('./core/contracts/deploy-profile.js');
installDeployProfile(require('./deploy/profiles/example/index.cjs').deployProfile);
```

```sh
AGENT_PERSONA_PACK=example node --require ./install-local-deploy.cjs -e 'require("./apps/shared/install-agent-persona-pack.js")'
```

实际启动引擎前，准备自己的档案、部署根、运行配置和模型线路。若预加载脚本已指向自用档案且已选好人格包，可运行 `node --require ./install-local-deploy.cjs agent-engine.js`。见[部署档案](../../../docs/guide/deploy-profile.md)和[控制台](../../../docs/guide/console.md)。示例中的 `endpoints.telegramApi` 指向本机测试端口，Docker 档案会覆盖它。

### 群信任、停机菜单和日记目录

在部署根的 `config.json` 中，`allowedGroups` 和群开门命令控制收件。`familyGroupIds` 单独列出可以使用内部群只读记忆工具的群号，例如 `["-21", "-22"]`。名单缺省或为空时，所有获准收件的群都按外部群处理。填写信任名单本身不会开门。

示例档案的私聊菜单和命令处理器都关闭跨桥停机控制。部署档案的 `runtimeIdentity.diaryArchiveDir` 可以填写记忆树中已有的日记子目录名。缺省时优先采用旧档案配置的目录名，两者均未填写时使用 `archive`。

### 后台四站

后台卡片按 `config.json` 中 `foldModelChain` 的顺序取档。下表给出示例档案使用的站点名和地址，地址由对应环境变量提供。

| 站点 | 地址变量 | 示例值 | 凭据变量 |
|---|---|---|---|
| `station-a` | `BACKGROUND_STATION_A_URL` | `https://station-a.example.invalid/zen/v1` | `BACKGROUND_STATION_A_KEY` |
| `station-b` | `BACKGROUND_STATION_B_URL` | `https://station-b.example.invalid/v1` | `BACKGROUND_STATION_B_KEY` |
| `station-c` | `BACKGROUND_STATION_C_URL` | `https://station-c.example.invalid/v1` | `BACKGROUND_STATION_C_KEY` |
| `station-d` | `BACKGROUND_STATION_D_URL` | `https://station-d.example.invalid` | `BACKGROUND_STATION_D_KEY` |

链配置写为 `["station-a:example-model-a", "station-b:example-model-b", "station-c:example-model-c", "station-d:example-model-d"]`。站点会话请求头按引擎、状态卡、事件卡分别使用示例名称。

## 独立入口和部署制品

`companions.json` 左侧为各入口原有位置，右侧为本目录下的档案文件。安装器从当前选定的档案目录读取映射。组装独立制品时，将所选档案右侧文件的内容复制到制品内左侧位置，对应入口即可照常读取同目录档案。服务单元和 plist 同样使用所选档案的完整文件，保留原安装文件名。

- `terminal.sh` 填 SSH 主机与远端终端入口。原有 `AGENT_SSH_HOST`、`AGENT_TERMINAL_JS` 优先。
- `agy-accounts.sh`、`agy-rewind.sh` 填账号、CLI 和工作区路径。Shell 文件只写单引号包围的简单赋值。
- `coord.cjs`、`coord-install.sh` 填协调服务的客户端地址、监听地址、端口与文件位置。安装档和服务单元中的路径与地址须对应。
- `drawing.cjs` 填绘图服务根、服务 socket、鉴权文件前缀及图片供应商主机。让它们与绘图服务单元对应。
- `solRunner.cjs` 填服务账号前缀、请求与响应的共同根、运行用户目录和 CLI 运行时位置。
- `units/` 填系统服务和计划任务的实际工作目录、启动命令、监听位置及权限路径。

伴随文件应随服务代码由部署方管理。密钥继续从原有的环境变量或凭据文件读取，档案只填路径和非密钥配置。
