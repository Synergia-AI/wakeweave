# 运行中登记 agy 账号

[English](agy-enrollment.en.md)

仅登记账号不会生成快照。草稿保密、存放位置和关闭方法见[「他的屏幕」实况快照](../agy-live-screen.md)。

控制台「AGY 号池」页的「添加账号」会启动隔离的 AGY 终端登录。用户在自己的浏览器打开 Google 登录链接，再贴回授权码或落地页的完整网址。收号之后，引擎把新号追加到原号池，立即回读。新号的额度先显示「未知」，成为现役后按原来的方式读取。

## 管理 RPC

四个请求都使用引擎已有的管理鉴权。

| 操作 | 参数 | 行为 |
|---|---|---|
| `begin_agy_enrollment` | `{}` | 开始登记。已有会话时返回 `busy`，并附当前的 `enrollment` |
| `read_agy_enrollment` | `{ enrollmentId }` | 查看进展。结束态保留三十分钟，引擎重启后旧 ID 返回 `not-found` |
| `submit_agy_enrollment_code` | `{ enrollmentId, code }` | 等码时接收一次。去首尾空白后为 1–4096 字符，不能有控制字符。格式错误返回 `bad-code`，仍可重贴 |
| `cancel_agy_enrollment` | `{ enrollmentId }` | 取消登录并保留已有文件。重复取消结束态时返回原结果 |

成功回包带 `ok: true` 和 `enrollment`，失败回包带 `ok: false`、`error`、中文 `message`。状态及失败样例见 [合同夹具](../../test/fixtures/agy-enrollment-states.json)。只有等码时带登录网址。等码十分钟，出网址最多六十秒，交码后最多等两分钟。

中断后重新开始时，先续最小的池外已收录号或凭据齐全的登录目录。终端确认为错码且登录目录没有凭据时，可重用该号名继续登录。已核对为大号或重复号的登录目录留档，后续开始时跳过。新号名取登录目录、号仓库和配置号池三处现有最大编号加一。小帮手收到取消或发现与引擎断开后，终止登录进程组。

若凭据已经收录，但号池未能保存或读回，检查引擎能否写入部署根的 `config.json` 和文件所在目录。Docker 下请检查 app 数据卷中的 `$AGENT_DEPLOY_ROOT/config.json`。修好权限后，回到「AGY 号池 → 添加账号」重试。帮手可复用已收录的凭据，继续把账号加进号池。

## Linux 部署

1. 按 [部署档案指南](deploy-profile.md) 生成伴随文件和暂存单元。将 `services/agy-helpers/accounts/` 的三个 `enrollment_*.py`、`add_account_lib.py`、可执行的 `enroll_account.sh` 和生成的 `deploy-profile.sh` 部署到实例服务的 `ExecStart` 所指目录。用专门的隔离账号运行。已有换号服务时，沿用它的隔离账号。
2. 按伴随配置建立登录根和号仓库，让隔离账号持有这两个目录，模式为 `0700`。示例档案的 `AGY_PROFILE_REQUIRE_MAIN='0'` 支持从空仓登记第一个账号。已有 `_main` 时，帮手仍须能读取其中的 OAuth 令牌，以排除主账号。需要预留主账号的部署请设为 `'1'`，未设置该字段时也要求核对主账号。新账号目录及两件凭据分别为 `0700` 和 `0600`。
3. 安装暂存的 `tmpfiles` 档并将 FILE 换成档案路径，执行一次 `systemd-tmpfiles --create FILE`。隔离账号须能打开加号锁。样例模式为 `0660`、属主为 root、属组为隔离账号的组。确认没有登记在跑时再调整锁的权限，保留同一锁路径。
4. 安装 `agent-agy-enrollment.socket` 与 `agent-agy-enrollment@.service`，运行 `systemctl daemon-reload`，再启用并启动 socket。只给引擎用户连接权限，socket 模式为 `0600`。如果引擎在容器内，按[控制台指南](console.md#linux-docker)设置宿主的 socket 属主并挂载目录。实例进程最长十五分钟。首次上线需加载含本功能的引擎代码，之后每次加号由运行中的引擎回读名单。
5. 用一起发布的桥和引擎处理 `/model` 配置持久化。检查号池 roster 与引擎的配置路径指向同一份 `config.json`，并确保引擎账号可在它所在目录原子替换该文件。

首轮真实登录需确认当前 agy 版本会同时生成 OAuth 令牌和用户范围凭据。任一缺失会返回 `credentials-incomplete` 并保留登录目录。登录期间，现有换号服务的安全检查仍会等待隔离账号下的 agy 进程退出。
