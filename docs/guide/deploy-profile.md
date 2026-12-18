# 自定义部署档案

[English](deploy-profile.en.md)

部署档案提供路径、端点和 Telegram 默认值。启动入口先加载 `index.cjs` 的 `module.exports = { deployProfile }`，校验后按主题读取字符串字段。独立服务还通过安装器生成的伴随文件读取对应设置。

## 从示例复制

从仓库根目录运行。以下步骤给刚复制的档案暂存制品，便于检查。目录须尚未用于另一份自定义档案。

```sh
mkdir -p deploy/local
cp -R deploy/profiles/example deploy/local/profile
node -e '
  const fs = require("node:fs")
  const path = require("node:path")
  const file = "deploy/local/selection.json"
  const selection = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { personaPack: "example" }
  selection.deployProfile = path.resolve("deploy/local/profile")
  fs.writeFileSync(file, JSON.stringify(selection, null, 2) + "\n")
'
deploy/install-profile --root deploy/local/profile-preview --units-dir deploy/local/profile-preview/units
```

编辑 `deploy/local/profile`，在 `index.cjs` 保留示例的完整字段集。群编号和账号编号使用字符串。

| 主题 | 填写内容 |
| --- | --- |
| `paths` | 运行目录、维护根、作品和卡片目录、缓存、套接字和配置文件。键名以 `HomeRelative` 结尾的路径相对运行用户主目录。 |
| `endpoints` | 模型、Telegram、Hub、搜索和健康检查地址。保留搜索端点需要的查询前缀，AGY 工具绑定使用主机字段。 |
| `telegram` | 心跳开场、排除群和语义归属使用的账号或群编号。 |
| `heartbeatGroups` | 现有心跳路由键对应的 Telegram 目标编号。 |

| 伴随配置 | 填写内容 |
| --- | --- |
| `terminal.sh` | 远端终端入口和连接主机。 |
| `agy-accounts.sh`、`agy-rewind.sh` | AGY CLI、工作区和账号池目录。保留简单的单引号赋值格式。 |
| `coord.cjs`、`coord-install.sh` | 协调服务的监听、客户端连接和安装位置。 |
| `drawing.cjs` | 绘图路径、服务套接字、鉴权文件路径与所用供应端。 |
| `solRunner.cjs` | 写卡运行用户、请求和响应目录、CLI 位置。 |
| `units/` | 服务进程的用户、入口、工作目录、套接字和权限路径，与伴随配置配套。 |

凭据从运行入口要求的环境变量或凭据文件注入。档案只保存设置和文件位置。

## 选择和验证

将自用档案的绝对路径填入 `deploy/local/selection.json` 的 `deployProfile`。`AGENT_DEPLOY_PROFILE` 优先于选择文件，可填档案名、绝对目录或入口文件的绝对路径。`AGENT_DEPLOY_SELECTION_FILE` 可指定另一份选择文件的绝对路径。运行上面的本地示例前检查这两个变量，以免暂存其他档案。安装器以模块入口所在目录查找档案制品。检查装档器读取的节，再重新暂存，核对路径与单元内容。`--root` 只指定伴随文件的输出根。安装器将 `units/` 下的制品按相对路径复制到 `--units-dir` 指定的目录，省略该参数时跳过单元。服务由运行环境启动。

```sh
node -e '
  const { resolveDeploymentSelection } = require("./apps/shared/deployment-selection.js")
  const { installDeployProfile } = require("./core/contracts/deploy-profile.js")
  const requiredSections = require("./core/contracts/deploy-profile-fields.js")
  const profile = require(resolveDeploymentSelection("profile")).deployProfile
  installDeployProfile(profile)
  console.log(Object.keys(requiredSections).join(", "))
'
deploy/install-profile --root deploy/local/profile-preview --units-dir deploy/local/profile-preview/units
node --test test/offline/deploy/example-configuration.test.cjs
```

第一条命令校验所选档案，列出装档契约要求的四个主题，第二条应生成 9 个伴随文件及 19 个单元。每份档案自带 `companions.json`，安装器以所选档案登记的名称暂存单元。最后一条走示例选择，核对安装制品，并扫描候选公开文件中的具体档案引用。部署方另外检查自己的档案、快照、暂存单元和工作区待提交文件，避免把真实编号、路径或凭据信息带到发布物。
