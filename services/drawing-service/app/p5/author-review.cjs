// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const fs=require('node:fs'),path=require('node:path'),{randomBytes}=require('node:crypto');
const {hash,checked}=require('../offline/ledger.cjs'),png=require('../offline/image-check.cjs');
const atomic=(file,bytes,mode=0o640)=>{
 const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp',fd=fs.openSync(temp,'wx',mode);
 try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.fchmodSync(fd,mode);}finally{fs.closeSync(fd);}
 fs.renameSync(temp,file);const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
};
class AuthorReview {
 constructor(ledger,gallery){
  this.ledger=ledger;this.gallery=gallery;
  ledger.db.exec(`CREATE TABLE IF NOT EXISTS drawing_review(work TEXT PRIMARY KEY REFERENCES art(id),author TEXT,sha TEXT,token TEXT);
   CREATE TABLE IF NOT EXISTS drawing_final(work TEXT PRIMARY KEY REFERENCES art(id),author TEXT,sha TEXT,title TEXT,caption TEXT,confirmed_at TEXT,state TEXT);
   CREATE TABLE IF NOT EXISTS drawing_wake(work TEXT PRIMARY KEY REFERENCES art(id),author TEXT,state TEXT NOT NULL);
   CREATE TRIGGER IF NOT EXISTS drawing_wake_new AFTER INSERT ON art WHEN NEW.phase='queued'
   BEGIN INSERT INTO drawing_wake VALUES(NEW.id,NEW.author,'pending'); END;`);
 }
 owned(author,work){const a=this.ledger.one('SELECT * FROM art WHERE id=? AND author=?',work,author);checked(a,'artwork unavailable');return a;}
 submit(author,source,args,origin,opts){return this.ledger.submit(author,source,args,origin,{...opts,deferPublish:true});}
 wakes(author){return this.ledger.db.prepare(`SELECT w.work,a.sha,p.caption,p.dest FROM drawing_wake w
  JOIN art a ON a.id=w.work JOIN pub p ON p.art=a.id AND p.version='first'
  WHERE w.author=? AND w.state='pending' AND a.phase='done' ORDER BY a.rowid`).all(author)
  .map(r=>({work:r.work,sha:r.sha,caption:r.caption,destination:JSON.parse(r.dest).ref}));}
 ackWake(author,work){this.owned(author,work);this.ledger.run("UPDATE drawing_wake SET state='accepted' WHERE work=? AND author=?",work,author);return true;}
 drafts(author){return this.ledger.db.prepare(`SELECT a.id AS work,a.phase AS status,a.sha,p.caption,p.dest,
  COALESCE(f.state,'draft') AS final_state FROM art a JOIN pub p ON p.art=a.id AND p.version='first'
  LEFT JOIN drawing_final f ON f.work=a.id WHERE a.author=? ORDER BY a.rowid DESC LIMIT 30`).all(author).map(r=>({...r,destination:JSON.parse(r.dest).ref,dest:undefined}));}
 inspect(author,work){
  const a=this.owned(author,work);if(a.phase!=='done')return {work,status:a.phase};
  const bytes=Buffer.from(a.bytes);checked(hash(bytes)===a.sha&&png(bytes),'invalid artwork');
  let review=this.ledger.one('SELECT * FROM drawing_review WHERE work=?',work);
  if(!review){this.ledger.run('INSERT INTO drawing_review VALUES(?,?,?,?)',work,author,a.sha,randomBytes(24).toString('hex'));review=this.ledger.one('SELECT * FROM drawing_review WHERE work=?',work);}
  checked(review.author===author&&review.sha===a.sha,'review changed');
  return {work,status:'ready_for_review',sha:a.sha,review_token:review.token,mimeType:'image/png',data:bytes.toString('base64')};
 }
 finalize(author,work,token,title){
  const a=this.owned(author,work),r=this.ledger.one('SELECT * FROM drawing_review WHERE work=?',work);
  checked(a.phase==='done'&&r?.author===author&&r.sha===a.sha&&typeof token==='string'&&token===r.token,'inspect image before finalizing');
  checked(typeof title==='string'&&title.trim()&&[...title].length<=120,'invalid artwork title');
  const bytes=Buffer.from(a.bytes),size=png.inspect(bytes);checked(size&&hash(bytes)===a.sha,'invalid artwork');
  const prior=this.ledger.one('SELECT * FROM drawing_final WHERE work=?',work);
  checked(!prior||prior.author===author&&prior.sha===a.sha&&prior.title===title,'conflicting final artwork');
  const draft=this.ledger.one("SELECT caption FROM pub WHERE art=? AND version='first'",work);
  checked(draft,'only new drawings can enter family gallery');
  const caption=draft.caption;
  if(!prior)this.ledger.run('INSERT INTO drawing_final VALUES(?,?,?,?,?,?,?)',work,author,a.sha,title,caption,new Date().toISOString(),'preparing');
  const final=this.ledger.one('SELECT * FROM drawing_final WHERE work=?',work);
  this.directory();
  const image=path.join(this.gallery,work+'.png');
  if(fs.existsSync(image))checked(hash(fs.readFileSync(image))===a.sha,'archived image changed');else atomic(image,bytes);
  const record={id:work,author,sha:a.sha,title,caption:final.caption,confirmed_at:final.confirmed_at,width:size.width,height:size.height,image:work+'.png'};
  const manifest=path.join(this.gallery,work+'.json'),body=JSON.stringify(record)+'\n';
  if(fs.existsSync(manifest))checked(fs.readFileSync(manifest,'utf8')===body,'archived metadata changed');else atomic(manifest,body);
  this.ledger.run("UPDATE drawing_final SET state='final' WHERE work=?",work);this.rebuild();
  return {work,status:'final',title,sha:a.sha,archived:true};
 }
 directory(){
  // Do not chmod an existing operator-provisioned setgid directory: on Linux,
  // a writer outside its group would clear setgid and break Hub read access.
  if(!fs.existsSync(this.gallery)){fs.mkdirSync(this.gallery,{recursive:true,mode:0o2750});fs.chmodSync(this.gallery,0o2750);}
 }
 rebuild(){
  const rows=this.ledger.db.prepare("SELECT * FROM drawing_final WHERE state='final' ORDER BY confirmed_at DESC,work").all();
  if(!rows.length&&!fs.existsSync(this.gallery))return;
  this.directory();
  const works=rows.map(r=>{
   const metadata=JSON.parse(fs.readFileSync(path.join(this.gallery,r.work+'.json'),'utf8'));
   checked(metadata.id===r.work&&metadata.sha===r.sha&&metadata.author===r.author,'archive mismatch');return metadata;
  });
  atomic(path.join(this.gallery,'catalog.json'),JSON.stringify({version:1,works})+'\n');
 }
 republish(author,work,...args){
  const a=this.owned(author,work),f=this.ledger.one("SELECT * FROM drawing_final WHERE work=? AND state='final'",work);
  checked(f?.author===author&&f.sha===a.sha,'confirm final artwork before publishing');
  return this.ledger.republish(author,work,...args);
 }
}
module.exports={AuthorReview,atomic};
