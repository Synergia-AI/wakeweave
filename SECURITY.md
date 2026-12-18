<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 安全政策 / Security policy

## 怎么私下报告 / Report privately

安全问题请不要发 issue、讨论或群聊。打开[私密报告入口](https://github.com/synergia-ai/wakeweave/security/advisories/new)，登录 GitHub，填表提交。只有你和仓库维护者能看到内容。

Do not report security problems in issues, discussions or chats. Open the [private report form](https://github.com/synergia-ai/wakeweave/security/advisories/new), sign in to GitHub and submit it. Only you and the repository maintainers can see the report.

请写清四件事。 / Please include four things.

1. 版本号和安装方式。 / The version and how you installed it.
2. 怎么触发，一步一步写。 / How to trigger it, step by step.
3. 别人能借它做什么。 / What someone could do with it.
4. 你是否已经告诉过别人，想不想在公告里署名。 / Whether you told anyone else, and whether you want credit in the advisory.

先删掉令牌、密钥、聊天编号和聊天内容。凭据已经泄露时，先换掉再报告。在 BotFather 用 `/revoke` 换 bot 令牌，模型密钥到对应站点更换。

Remove tokens, keys, chat IDs and chat content first. If a credential has leaked, replace it before you report. Use `/revoke` in BotFather for the bot token, and your provider’s site for model keys.

## 哪些算安全问题 / What counts

- 没登录就能读写控制台，或绕过主人身份让 bot 执行命令。 / Reading or changing the console without signing in, or making the bot run commands as someone other than the owner.
- 令牌、密钥或聊天内容出现在日志、页面或发出的消息里。 / Tokens, keys or chat content appearing in logs, pages or sent messages.
- 私聊内容被带进群聊，或群成员读到不该看的内容。 / Private chat content reaching a group, or group members seeing what they should not.
- 安装器装上了没通过核对的文件。 / The installer accepting files that failed verification.

模型答错、拒答或语气不对，请走普通 issue。 / For wrong answers, refusals or tone, open an ordinary issue.

## 之后会怎样 / What happens next

维护者会在同一份报告里回复，确认问题、商量修复和公开时间。修复发布前请先不要公开细节。

Maintainers reply in the same report to confirm the problem and agree on a fix and disclosure date. Please keep the details private until a fix is released.

## 支持的版本 / Supported versions

只有最新发布版接收安全修复。 [发行版](https://github.com/synergia-ai/wakeweave/releases)

Only the latest release receives security fixes. [Releases](https://github.com/synergia-ai/wakeweave/releases)
