// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// Uses the existing engine's serial queue and recoverable ask receipts, never a second model session.
const fs=require('node:fs'),path=require('node:path'),{randomBytes}=require('node:crypto');
function save(file,value){
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 const temp=file+'.'+randomBytes(6).toString('hex')+'.tmp',fd=fs.openSync(temp,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(temp,file);const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
}
function dispatcher({port,engine,directory,paused=()=>false,log=()=>{}}){
 let busy=false;
 async function dispatch(event){
  if(!/^[0-9a-f]{28}$/.test(event.work))throw Error('invalid drawing wake');
  const file=path.join(directory,event.work+'.json');
  let record=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{work:event.work,sha:event.sha,state:'pending'};
  if(record.sha!==event.sha)throw Error('drawing wake changed');
  const acknowledgeDone = async () => {
   // done is durable: cleanup can be retried without redoing a review.
   if(record.requestId)engine.ackAsk(record.requestId,record.context);
   await port.ackWake(event.work);
  };
  if(record.state==='done'){await acknowledgeDone();return;}
  if(record.state==='unknown')return; // Query original receipts; never regenerate a possibly side-effectful turn.
  try{
   if(record.requestId){await engine.recoverAsk(record.requestId,record.context,{deferAck:true});}
   else{
    const image=await port.inspect(event.work);
    if(image.status!=='ready_for_review'||image.sha!==event.sha)throw Error('drawing image not ready');
    const {data,mimeType,...metadata}=image;
    const text=port.reviewNotice(event)+'\n本次所附真实PNG的审图资料：'+JSON.stringify(metadata);
    const context={source:'drawing-review',trustZone:'trusted_local',senderId:'drawing-service',senderIsBot:true,
     causalIds:['drawing:'+event.work],hubContext:'dm',recallQuery:null};
    if(engine.mode!=='daemon-client'){record={...record,state:'unknown'};save(file,record);}
    await engine.ask([{type:'text',text},{type:'image',data,mimeType}],10,undefined,context,undefined,(requestId,normalized)=>{
     record={...record,state:'started',requestId,context:normalized};save(file,record);
    });
   }
   record={...record,state:'done'};save(file,record);
   await acknowledgeDone();
  }catch(error){
   // A saved daemon request can be queried after reconnect/restart, but must not be asked anew.
   if(error?.manualRetryOnly||!record.requestId&&record.state==='unknown'){
    record={...record,state:'unknown'};save(file,record);
   }
   log('[drawing-review] '+event.work+' '+(record.requestId?'original receipt retained':'dispatch deferred')+' '+error.message);
  }
 }
 return {async pump(){
  if(busy||paused())return;
  busy=true;try{for(const event of await port.wakes()){if(paused())break;await dispatch(event);}}finally{busy=false;}
 }};
}
module.exports={dispatcher};
