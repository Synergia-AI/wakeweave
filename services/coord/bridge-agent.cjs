// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 给「还没把 coord 接进桥进程」的桥用的独立小代理：
//   · 停机控制：长轮询 coord 里发给 --target 的命令，落成 --control-dir 里的 PAUSED/RESUME 文件并回执（桥自己的闸门代码不改）
// 可用 --flow-file 将服务端的群配置镜像为代理本机能读的同格式文件。目标桥可直接读取镜像，即使未接协调服务也能使用。
// 以 --target 和 --control-dir 选择本地目标与控制目录，--principal 和 --host 为审计标签。
const os = require('node:os');
const path = require('node:path');
const { createCoordClient } = require('./client.cjs');
const { createControlAgent } = require('./control.cjs');
const { createCoordFlow } = require('./flow.cjs');

function arg(name, dflt = null) { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; }
const expand = (p) => (p && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

const target = arg('target'); const controlDir = expand(arg('control-dir')); const flowFile = expand(arg('flow-file'));
if (!target || !controlDir) { console.error('usage: bridge-agent --target <name> --control-dir <dir> [--flow-file <path>] [--principal <p>] [--host <h>]'); process.exit(2); }
const log = (line) => console.log(`[${new Date().toISOString()}] ${line}`);
const client = createCoordClient({ principal: arg('principal', target), host: arg('host', process.platform === 'darwin' ? 'mac' : 'server') });
const agent = createControlAgent({ client, target, controlDir, log });
let flow = null;
if (flowFile) { flow = createCoordFlow({ client, cacheFile: flowFile, log }); flow.start(); log(`flow mirror -> ${flowFile}`); }
agent.start();
log(`control agent for ${target} watching coord, controlDir=${controlDir}`);
const stop = () => { agent.stop(); flow?.stop(); setTimeout(() => process.exit(0), 200).unref(); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
