// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs=require('node:fs'),path=require('node:path');
const {hash,checked}=require('../offline/ledger.cjs'),{inspect,MAX_BYTES}=require('./reference-check.cjs');
const {atomic}=require('./author-review.cjs');
const ID=/^[0-9a-f]{28}$/;
class ReferenceImages{
 constructor(ledger,root){this.ledger=ledger;this.root=root;
  ledger.db.exec(`CREATE TABLE IF NOT EXISTS drawing_reference(id TEXT PRIMARY KEY,sha TEXT UNIQUE,title TEXT,description TEXT,mime TEXT,width INTEGER,height INTEGER,created_at TEXT,bytes BLOB);`);
 }
 metadata(r){return {id:r.id,sha:r.sha,title:r.title,description:r.description,mimeType:r.mime,width:r.width,height:r.height,created_at:r.created_at};}
 importReference(_author,input){
  checked(input&&Object.keys(input).every(k=>['data','title','description'].includes(k)),'invalid reference import');
  const {data,title,description=''}=input;
  checked(typeof title==='string'&&title.trim()&&[...title].length<=120&&typeof description==='string'&&[...description].length<=2000,'invalid reference metadata');
  checked(typeof data==='string'&&data.length<=13_333_336&&data.length%4===0&&/^[A-Za-z0-9+/]+={0,2}$/.test(data),'invalid reference bytes');
  const bytes=Buffer.from(data,'base64'),size=inspect(bytes);checked(size&&bytes.toString('base64')===data,'unsupported reference image');
  const sha=hash(bytes),id=sha.slice(0,28),old=this.ledger.one('SELECT * FROM drawing_reference WHERE id=?',id);
  checked(!old||old.sha===sha&&old.title===title&&old.description===description,'conflicting reference import');
  if(!old)this.ledger.tx(()=>this.ledger.run('INSERT INTO drawing_reference VALUES(?,?,?,?,?,?,?,?,?)',id,sha,title,description,size.mimeType,size.width,size.height,new Date().toISOString(),bytes));
  this.rebuild();return {status:'reference_saved',...this.metadata(this.row(id))};
 }
 row(id){checked(typeof id==='string'&&ID.test(id),'invalid reference id');const r=this.ledger.one('SELECT * FROM drawing_reference WHERE id=?',id);checked(r,'reference unavailable');return r;}
 references(_author,query='',offset=0){
  checked(typeof query==='string'&&[...query].length<=120&&Number.isSafeInteger(offset)&&offset>=0,'invalid reference query');
  const rows=this.ledger.db.prepare('SELECT id,sha,title,description,mime,width,height,created_at FROM drawing_reference ORDER BY created_at DESC,id').all().filter(r=>[r.title,r.description,r.id].some(s=>s.toLowerCase().includes(query.toLowerCase())));
  return {references:rows.slice(offset,offset+30).map(r=>this.metadata(r)),total:rows.length,offset,limit:30};
 }
 inspectReference(_author,id){const r=this.row(id),bytes=Buffer.from(r.bytes);checked(hash(bytes)===r.sha&&inspect(bytes)?.mimeType===r.mime,'reference digest mismatch');
  return {status:'reference_image',...this.metadata(r),data:bytes.toString('base64')};}
 bind(ids){checked(Array.isArray(ids)&&ids.length<=16,'invalid reference list');
  let total=0;return ids.map(id=>{const r=this.row(id);total+=r.bytes.length;checked(total<=MAX_BYTES,'reference images exceed 10 MB total');return {id:r.id,sha:r.sha};});}
 resolve(bindings){checked(Array.isArray(bindings)&&bindings.length>0&&bindings.length<=16,'invalid reference bindings');let total=0;
  return bindings.map(b=>{const r=this.row(b.id),bytes=Buffer.from(r.bytes);total+=bytes.length;checked(r.sha===b.sha&&hash(bytes)===b.sha&&inspect(bytes)?.mimeType===r.mime&&total<=MAX_BYTES,'reference digest mismatch');return {id:r.id,sha:r.sha,mimeType:r.mime,bytes};});}
 rebuild(){
  if(!fs.existsSync(this.root)){fs.mkdirSync(this.root,{recursive:true,mode:0o2750});fs.chmodSync(this.root,0o2750);}
  const refs=this.ledger.db.prepare('SELECT id FROM drawing_reference ORDER BY created_at DESC,id').all().map(({id})=>{const r=this.row(id);
   const bytes=Buffer.from(r.bytes);checked(hash(bytes)===r.sha,'reference digest mismatch');
   const image=r.id+({ 'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp'}[r.mime]);checked(image,'unsupported reference image');
   const p=path.join(this.root,image);if(fs.existsSync(p))checked(!fs.lstatSync(p).isSymbolicLink()&&hash(fs.readFileSync(p))===r.sha,'reference projection changed');else atomic(p,bytes);
   const meta={...this.metadata(r),image};atomic(path.join(this.root,r.id+'.json'),JSON.stringify(meta)+'\n');return meta;
  });atomic(path.join(this.root,'catalog.json'),JSON.stringify({version:1,references:refs})+'\n');
 }
}
module.exports={ReferenceImages};
