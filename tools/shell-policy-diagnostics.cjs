// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../core/contracts/runtime-identity.cjs');

class Rejection extends Error {
  constructor(rule, reason, hint = '') {
    super(reason);
    this.rule = rule;
    this.reason = reason;
    this.hint = hint;
  }
}
const reject = (rule, reason, hint) => { throw new Rejection(rule, reason, hint); };

const HINT_TRASH = '要清理就用 move_to_trash 把它挪进回收目录（不会真删，回收目录不自动清）。';
const HINT_ASK_HUMAN = `停/起服务、杀进程、改定时任务、装软件请找 ${runtimeName('ownerDisplay')}、${runtimeName('peerBDisplay')} 或 ${runtimeName('peerADisplay')}；你可以先用 systemctl status、journalctl 查清楚再告诉他们。`;
const HINT_NO_WRAP = '直接写要跑的那条命令本身，不要再包一层；要超时就用 timeoutMs 参数。';
const HINT_QUOTE = '这类符号要原样当文字用的话，用单引号括起来。';
const HINT_WRITE_FILE = '写文件、改文件请用 write_file（改已有文件会自动先备份）。';

module.exports = { Rejection, reject, HINT_TRASH, HINT_ASK_HUMAN, HINT_NO_WRAP, HINT_QUOTE, HINT_WRITE_FILE };
