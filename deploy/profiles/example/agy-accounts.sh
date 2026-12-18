# SPDX-License-Identifier: AGPL-3.0-only
# 随独立 AGY 服务安装的部署档案。
AGY_PROFILE_BIN='/srv/example/bin/agy'
AGY_PROFILE_HOME='/srv/example/agy-home'
AGY_PROFILE_PROCESS_PREFIX='/srv/example/bin/'
AGY_PROFILE_LOGIN_ROOT='/srv/example/agy-login'
AGY_PROFILE_ACCOUNTS_ROOT='/srv/example/agy-home/accounts'
# 全新独立号仓可以直接登记首号。已有 _main 时始终核对它的身份。
AGY_PROFILE_REQUIRE_MAIN='0'
AGY_PROFILE_OWNER='example'
AGY_PROFILE_CONFIG='/srv/example/config.json'
AGY_PROFILE_LOCK='/srv/example/agy-add.lock'
