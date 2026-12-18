// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// A private duplex channel. Effects always execute in the author's resident bridge.
const {EventEmitter}=require('node:events');
function channel(input,output){
 const bus=new EventEmitter();let buffer='',dead=false;
 const lost=()=>{if(!dead){dead=true;bus.emit('lost');}};
 input.setEncoding('utf8');input.on('data',s=>{buffer+=s;if(Buffer.byteLength(buffer)>16000000){bus.emit('lost');input.destroy();return;}
  let at;while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);try{bus.emit('message',JSON.parse(line));}catch{bus.emit('lost');input.destroy();return;}}});
 input.on('error',lost);input.on('end',lost);input.on('close',lost);output.on('error',lost);output.on('close',lost);
 return {bus,send:x=>output.write(JSON.stringify(x)+'\n')};
}
function client(input,output){
 const c=channel(input,output),pending=new Map();let next=0,closed=false;
 c.bus.on('lost',()=>{closed=true;for(const p of pending.values())p.reject(Error('drawing connection lost; outcome unknown'));pending.clear();});
 c.bus.on('message',async m=>{
  if(!m||typeof m!=='object'||Array.isArray(m)){input.destroy();return;}
  const p=pending.get(m.id);if(!p)return;
  if(m.effect){try{if(!p.tg)throw Error('unexpected effect');
   const e=m.effect,ack=await p.tg.send(e.method,e.payload,e.bytes?Buffer.from(e.bytes,'base64'):null,()=>call('guard',[m.effect_id]),e.key);
   c.send({effect_id:m.effect_id,ack});
  }catch(e){c.send({effect_id:m.effect_id,error:{notSent:e.notSent===true,needsPreview:e.needsPreview===true}});}return;}
  pending.delete(m.id);if(m.error)p.reject(Object.assign(Error(m.error),{notSent:m.notSent===true,needsPreview:m.needsPreview===true}));else p.resolve(m.value);
 });
 function call(op,args=[],tg){if(closed)return Promise.reject(Error('drawing disconnected'));const id=++next;
  return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject,tg});c.send({id,op,args});});}
 return {call,get closed(){return closed;},close(){input.destroy();output.end();}};
}
function serve(input,output,{ledger,author,budget,allowNew=false,authorize,allowedOps,authors}){
 const c=channel(input,output),effects=new Map(),pending=new Set();let next=0,dead=false,stopping=false;
 c.bus.on('lost',()=>{dead=true;for(const p of effects.values())p.reject(Error('drawing effect outcome unknown'));effects.clear();});
 async function dispatch(m){
  if(!m||typeof m!=='object'||Array.isArray(m)){input.destroy();output.end();return;}
  if(m.effect_id){const p=effects.get(m.effect_id);if(!p)return;effects.delete(m.effect_id);
   if(m.error)p.reject(Object.assign(Error('bridge effect failed'),{notSent:m.error.notSent===true,needsPreview:m.error.needsPreview===true}));else p.resolve(m.ack);return;}
  try{
   // A guard belongs to an already dispatched Telegram effect. Its confirmation and
   // the effect ACK above must stay usable while draining the original operation.
   if(stopping && m.op!=='guard')throw Object.assign(Error('drawing service draining'),{notSent:true});
   if(allowedOps&&!allowedOps.includes(m.op))throw Error('operation not available on this channel');
   if(!author){if(m.op!=='auth'||!authorize)throw Error('drawing authentication required');author=authorize(m.args);if(!authors.includes(author))throw Error('drawing authentication failed');c.send({id:m.id,value:true});return;}
   if(m.op==='guard'){const e=effects.get(m.args?.[0]);if(!e)throw Object.assign(Error('effect no longer pending'),{notSent:true});e.guard();c.send({id:m.id,value:true});return;}
   let value;const a=m.args??[],arity={references:2,inspectReference:1,importReference:1,submit:3,republish:5,inspect:1,drafts:0,finalize:3,wakes:0,ackWake:1,callback:1,pump:0,render:0,knownDownload:2,trackDownload:3,denyLegacy:1};
   if(!Array.isArray(a)||!(m.op in arity)||a.length>arity[m.op])throw Error('invalid drawing arguments');
   const tg={send:async(method,payload,bytes,guard,key)=>{
    guard();if(dead)throw Error('bridge disconnected');const effect_id=++next;
    return new Promise((resolve,reject)=>{effects.set(effect_id,{resolve,reject,guard});c.send({id:m.id,effect_id,effect:{method,payload,bytes:bytes?.toString('base64'),key}});});
   }};
   switch(m.op){
    case 'references':value=ledger.references(author,...a);break;
    case 'inspectReference':value=ledger.inspectReference(author,...a);break;
    case 'importReference':value=ledger.importReference(author,...a);break;
    case 'submit':if(!allowNew)throw Error('acceptance uses existing image only');value=ledger.submit(author,...a,budget());break;
    case 'republish':value=ledger.republish(author,...a);break;
    case 'inspect':value=ledger.inspect(author,...a);break;
    case 'drafts':value=ledger.drafts(author);break;
    case 'finalize':value=ledger.finalize(author,...a);break;
    case 'wakes':value=ledger.wakes(author);break;
    case 'ackWake':value=ledger.ackWake(author,...a);break;
    case 'callback':value=ledger.callback(author,...a);break;
    case 'pump':value=await ledger.pump(author,tg);break;
    case 'render':await ledger.render(author,tg);value=true;break;
    case 'knownDownload':value=ledger.knownDownload(author,...a);break;
    case 'trackDownload':ledger.trackDownload(author,a[0],a[1],Buffer.from(a[2],'base64'));value=true;break;
    case 'denyLegacy':ledger.denyLegacy(author,Buffer.from(a[0],'base64'));value=true;break;
    default:throw Error('unknown drawing operation');
   }
   c.send({id:m.id,value:value??null});
  }catch(e){const safe=/^[\w :;,.'\-\u4e00-\u9fff]{1,160}$/.test(e.message)?e.message:'drawing operation failed';c.send({id:m.id,error:safe,notSent:e.notSent===true,needsPreview:e.needsPreview===true});}
 }
 c.bus.on('message',m=>{const work=dispatch(m);pending.add(work);work.then(()=>pending.delete(work),()=>{pending.delete(work);input.destroy();});});
 c.drain=async()=>{stopping=true;while(pending.size)await Promise.allSettled([...pending]);};
 return c;
}
module.exports={channel,client,serve};
