// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
const fs=require('node:fs'),crypto=require('node:crypto');
const isDraw=s=>s==='draw_image'||typeof s==='string'&&s.endsWith('__draw_image');
// An append-only, payload-free projection of the same source transcript, not a
// second persona context. First scan streams; subsequent calls read appended bytes.
class OriginIndex {
 constructor(){this.rows=new Map();this.tools=new Map();this.offset=0;this.file=null;this.chain=Promise.resolve();}
 refresh(file){const next=this.chain.then(()=>this.scan(file));this.chain=next.catch(()=>{});return next;}
 async scan(file){
  const st=await fs.promises.stat(file),identity=[file,st.dev,st.ino].join(':');
  if(this.file!==identity||st.size<this.offset){this.rows.clear();this.tools.clear();this.offset=0;this.file=identity;}
  if(this.offset>=st.size)return;
  let carry=Buffer.alloc(0);
  for await(const chunk of fs.createReadStream(file,{start:this.offset,end:st.size-1})){
   const b=carry.length?Buffer.concat([carry,chunk]):chunk;let start=0,at;
   while((at=b.indexOf(10,start))>=0){const line=b.subarray(start,at).toString('utf8');if(line.trim())this.insert(JSON.parse(line));this.offset+=at-start+1;start=at+1;}
   carry=b.subarray(start);
  } // partial final row is reread when complete
 }
 insert(r){
  if(!r.uuid)return;const c=r.message?.content;
  const text=typeof c==='string'?c:Array.isArray(c)?c.filter(b=>b.type==='text').map(b=>b.text).join('\n'):'';
  const draw=Array.isArray(c)?c.filter(b=>b.type==='tool_use'&&isDraw(b.name)).map(b=>b.id):[];
  if(this.rows.has(r.uuid))return;
  const v={id:r.uuid,parent:r.parentUuid,type:r.type,origin:r.origin,merged:r.attachment?.type==='queued_command',session:r.sessionId,side:r.isSidechain,meta:r.isMeta,
   tag:/^\s*<channel\s+([^>]+)>/.exec(text)?.[1],digest:r.type==='user'?crypto.createHash('sha256').update(text).digest('hex'):null,
   result:Array.isArray(c)&&c.some(b=>b.type==='tool_result'),draw};
  this.rows.set(v.id,v);for(const t of draw)this.tools.set(t,this.tools.has(t)?null:v.id);
 }
 resolve(tool,currentRef,owner,verifyDm){
  let r=this.rows.get(this.tools.get(tool)),slot=r?.draw.indexOf(tool);const seen=new Set();
  while(r&&!seen.has(r.id)){seen.add(r.id);r=this.rows.get(r.parent);if(!r||r.side||r.merged)return null;
   if(r.type==='assistant'){slot+=r.draw.length;continue;}if(r.type!=='user'||r.result)continue;
   const attr=n=>new RegExp('(?:^|\\s)'+n+'="([^"]+)"').exec(r.tag??'')?.[1];
   const chat=attr('chat_id'),msg=attr('message_id'),delivery=attr('delivery_id'),wake=attr('wake_id');
   if(r.origin?.kind==='channel'&&r.origin.server==='plugin:telegram:telegram'){
    if(wake&&attr('initiator')===runtimeName('drawingPeerBHeartbeat'))return {key:JSON.stringify(['wake',wake,slot]),origin:'owner'};
    if(!chat||!(msg||delivery))return null;
    return {key:JSON.stringify(['tg',chat,delivery??msg,slot]),origin:currentRef(chat,{sourceMessageId:msg,deliveryId:delivery})};
   }
   // Private tmux turns do not carry channel origin. Only the bridge's exact,
   // same-session DM receipt (not a tag pasted into a terminal) proves them.
   if(chat===owner&&msg&&delivery&&!r.meta&&verifyDm?.(r,delivery))return {key:JSON.stringify(['tg',chat,delivery,slot]),origin:'owner'};
   return null;
  }return null;
 }
}
module.exports={OriginIndex};
