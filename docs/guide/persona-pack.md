# 自定义人格包

[English](persona-pack.en.md)

人格包是由运行者选择的本地 CommonJS 模块。进程启动时安装它，通过 `section(name)` 读取角色文案和模板。复制整套示例，保留主题名、字段类型与函数参数。角色称呼集中在名册，通过模板参数传递。只从你信任的目录选包。

## 从示例复制

从仓库根目录运行，使用一个新的本地目录。Docker 部署可以在这份本地副本上开发和检查，再按下文把改动写进应用卷的副本。先为未修改的副本取一份基准。命令中引用的模块读取仓库根目录下的文件。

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

编辑 `deploy/local/persona`。入口保留 `module.exports = { personaPack }`，由 `section` 返回下表主题。

| 主题 | 填写内容 |
| --- | --- |
| `names` | 角色、发起者、群、同伴称呼和搜索别名。示例名册使用林禾、松岚和松间小组。 |
| `dm` | 私聊语气、输出习惯、工具可用性说明、试运行问候。 |
| `group` | 群聊应答节奏、证据核验和引用表达、纠正格式时的模板。直接写正文，空行分气泡。默认回复最新目标，可用 `[回复:编号]`、`[全群]`、`[贴纸:名字]`、`[沉默]` 或 `[表情:👀]`。末尾另起一行的 `[感受]` 和后文只供内部记录。桥仍能读取旧版 JSON。 |
| `agy` | 能力说明、交接提示、辅助段和草稿处理的文案。 |
| `heartbeat` | 自主记录、沟通、提醒和跟进方式。 |
| `heartbeat-burst` | 连发的分段语气和收束提示，保留阶段、条数和 `publicText` 字段。 |
| `memory` | 折叠、取证、摘要与卡片的写作要求。 |
| `status` | 状态提案、场景归属和证据引文的写法。 |
| `ui` | 菜单、桥与终端状态、维护反馈。由 `ui.js` 汇总各渠道子模块，修订清单保留数组类型。 |

各模板只构造数据或文本。账号、工作目录和端点放进 [部署档案](deploy-profile.md)，凭据交给进程的凭据来源。

## 选择和验证

### Docker

在控制台的「人格」页复制示例并启用副本。默认部署根是应用卷挂载点 `/data`。控制台将 `$AGENT_DEPLOY_ROOT/selection.json` 的 `personaPack` 指向应用卷内的 `$AGENT_DEPLOY_ROOT/console/persona/<id>/`。编辑这份副本。将本地编辑过的 `dm.js` 写入卷时，在安装目录运行下面的命令，把 `my-pack` 换成已创建的副本 ID。其他改动按相同方式换文件名。文件由应用用户写入卷。

```sh
docker compose --env-file .env -f compose.yaml exec -T app node -e '
  const fs = require("node:fs");
  const { writeText } = require("/app/services/console/server/files.cjs");
  const id = process.argv[1];
  const { join } = require("node:path");
  writeText(join(process.env.AGENT_DEPLOY_ROOT, "console", "persona", id, "dm.js"), fs.readFileSync(0));
' my-pack < /path/to/edited/dm.js
```

手工选择包时，将应用卷里的 `$AGENT_DEPLOY_ROOT/selection.json` 的 `personaPack` 改为容器内的绝对路径。刷新「人格」页，核对当前包。在「状态」页点「重启引擎」，让引擎、桥和 worker 一起重载。状态回到运行后，发一条私聊试消息核对修改过的称呼或语句。如果 Compose 覆盖设置了 `AGENT_PERSONA_PACK`，移除该环境覆盖，带齐原有 Compose 文件重建应用，选择文件才会生效。

### 原生

把可编辑副本的绝对路径写入源码根 `deploy/local/selection.json` 的 `personaPack`，可用上面复制的本地包。若用控制台复制，编辑 `$AGENT_DEPLOY_ROOT/console/persona/<id>/` 下那份。源码根 `persona/` 下的命名包也可以按目录名选择。已设置 `AGENT_DEPLOY_SELECTION_FILE` 时，改该变量指定的绝对路径，并让控制台与运行进程使用同一设置。要让选择文件生效，移除各进程启动环境里的 `AGENT_PERSONA_PACK` 覆盖。通过部署的服务管理器重启引擎、桥及加载人格的 worker。使用控制台时核对「人格」页的当前包，再用一轮私聊试消息核对改过的文字。如果改动了控制台的启动环境，也重启控制台。

### 比较提示词快照

通过核心的装包契约为副本生成修改后的群聊快照。未编辑时两个文件的比较应当为空。编辑后逐行核对预期角色文案和群格式变化。

```sh
node -e '
  const { installPersonaPack, requirePersonaSection } = require("./core/contracts/persona-pack.js")
  installPersonaPack(require("./deploy/local/persona").personaPack)
  const { groupModeSystemRules } = require("./core/turn/group-prompt-text.js")
  console.log(JSON.stringify({ names: requirePersonaSection("names"), group: groupModeSystemRules() }, null, 2))
' > deploy/local/persona-after.json
diff -u deploy/local/persona-before.json deploy/local/persona-after.json
```
