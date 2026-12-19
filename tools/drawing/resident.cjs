// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const { requireDeploySection } = require('../../core/contracts/deploy-profile.js');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawn}=require('node:child_process');
const {client}=require('./rpc.cjs');
const SAFE_ENV_KEYS = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TZ', 'TMPDIR', 'TERM', 'SSH_AUTH_SOCK', 'NODE_ENV']);
function childEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (SAFE_ENV_KEYS.has(k) || k.startsWith('LC_') || k.startsWith('XDG_'))) out[k] = v;
  }
  return out;
}
function open(author,portModule){
 const configFile=author===runtimeName('peerBKey')?path.join(os.homedir(),requireDeploySection('paths').drawingHomeRelative):requireDeploySection('paths').drawingBridgeConfig;
 if(!fs.existsSync(configFile))return null;
 const cfg=JSON.parse(fs.readFileSync(configFile,'utf8'));
 let rpc,child;
 function connection(){
 if(rpc&&!rpc.closed)return rpc;
 const env=childEnv();
 child=cfg.ssh?spawn('/usr/bin/ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',cfg.ssh,'/usr/bin/node',requireDeploySection('paths').drawingConnectScript,author],{stdio:['pipe','pipe','pipe'],env}):
  spawn('/usr/bin/node',[requireDeploySection('paths').drawingConnectScript,author],{stdio:['pipe','pipe','pipe'],env});
 // Child stderr is intentionally not replayed into the persona or ordinary bridge logs.
 child.stderr.resume();child.on('error',()=>child.stdout.destroy());
 rpc=client(child.stdout,child.stdin);return rpc;
 }
 // A lost call is never retried. Only a later, independent call may reconnect.
 const call=(op,args,tg)=>connection().call(op,args,tg);
 const ledger={owner:String(cfg.owner),submit:(_a,key,args,origin)=>call('submit',[key,args,origin]),republish:(_a,...args)=>call('republish',args),inspect:(_a,work)=>call('inspect',[work]),drafts:()=>call('drafts',[]),finalize:(_a,...args)=>call('finalize',args),callback:(_a,q)=>call('callback',[q]),
  pump:(_a,tg)=>call('pump',[],tg),render:(_a,tg)=>call('render',[],tg),knownDownload:(_a,...a)=>call('knownDownload',a),
  trackDownload:(_a,file,uid,bytes)=>call('trackDownload',[file,uid,bytes.toString('base64')]),denyLegacy:(_a,bytes)=>call('denyLegacy',[bytes.toString('base64')])};
 ledger.references=(_a,...args)=>call('references',args);ledger.inspectReference=(_a,id)=>call('inspectReference',[id]);
 ledger.wakes=()=>call('wakes',[]);ledger.ackWake=(_a,work)=>call('ackWake',[work]);
 const port=portModule.install(author,{ledger,budget:()=>null,currentRef:(chat,context)=>'chat:'+chat+':'+(context?.messageThreadId??context?.threadId??''),onResults(fn){
  let busy=false;const timer=setInterval(async()=>{if(busy)return;busy=true;try{await fn();}catch{/* Durable state retains unknown; never replay an effect here. */}finally{busy=false;}},1000);timer.unref();
 }});
 return port;
}
module.exports={open};
