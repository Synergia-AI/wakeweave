// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),{timingSafeEqual}=require('node:crypto');
const {authors}=require('./load-drawing-deployment.cjs');
const {Ledger}=require('../offline/ledger.cjs'),{serve}=require('./rpc.cjs');
const {provider}=require('../p4/openai-images.cjs');
const {AuthorReview}=require('./author-review.cjs');
const {ReferenceImages}=require('./reference-images.cjs');
// The sole ledger owner. It never receives Telegram bot credentials.
function service(root){
 const privateDir=path.join(root,'private'),cfg=()=>JSON.parse(fs.readFileSync(path.join(privateDir,'config.json'),'utf8'));
 const config=cfg();
 const rows=()=>JSON.parse(fs.readFileSync(path.join(privateDir,'rooms.json'),'utf8'));
 const directory={resolve(author,ref){return rows()[author]?.find(x=>x.ref===ref);},lookup(author,chat,topic){return rows()[author]?.find(x=>x.chat===String(chat)&&(x.topic??null)===(topic??null));}};
 const ledger=new Ledger(path.join(privateDir,'ledger.sqlite'),{directory,owner:config.owner,authors});
 const review=new AuthorReview(ledger,path.join(root,'gallery'));review.rebuild();
 const references=new ReferenceImages(ledger,path.join(root,'references'));references.rebuild();ledger.referenceStore=references;
 const reviewedLedger=new Proxy(ledger,{get(target,key){const owner=typeof references[key]==='function'?references:typeof review[key]==='function'?review:target;const value=owner[key];return typeof value==='function'?value.bind(owner):value;}});
 const tokens=JSON.parse(fs.readFileSync(path.join(privateDir,'bridge-auth.json'),'utf8'));
 let painting=null,closing=null,stopping=false;let worker;const peers=new Map();
 if(config.allowNew===true){
  const key=fs.readFileSync(path.join(privateDir,'openai.env'),'utf8').trim().replace(/^OPENAI_API_KEY=/,'');
  const generate=provider({apiKey:key,organization:config.organization,project:config.project,receipt:async r=>{
   const fd=fs.openSync(path.join(privateDir,'provider-receipts.jsonl'),'a',0o600);
   try{fs.writeSync(fd,JSON.stringify(r)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  }});
  worker=setInterval(()=>{if(painting||stopping)return;
   painting=Promise.resolve().then(()=>ledger.generate(generate)).catch(()=>console.error('drawing worker tick failed; existing ledger state retained')).finally(()=>{painting=null;});
  },1000);
 }
 function peer(socket,options){
  if(stopping){socket.end();return;}
  const session=serve(socket,socket,options);peers.set(socket,session);
  socket.once('close',()=>{void session.drain().then(()=>peers.delete(socket),()=>peers.delete(socket));});
 }
 const server=net.createServer(socket=>{
  peer(socket,{ledger:reviewedLedger,budget:()=>({...cfg().budget,now:Date.now()}),allowNew:config.allowNew===true,authors,authorize:args=>{
   const [author,token]=args??[],expected=tokens[author];
   if(typeof token!=='string'||typeof expected!=='string'||Buffer.byteLength(token)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(token),Buffer.from(expected)))throw Error('drawing authentication failed');
   return author;
  }});
 });
 const ingress=net.createServer(socket=>peer(socket,{ledger:reviewedLedger,author:'reference-uploader',allowedOps:['importReference']}));
 function listen(server,socket){return new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,()=>{fs.chmodSync(socket,0o660);resolve();});});}
 return {ledger,server,ingress,async listen(socket,uploadSocket){
  await listen(server,socket);
  if(uploadSocket){
   if(fs.existsSync(uploadSocket)){if(!fs.lstatSync(uploadSocket).isSocket())throw Error('not a reference upload socket');fs.unlinkSync(uploadSocket);}
   await listen(ingress,uploadSocket);
  }
 },close(){
  if(closing)return closing;
  stopping=true;if(worker)clearInterval(worker);
  const listeners=[server,ingress].filter(s=>s.listening).map(s=>new Promise(ok=>s.close(ok)));
  closing=(async()=>{await Promise.all([...peers].map(async ([socket,session])=>{await session.drain();socket.end();}));
   await Promise.all([painting,...listeners]);ledger.db.close();})();
  return closing;
 }};
}
module.exports={service};
