// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// 由服务所在机器直接调用，或经既有已认证的 SSH 连接调用。
const deployment = require('./load-drawing-deployment.cjs');
const fs=require('node:fs'),net=require('node:net');
const author=process.argv[2];if(!deployment.authors.includes(author))throw Error('invalid bridge author');
const token=fs.readFileSync(deployment.authPrefix+author,'utf8').trim();
const socket=net.connect(deployment.socket);
socket.once('connect',()=>{socket.write(JSON.stringify({id:0,op:'auth',args:[author,token]})+'\n');process.stdin.pipe(socket);socket.pipe(process.stdout);});
socket.on('error',()=>{process.stderr.write('drawing private connection failed\n');process.exitCode=1;});
socket.once('close',()=>{process.stdin.unpipe(socket);process.stdin.destroy();process.stdout.end();});
process.stdin.on('end',()=>socket.end());
