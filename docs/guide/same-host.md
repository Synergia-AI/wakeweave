<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# 同宿主部署

[English](same-host.en.md)

桥和内置[控制台](console.md)可独立运行，沿用已配置的访问地址。

如需[接入自己的记忆服务](connect-memory.md)，两个原生进程共享网络命名空间时可以使用回环地址。Docker 中 localhost 指向 app 容器自身，请把 app 加入服务网络，填写服务名和容器内端口，重启后在「状态」检查连通性。
