# 发布流程

[English](release.en.md)

发布候选由维护工作树里的公开导出清单生成。获授权的维护者完成下列检查后，把公开候选发布到 GitHub。用户可按 [Docker 安装指南](guide/install.md) 安装发行版。

本页写给仓库维护者，只想安装的人不用看。第 1、2 节在维护者自己的工作树里做，其中的 `release.cjs`、导出器和 `apps/scripts/refactor/` 下的人格检查脚本不随公开包分发。第 3 节起使用公开仓库。

普通快照锁检查只核对文件字节、大小和权限。仍用工作名或示例首页的候选请先[离线试用](guide/install.md#离线试用)。打标签前确认正式定名、未登记工作名清零、发布参数一致、HTTPS 首页有效。

## 1. 填写正式发布参数

在维护树的 `release/public/release.json` 填写正式产品名、仓库标识、组织显示名、公开仓库地址、首页和 Compose 参数。`installScriptUrl` 和 `releaseArchiveUrl` 分别设为正式主仓的 `/releases/latest/download/install.sh` 和 `/releases/latest/download/source.tar.gz`。核对 `repositorySlug` 对应主仓地址的最后一段小写名称。导出器会用这份参数生成公开文档、主页和安装器。

维护内置示例人格时，在维护树根目录生成快照并扫描。先确认选择的是示例包，再核对快照和待发布文本。

```sh
mkdir -p deploy/local
node apps/scripts/refactor/prompt-snapshot.cjs --pack example --out deploy/local/example-prompts.json
node apps/scripts/refactor/persona-leak-check.cjs
```

### 填写变更记录和首发说明

在维护树更新 [`CHANGELOG.md`](../CHANGELOG.md) 和双语[版本说明](release-notes.md)，把 `vX.Y.Z` 和 `YYYY-MM-DD` 换成本次的版本号和日期。后续版本改写版本说明的全文，变更记录只在最上面加一段。还留着占位时，第 4 节的标签检查会拒绝打包。发行工作流把两份版本说明合成 Release 页正文，英文在前。

## 2. 导出并验收公开候选

准备 Node.js 24 或 26、Git 和 npm。发布维护者从维护工作树根目录运行，私密名单保存在工作树外，每行一项。工具去掉每行首尾空白，跳过空行及以井号开头的注释行。名单须至少有一条有效记录。`--target` 指向维护树外尚不存在的新目录。

```sh
node apps/scripts/release/release.cjs rehearse \
  --names "$PRIVATE_NAMES_FILE" \
  --author-name 'Project maintainers' \
  --target "$NEW_CANDIDATE_DIR" > release-report.json
```

新目录的父目录需已存在。作者名和邮箱可通过 `--author-name` 与 `--author-email` 指定，邮箱默认使用 `noreply@example.invalid`。作者和提交者字段也参与总扫，选择发布署名时请一并复核。省略 `--target` 时，预演目录在运行结束后清理，仍会生成报告。

工具复用现有导出入口，比较两次哈希锁，在新建仓库写入时间固定的单个初始提交，报告提交哈希和文件清单。随后查验候选的工作区、全部 Git 对象和许可证，再把同一提交克隆到另一个干净目录验收。Git 使用本机文件传输，候选和验收副本的远端配置为空。

对保留的候选复查发布名。正式发布要求未登记的工作名为 0。隐私和许可证检查也可以对候选单独执行。

```sh
node "$NEW_CANDIDATE_DIR/apps/scripts/export/check-release-names.cjs" "$NEW_CANDIDATE_DIR"
node apps/scripts/release/release.cjs scan \
  --root "$NEW_CANDIDATE_DIR" --names "$PRIVATE_NAMES_FILE" > scan-report.json
node apps/scripts/release/release.cjs headers \
  --root "$NEW_CANDIDATE_DIR" --names "$PRIVATE_NAMES_FILE" > headers-report.json
```

`release.cjs` 的标准输出为 JSON，标准错误为中文摘要。退出码 `0` 表示自动检查通过，`1` 表示报告含验收失败，`2` 表示命令无法执行。即使指定了 `--target`，也要以报告为准。候选目录会保留用于定位报告里的问题。

### 查验报告

- **必须清零**覆盖名单、密钥形状、敏感身份和绝对路径，以及环境、数据库和日志文件形状。报告只保留位置和规则，名单命中以序号标识，内容片段不进入输出。
- **需人工确认**逐项列出大于 1 MB 的文件和二进制文件。核对内容及收录理由后，再决定能否发布。
- 示例邮箱、保留网段和已核对的公开夹具在工具的允许清单中登记理由。新命中优先查来源，并在公开清单或可发布内容上修正，再从空目录重新生成候选。
- `headers` 检查 JS、Python、`.sh`、以 `#!` 开头的无扩展名脚本、HTML 和 CSS 的 SPDX，以及项目声明、第三方条款及已登记的原始署名。拆分移植文件时也要逐个更新署名登记和第三方清单。

干净克隆会尝试 `npm ci --offline --ignore-scripts`。当前公开包未声明 npm 依赖，也没有 npm 锁文件。npm 拒绝这一步并返回 `EUSAGE` 时，装配器记为「无需安装」并继续验证。按[贡献指南的本地测试步骤](../CONTRIBUTING.md#本地测试)写入示例选择、安装示例档案，再运行公开验证。这条装配路径无需联网。若日后新增 npm 依赖导致本机缓存缺少锁定制品，预演会报告对应步骤。

维护树还应完成全量 `verify`、提示词和路径差分、用例数量、静态守护及 smoke 复核。发布时使用已经复核的候选提交哈希。

## 3. 推送公开源码到 GitHub

首次发布时，从刚验收的公开候选推送 `main`。`PUBLIC_REPO_URL` 取候选里的 `repositories.agent`。

```sh
PUBLIC_REPO_URL=$(cd "$NEW_CANDIDATE_DIR" && node -p 'require("./release/public/release.json").repositories.agent')
git -C "$NEW_CANDIDATE_DIR" remote add origin "$PUBLIC_REPO_URL"
git -C "$NEW_CANDIDATE_DIR" push -u origin main
```

已有公开 `main` 时，从其干净检出更新到本次导出的文件集，保留公开提交历史。对提交后的实际候选重新检查哈希锁、名称和隐私，再正常推送。在 GitHub 上确认 `main` 指向已验收的提交，且公开验证和 Docker workflow 已通过。

## 4. 推版本标签并等待 Release

在公开仓库检出中执行。将 `VERIFIED_COMMIT` 设为上一步核对过的公开提交哈希，`TAG` 使用本次版本号。

将核准的提交解到全新目录，令 `CLEAN_ARCHIVE_ROOT` 指向归档根，只含发行锁和锁内文件。推标签前在公开检出执行额外的标签检查，它还核对仓库与安装器地址。失败时停止发布。

```sh
node apps/scripts/export/verify-agent-public.cjs --tag "$CLEAN_ARCHIVE_ROOT"
```

```sh
TAG=v0.1.0
git tag -a "$TAG" "$VERIFIED_COMMIT" -m "$TAG"
git push origin "refs/tags/$TAG"
```

在 GitHub Actions 找到该标签的发行 workflow，确认打包、来源证明和发布三个步骤均成功。Release 页面应当显示 `install.sh`、`source.tar.gz` 和 `SHA256SUMS`。`source.tar.gz` 的根目录直接包含 `public-export.lock.json` 和 `deploy/docker/Dockerfile`，打包时将同一归档的 SHA-256 固定进安装器。安装器从该标签下载归档，校验摘要后解包，再由 Compose 构建。

## 5. 验证附件并实装

在公开检出按[核对指定版本的发行附件](guide/install.md#核对指定版本的发行附件)输入刚发布的标签，三项来源证明和两个 SHA-256 全部通过后，进入打印出的目录。运行 `sh ./install.sh --dry-run` 查看默认源码 URL，确认路径是 `/releases/download/<本次标签>/source.tar.gz`。在装好 Python 3.9、Docker 和 Compose v2 的干净机器上按 README 下载并校验安装器后执行，确认最新发行版下载成功、本机构建与 Compose 健康检查通过，并能打开控制台。记录被验证的标签和提交。

签名材料到位后，在 `release/public/release.json` 配对填写 `releaseSignatureUrl` 和 PEM 格式的 `releaseSigningPublicKey`。签名地址写成 `/releases/latest/download/source.tar.gz.sig`，打包时会固定到本次标签。发行 workflow 会先创建**草稿（`--draft`）** Release 以避免签名尚未上传前出现 404 断档。附件核对通过后，维护者在保存私钥的机器上对下载的 `source.tar.gz` 运行 `openssl dgst -sha256 -sign <私钥> -out source.tar.gz.sig source.tar.gz`，用 `gh release upload <本次标签> source.tar.gz.sig` 上传，再用公钥和正式制品重跑验签，最后运行 `gh release edit <本次标签> --draft=false` 正式公开。两项都留空时，安装器仍核对归档摘要和文件清单，并提示分离签名未验证。只填其中一项时，导出器会报错，安装器也会拒绝安装。

## 6. 撤下有问题的版本

安装器会毁数据、泄露凭据、把消息发给不该收的人，或附件被人换过时，立即撤版。小毛病直接发修订版。

以下命令需要仓库写权限。`BAD` 是要撤的版本，`GOOD` 是上一个能用的版本。首发没有上一版时跳过带 `GOOD` 的那一行。

```sh
REPO=owner/repository
BAD=v0.0.0
GOOD=v0.0.0
gh release download "$BAD" --repo "$REPO" --dir "withdrawn-$BAD"
gh release edit "$GOOD" --repo "$REPO" --latest
gh release edit "$BAD" --repo "$REPO" --prerelease
for asset in install.sh source.tar.gz source.tar.gz.sig SHA256SUMS; do
  gh release delete-asset "$BAD" "$asset" --repo "$REPO" --yes || true
done
```

1. 先存一份附件留证，再把上一版设为最新，把问题版标成预发布并删掉三件附件。这时按旧命令安装会因下载失败停下，不会装上问题版。
2. 在浏览器的无痕窗口打开最新版下载地址，确认拿到的是上一版。首发撤版时应当是 404。
3. 保留标签和 Release 页，把下面的告示放到页面最上方，再放到中英 README 的标题下面。改 README 后按[贡献指南](../CONTRIBUTING.md#本地测试)更新发行锁再推送。
4. 涉及安全时，在仓库的 Security 页发布公告，写清受影响版本和处理办法。另开一条置顶 issue，让已经下载的人能看到。
5. 修好后发新的版本号。撤掉的版本号和标签不再使用。

告示模板。方括号里的内容换成实际情况。

```text
[vX.Y.Z] 已撤下，请不要安装。
问题：[一句话说清会发生什么]
受影响：[版本和安装方式]
已经装了的话：[停用命令，或退回哪个版本]
凭据是否需要更换：[是/否，哪些]
修复版：[版本号，或预计怎么通知]

[vX.Y.Z] has been withdrawn. Do not install it.
Problem: [what happens, in one sentence]
Affected: [versions and installation methods]
If you already installed it: [stop command, or the version to return to]
Replace credentials: [yes/no, which ones]
Fixed version: [version, or how it will be announced]
```

记录撤版时间、执行人、原因和告示链接。
