// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
/*
 * 给长驻进程的 stdout/stderr 加时间戳。
 *
 * 原来的日志没有时间戳，诊断上游内容过滤等问题只能通过文件修改时间和用量日志间接还原。
 * 面向维护者的时间戳使用固定 UTC+08 偏移，部署主机改时区也能对齐。
 * journal 和 transcript 的机器字段仍采用 ISO UTC，核对日志时按偏移换算。
 *
 * 只在真正作为主程序跑的进程里安装，被 require 的测试不受影响；交互式的
 * 交互式终端也不安装，避免给每一行对话加时间戳。
 */
function installLogTimestamps(target = console) {
  for (const level of ['log', 'error', 'warn']) {
    if (typeof target[level] !== 'function') continue;
    if (target[level].__timestamped) continue;
    const original = target[level].bind(target);
    const wrapped = (...args) => original(`[${new Date(Date.now() + 288e5).toISOString().slice(0, 19).replace('T', ' ')}+08]`, ...args);
    wrapped.__timestamped = true;
    target[level] = wrapped;
  }
}

module.exports = { installLogTimestamps };
