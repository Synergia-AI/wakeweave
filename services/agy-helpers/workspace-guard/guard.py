#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# CLI 工作区工具闸只放行搜索和工作区内读取，其他自带工具直接拒绝。
# 本部署的工具以后以 mcp_ 开头接进来，由引擎按回合放行，这里不拦。
import json, sys, os, time
from pathlib import Path
ALLOW = {"search_web", "read_file"}
try:
    data = json.load(sys.stdin)
except Exception:
    data = {}
name = str((data.get("toolCall") or {}).get("name") or "")
try:
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "guard.log"), "a") as f:
        f.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "tool": name, "allowed": name in ALLOW or name.startswith("mcp_")}, ensure_ascii=False) + "\n")
except Exception:
    pass
if name in ALLOW or name.startswith("mcp_"):
    print(json.dumps({"decision": "ask"} if name == "read_file" else {"decision": "allow"}))
else:
    try:
        profile = json.loads(Path(__file__).with_name("deploy-profile.json").read_text(encoding="utf-8"))
        owner = profile["ownerDisplay"]
    except (OSError, ValueError, KeyError):
        owner = "用户"
    reason = f"这条线上不提供这个工具（{name}）。需要的话直接告诉 {owner} 这一步得换条线做。"
    print(json.dumps({"decision": "deny", "reason": reason}, ensure_ascii=False))
