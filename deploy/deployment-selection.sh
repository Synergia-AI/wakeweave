#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# 调用方传入部署脚本所在的绝对目录，可从任意工作目录调用。
resolve_agent_selection() {
  node -e '
    const [directory, kind] = process.argv.slice(1);
    const path = require("node:path");
    const { resolveDeploymentSelection } = require(path.join(directory, "../apps/shared/deployment-selection.js"));
    try {
      if (!["profile", "persona"].includes(kind)) throw new Error("选择类型须为 profile 或 persona");
      process.stdout.write(path.dirname(resolveDeploymentSelection(kind)) + "\n");
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  ' "$1" "$2"
}
