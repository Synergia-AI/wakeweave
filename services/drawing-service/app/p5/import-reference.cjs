// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// Operator-only explicit import. Resident/model tools never expose this action.
const deployment = require('./load-drawing-deployment.cjs');
const fs=require('node:fs'),net=require('node:net'),path=require('node:path');
const {client}=require('./rpc.cjs'),{inspect,MAX_BYTES}=require('./reference-check.cjs');
async function main(){
 const [file,title,description='']=process.argv.slice(2),root=deployment.root;
 if(!file||!path.isAbsolute(file)||!title)throw Error('usage: import-reference.cjs /absolute/image title [description]');
 if(fs.statSync(file).size>MAX_BYTES)throw Error('reference exceeds 10 MB');
 const bytes=fs.readFileSync(file);if(!inspect(bytes))throw Error('reference must be PNG, JPEG or still WebP');
 const token=JSON.parse(fs.readFileSync(root+'/private/bridge-auth.json','utf8'))[deployment.agentKey];
 const socket=net.connect(deployment.socket),rpc=client(socket,socket);
 try{await rpc.call('auth',[deployment.agentKey,token]);console.log(JSON.stringify(await rpc.call('importReference',[{title,description,data:bytes.toString('base64')}])));}finally{rpc.close();}
}
if(require.main===module)main().catch(()=>{console.error('Reference import failed; no drawing or publication was requested.');process.exitCode=1;});
