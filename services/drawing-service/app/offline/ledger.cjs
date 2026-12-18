// SPDX-License-Identifier: AGPL-3.0-only
// One writer transaction per transition; never hold a database lock across an effect.
'use strict';
const DatabaseSync = process.versions.bun ? require('bun:sqlite').Database : require('node:sqlite').DatabaseSync;
const { randomBytes, createHash } = require('node:crypto');
const hash = b => createHash('sha256').update(b).digest('hex');
const id = () => randomBytes(14).toString('hex');
function checked(ok, reason) { if (!ok) throw Error(reason); }
const destKey = d => JSON.stringify([d.chat,d.topic??null,d.reply??null]);
const cp = s => [...s].length;
class Ledger {
  constructor(file,{directory,owner,authors}) {
    this.db=new DatabaseSync(file); this.directory=directory; this.owner=String(owner); this.authors=new Set(authors);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS grantbook(period TEXT PRIMARY KEY, cap INTEGER, used INTEGER DEFAULT 0, held INTEGER DEFAULT 0, expires INTEGER, pure INTEGER);
      CREATE TABLE IF NOT EXISTS art(id TEXT PRIMARY KEY, author TEXT, source TEXT, args TEXT, prompt TEXT, phase TEXT, period TEXT, reserve INTEGER, bytes BLOB, sha TEXT, UNIQUE(author,source));
      CREATE TABLE IF NOT EXISTS pub(id TEXT PRIMARY KEY, art TEXT REFERENCES art(id), version TEXT, intent TEXT, dest TEXT, caption TEXT, phase TEXT,
        preview INTEGER, card INTEGER, sent INTEGER, outcome TEXT, ui INTEGER DEFAULT 0, approved INTEGER DEFAULT 0, UNIQUE(art,version));
      CREATE TABLE IF NOT EXISTS rendition(author TEXT, file_id TEXT, unique_id TEXT, work TEXT REFERENCES art(id), PRIMARY KEY(author,file_id));
      CREATE INDEX IF NOT EXISTS rendition_uid ON rendition(unique_id);
      CREATE TABLE IF NOT EXISTS derived(digest TEXT PRIMARY KEY,work TEXT REFERENCES art(id));
      CREATE INDEX IF NOT EXISTS art_digest ON art(sha);`);
  }
  one(q,...a){return this.db.prepare(q).get(...a);}
  run(q,...a){return this.db.prepare(q).run(...a);}
  tx(fn){this.db.exec('BEGIN IMMEDIATE');try{const v=fn();this.db.exec('COMMIT');return v;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  grant(period,cap,expires,pure=true){checked(Number.isSafeInteger(cap)&&cap>=0,'invalid grant');this.run('INSERT INTO grantbook(period,cap,expires,pure) VALUES(?,?,?,?)',period,cap,expires,+pure);}
  submit(author,source,args,origin,opts){
    checked(this.authors.has(author)&&typeof source==='string'&&source.length>0,'no trusted turn');
    checked(args && Object.keys(args).every(k=>['prompt','destination','caption','aspect','reference_images'].includes(k)),'unsupported argument');
    checked(typeof args.prompt==='string' && args.prompt.trim() && cp(args.prompt)<=32000,'invalid prompt');
    const caption=args.caption??'', aspect=args.aspect??'square';
    checked(typeof caption==='string'&&cp(caption)<=1024,'invalid caption');
    checked(['square','portrait','landscape'].includes(aspect),'invalid aspect');
    const ref=args.destination??origin; checked(typeof ref==='string'&&!/^-?\d+$/.test(ref),'invalid destination');
    const bindings=args.reference_images===undefined?[]:this.referenceStore?.bind(args.reference_images);
    checked(bindings,'reference images unavailable');
    const spec=JSON.stringify([args.prompt,ref,caption,aspect,...(bindings.length?[bindings]:[])]);
    return this.tx(()=>{
      checked(!this.one("SELECT p.id FROM pub p JOIN art a ON a.id=p.art WHERE a.author=? AND p.version=?",author,'reuse:'+hash(source)),'conflicting replay');
      const old=this.one('SELECT * FROM art WHERE author=? AND source=?',author,source);
      if(old){checked(old.args===spec,'conflicting replay');return {work:old.id,publication:this.one("SELECT id FROM pub WHERE art=? AND version='first'",old.id).id,status:old.phase};}
      const d=this.directory.resolve(author,ref);
      checked(d&&d.open&&d.chat&&(d.kind!=='dm'||d.chat===this.owner),'destination unavailable');
      const {period,reserve,now}=opts; checked(Number.isSafeInteger(reserve)&&reserve>0,'invalid reservation');
      checked(this.run('UPDATE grantbook SET held=held+? WHERE period=? AND pure=1 AND expires>? AND cap-used-held>=?',reserve,period,now,reserve).changes===1,'gift not available');
      const work=id(); this.run('INSERT INTO art(id,author,source,args,prompt,phase,period,reserve) VALUES(?,?,?,?,?,?,?,?)',work,author,source,spec,args.prompt,'queued',period,reserve);
      const publication=this.publish(work,'first',d,caption,null,opts.deferPublish?'draft':'ready'); return {work,publication,status:'queued'};
    });
  }
  publish(work,version,d,caption,intent=null,phase='ready'){const p=id();this.run('INSERT INTO pub(id,art,version,intent,dest,caption,phase) VALUES(?,?,?,?,?,?,?)',p,work,version,intent,JSON.stringify(d),caption,phase);return p;}
  // A new publication/revision can use an existing artwork without another generation.
  republish(author,work,ref,caption,version,replaceId=null){return this.tx(()=>{
    const intent=JSON.stringify([work,ref,caption,replaceId]);
    const name='reuse:'+hash(version);
    checked(!this.one('SELECT id FROM art WHERE author=? AND source=?',author,version),'conflicting replay');
    const prior=this.one('SELECT p.* FROM pub p JOIN art a ON a.id=p.art WHERE a.author=? AND p.version=?',author,name);
    if(prior){checked(prior.intent===intent,'conflicting replay');return {work,publication:prior.id,status:prior.phase};}
    const art=this.one('SELECT * FROM art WHERE id=? AND author=? AND phase=?',work,author,'done');
    checked(art&&typeof caption==='string'&&cp(caption)<=1024,'invalid republish');
    const d=this.directory.resolve(author,ref);checked(d?.open&&(d.kind!=='dm'||d.chat===this.owner),'destination unavailable');
    if(replaceId) checked(this.run("UPDATE pub SET phase='superseded',ui=0 WHERE id=? AND art=? AND phase IN ('ready','pending','card_due','approved')",replaceId,work).changes===1,'already in flight or closed');
    return {work,publication:this.publish(work,name,d,caption,intent),status:'ready'};
  });}
  async generate(provider,now=Date.now()){
    const a=this.tx(()=>{const a=this.one("SELECT * FROM art WHERE phase='queued' ORDER BY rowid LIMIT 1");if(!a)return;
      const grant=this.one('SELECT * FROM grantbook WHERE period=?',a.period);
      if(!grant?.pure||grant.expires<=now){this.run("UPDATE art SET phase='expired' WHERE id=?",a.id);this.run('UPDATE grantbook SET held=held-? WHERE period=?',a.reserve,a.period);return;}
      this.run("UPDATE art SET phase='generating' WHERE id=?",a.id);return a;}); if(!a)return;
    try{
      const spec=JSON.parse(a.args);
      let references;try{references=spec[4]?this.referenceStore.resolve(spec[4]):undefined;}catch(e){e.definitelyUnbilled=true;throw e;}
      const v=await provider({prompt:a.prompt,aspect:spec[3],...(references?{references}:{})});
      const b=Buffer.from(v.bytes);checked(validPng(b),'invalid image');
      checked(Number.isSafeInteger(v.units)&&v.units>=0&&v.units<=a.reserve,'unreconciled cost');
      this.tx(()=>{this.run("UPDATE art SET phase='done',prompt='',bytes=?,sha=? WHERE id=? AND phase='generating'",b,hash(b),a.id);
        this.run('UPDATE grantbook SET held=held-?,used=used+? WHERE period=?',a.reserve,v.units,a.period);});
    }catch(e){this.tx(()=>{this.run('UPDATE art SET phase=? WHERE id=?',e.definitelyUnbilled?'failed':'generation_unknown',a.id);
      if(e.definitelyUnbilled)this.run('UPDATE grantbook SET held=held-? WHERE period=?',a.reserve,a.period);});}
    return a.id;
  }
  // A supervisor may call this only after exclusive takeover of a stopped worker.
  recoverStoppedWorker(){this.tx(()=>{this.run("UPDATE art SET phase='generation_unknown' WHERE phase='generating'");
    this.run("UPDATE pub SET phase='unknown',outcome=phase WHERE phase IN ('preview_sending','card_sending','publishing')");});}
  knownDownload(author,file,uid){return this.one("SELECT work FROM rendition WHERE (author=? AND file_id=?) OR (unique_id<>'' AND unique_id=?) LIMIT 1",author,file??'',uid??'')?.work;}
  trackDownload(author,file,uid,bytes){const w=this.knownDownload(author,file,uid);if(w)this.run('INSERT OR IGNORE INTO derived VALUES(?,?)',hash(bytes),w);}
  denyLegacy(author,bytes){const digest=hash(bytes);checked(!this.one("SELECT 1 FROM art WHERE sha=? AND phase='done' UNION ALL SELECT 1 FROM derived WHERE digest=? LIMIT 1",digest,digest),'managed drawing: publish by work reference');}
  classify(author,d){const c=this.directory.lookup(author,d.chat,d.topic??null);
    if(!c?.open||String(c.chat)!==String(d.chat)||(c.topic??null)!==(d.topic??null)) return 'closed';
    return c.chat===this.owner&&c.kind==='dm'?'dm':c.kind==='family'&&d.kind==='family'?'family':c.kind==='dm'?'closed':'external';}
  async pump(author,tg){
    const row=this.tx(()=>{const r=this.one(`SELECT p.*,a.author,a.sha,a.bytes FROM pub p JOIN art a ON a.id=p.art WHERE a.author=? AND a.phase='done'
      AND p.phase IN ('ready','card_due','approved') ORDER BY p.rowid LIMIT 1`,author);if(!r)return;
      const d=JSON.parse(r.dest), kind=this.classify(author,d);
      const phase=kind==='closed'?'blocked':r.phase==='card_due'?'card_sending':r.phase==='approved'?'publishing':kind==='external'?'preview_sending':'publishing';
      this.run('UPDATE pub SET phase=? WHERE id=?',phase,r.id);return {...r,d,phase};});if(!row)return false;
    const r=row,d=r.d, localFailure=()=>Object.assign(Error('routing changed'),{notSent:true});
    if(r.phase==='blocked')return true;
    try{
      checked(hash(Buffer.from(r.bytes))===r.sha,'art digest changed');
      const guard=()=>{const kind=this.classify(author,d);if(kind==='closed')throw localFailure();if(r.phase==='publishing'&&kind==='external'&&!r.approved)throw Object.assign(localFailure(),{needsPreview:true});};
      guard();
      const markup={inline_keyboard:[[{text:'确认发到 '+d.label,callback_data:'pic:y:'+r.id},{text:'这张不发',callback_data:'pic:n:'+r.id}]]};
      const dest=r.phase==='publishing'?d.chat:this.owner;
      const payload=r.phase==='card_sending'?{chat_id:dest,text:'拟发到：'+d.label+'\n配文见所回复的最终图片。',reply_parameters:{message_id:r.preview},reply_markup:markup}:
        {chat_id:dest,caption:r.caption,...(r.phase==='publishing'&&d.topic!=null?{message_thread_id:d.topic}:{}),...(r.phase==='publishing'&&d.reply!=null?{reply_parameters:{message_id:d.reply}}:{})};
      const method=r.phase==='card_sending'?'sendMessage':'sendPhoto';
      const ack=await tg.send(method,payload,method==='sendPhoto'?Buffer.from(r.bytes):null,guard,'pic:'+r.id+':'+r.phase);
      checked(Number.isSafeInteger(ack.message_id)&&ack.message_id>0,'no message receipt');
      const [col,next]=r.phase==='preview_sending'?['preview','card_due']:r.phase==='card_sending'?['card','pending']:['sent','sent'];
      this.tx(()=>{for(const size of (method==='sendPhoto'&&Array.isArray(ack.photo)?ack.photo:[])){
        if(typeof size.file_id==='string'&&size.file_id)this.run('INSERT OR IGNORE INTO rendition VALUES(?,?,?,?)',author,size.file_id,size.file_unique_id??'',r.art);
      }this.run('UPDATE pub SET '+col+'=?,phase=? WHERE id=? AND phase=?',ack.message_id,next,r.id,r.phase);});
    }catch(e){this.run('UPDATE pub SET phase=?,outcome=? WHERE id=?',e.needsPreview?'ready':e.notSent?'blocked':'unknown',r.phase,r.id);}
    return true;
  }
  callback(author,q){const m=/^pic:([yn]):([0-9a-f]{28})$/.exec(q?.data??'');if(!m)return null;
    if(q.from?.is_bot||String(q.from?.id)!==this.owner||q.message?.chat?.type!=='private'||String(q.message?.chat?.id)!==this.owner)return '无效确认';
    return this.tx(()=>{const r=this.one('SELECT p.* FROM pub p JOIN art a ON a.id=p.art WHERE p.id=? AND a.author=?',m[2],author);
      if(!r||r.card!==q.message.message_id)return '无效确认';
      if(r.phase!=='pending')return '已处理：'+r.phase;
      this.run("UPDATE pub SET phase=?,approved=? WHERE id=? AND phase='pending'",m[1]==='y'?'approved':'rejected',+(m[1]==='y'),r.id);
      return m[1]==='y'?'收到确认，等待发送':'这张不发';});}
  async render(author,tg){const rows=this.db.prepare(`SELECT p.* FROM pub p JOIN art a ON a.id=p.art WHERE a.author=? AND card IS NOT NULL AND ui=0 AND p.phase IN ('sent','rejected','blocked','unknown','superseded')`).all(author);
    for(const r of rows){const state={sent:'已发',rejected:'这张不发',blocked:'未发：目标不可用',unknown:'送达不确定，不自动重试',superseded:'已换新稿'}[r.phase];
      await tg.send('editMessageText',{chat_id:this.owner,message_id:r.card,text:JSON.parse(r.dest).label+' · '+state,reply_markup:{inline_keyboard:[]}},null,()=>{},'ui:'+r.id);
      this.run('UPDATE pub SET ui=1 WHERE id=?',r.id);}}
}
const validPng=require('./image-check.cjs');
module.exports={Ledger,hash,checked};
