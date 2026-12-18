<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 贡献指南 / Contributing

## 本地测试

在公开源码快照的根目录使用 Node.js 24 或 26。首次运行时写入示例选择、安装示例档案，再运行公开验证。

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
npm run -s verify:public
```

上面的命令核对原始快照。修改公开 Git 检出后，先用 `git add` 将要提交的新文件纳入跟踪，再按工作区中所有跟踪文件的内容重建发行锁、核对并运行公开验证。

```sh
node apps/scripts/export/refresh-public-lock.cjs
node apps/scripts/export/refresh-public-lock.cjs --check
npm run -s verify:public
```

将更新的发行锁 `public-export.lock.json` 与对应改动一起提交。PR 和 push 的 CI 都只用 `--check` 核对已提交的锁。若继续修改文件，请重新运行以上命令。维护者在公开导出时生成并校验发行快照的锁。

Dependabot 更新 Action 提交或 Docker 镜像摘要后，若公开验证和 Docker 验证都报发行锁不一致，维护者先核对来源和差异，再在该 PR 的公开检出中运行上面三条命令。将更新的锁提交到同一个 PR，重新跑两项验证。

## 提交前

- 核对受影响的测试。整套公开验证使用从改后源树重新导出的快照，核对哈希锁、离线测试和文档链接。
- 源码单文件最多 500 行。模块之间通过定义好的接口协作。新项目源码在开头用对应格式的注释写 `SPDX-License-Identifier: AGPL-3.0-only`。有 shebang 时从第二行写起。移植代码保留上游署名和适用许可，核对[第三方清单](THIRD_PARTY_NOTICES.md)。
- 检查改动和测试资料，移除凭据、个人数据和本地运行文件。报告漏洞请按安全政策操作。 [安全政策](SECURITY.md)

## Local tests

Use Node.js 24 or 26 from the root of the public source snapshot. On the first run, set up the example selection and deployment profile, then run public verification.

```sh
mkdir -p deploy/local
test -e deploy/local/selection.json || cp deploy/selection.example.json deploy/local/selection.json
deploy/install-profile --units-dir deploy/local/units
npm run -s verify:public
```

The commands above verify an unmodified snapshot. After editing a public Git checkout, use `git add` to track any new files you intend to submit. Rebuild the release lock from the working contents of all tracked files, check it, and run public verification.

```sh
node apps/scripts/export/refresh-public-lock.cjs
node apps/scripts/export/refresh-public-lock.cjs --check
npm run -s verify:public
```

Commit the updated lock `public-export.lock.json` together with the corresponding changes. CI for both PRs and pushes only checks the committed lock with `--check`. Rerun these commands after any further edits. Maintainers generate and verify the release snapshot’s lock during public export.

## Before submitting

- Rerun the affected tests. Run full public verification on a fresh export of the updated source to check the hash lock, offline tests, and documentation links.
- Keep source files to 500 lines or fewer. Use defined interfaces to work across module boundaries. Start new project source files with a `SPDX-License-Identifier: AGPL-3.0-only` comment, after the shebang if present. Preserve applicable licenses and credits for ported code and check the [third-party notices](THIRD_PARTY_NOTICES.md).
- Check changes and test material for credentials, personal data, and local runtime files and remove them before submitting. Report vulnerabilities as described in the security policy. [Security policy](SECURITY.md)
