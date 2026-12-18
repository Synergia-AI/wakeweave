# SPDX-License-Identifier: AGPL-3.0-only
# 供协调服务安装脚本读取的部署档案。
COORD_PROFILE_HOME='/srv/example/coord'
COORD_PROFILE_CONFIG_DIR='/srv/example/coord-config'
COORD_PROFILE_TOKEN_FILE='/srv/example/coord-config/coord.token'
COORD_PROFILE_UNIT_DEST='/srv/example/systemd/project-coord.service'
COORD_PROFILE_UNIT_SOURCE='/srv/example/project-coord.service'
COORD_PROFILE_HEALTH_URL='http://127.0.0.1:18030/v1/health'
COORD_PROFILE_UNIT_NAME='project-coord.service'
COORD_PROFILE_MEMBERS='agent peer-c peer-a peer-b'
COORD_PROFILE_USER_CONFIG_DIR='.companion-project'
