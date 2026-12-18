// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const deployment = require('../p5/load-drawing-deployment.cjs');
const https=require('node:https');
const {randomUUID}=require('node:crypto');
const png=require('../offline/image-check.cjs');
const referenceCheck=require('../p5/reference-check.cjs');
const {createHash}=require('node:crypto');
const MODEL='gpt-image-2';
// Standard direct-Images pricing, NOT the 50%-discount Batch column.
const PRICE_VERSION='openai-standard-2026-11-11';
const SIZES={square:'1024x1024',portrait:'1024x1536',landscape:'1536x1024'};
function fail(code,definitelyUnbilled=false,meta={}){
 return Object.assign(Error(code),{code,definitelyUnbilled,...meta});
}
function integer(n){return Number.isSafeInteger(n)&&n>=0&&n<=100_000_000;}
function cost(usage,{references=false}={}){
 const u=usage,d=u?.input_tokens_details,o=u?.output_tokens_details;
 if(!u||![u.input_tokens,u.output_tokens,u.total_tokens,d?.text_tokens,d?.image_tokens].every(integer)||
   u.input_tokens!==d.text_tokens+d.image_tokens||u.total_tokens!==u.input_tokens+u.output_tokens||(!references&&d.image_tokens!==0)||
   (o&&(!integer(o.image_tokens)||!integer(o.text_tokens)||o.text_tokens!==0||o.image_tokens!==u.output_tokens)))throw fail('usage_unreconciled');
 // One ledger unit = one micro-USD. Round upward only at the final total.
 return d.text_tokens*5+d.image_tokens*8+u.output_tokens*30;
}
function transport(payload,{apiKey,requestId,organization,project,timeoutMs=300000}){
 return new Promise((resolve,reject)=>{
  const body=Buffer.from(JSON.stringify(payload));
  const timer=setTimeout(()=>req.destroy(fail('generation_timeout')),timeoutMs);
  const req=https.request({hostname:deployment.openaiHost,path:payload.images?'/v1/images/edits':'/v1/images/generations',method:'POST',headers:{
   Authorization:'Bearer '+apiKey,'Content-Type':'application/json','Content-Length':body.length,'X-Client-Request-Id':requestId,
   'OpenAI-Organization':organization,'OpenAI-Project':project,
  }},res=>{
   const chunks=[];let size=0;
   res.on('data',chunk=>{size+=chunk.length;if(size>15_000_000){req.destroy(fail('response_too_large'));return;}chunks.push(chunk);});
   res.on('error',()=>{clearTimeout(timer);reject(fail('response_incomplete'));});
   res.on('end',()=>{clearTimeout(timer);let data;
    try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{reject(fail('response_invalid'));return;}
    resolve({status:res.statusCode,data,requestId:res.headers['x-request-id']});
   });
  });
  req.on('error',e=>{clearTimeout(timer);reject(fail(e.code==='generation_timeout'?e.code:'generation_transport_unknown'));});
  req.end(body);
 });
}
function provider({apiKey,organization,project,send=transport,quality='medium',receipt=async()=>{}}){
 if(typeof apiKey!=='string'||!apiKey.trim())throw fail('missing_key',true);
 if(typeof organization!=='string'||!/^org-[A-Za-z0-9]+$/.test(organization)||typeof project!=='string'||!/^proj_[A-Za-z0-9]+$/.test(project))throw fail('missing_billing_target',true);
 if(!['low','medium','high'].includes(quality))throw fail('invalid_quality',true);
 return async function generate({prompt,aspect,references}){
  if(typeof prompt!=='string'||!prompt.trim()||[...prompt].length>32000||!Object.hasOwn(SIZES,aspect))throw fail('invalid_request',true);
  const clientRequestId=randomUUID(),payload={model:MODEL,prompt,n:1,size:SIZES[aspect],quality,output_format:'png'};
  if(references!==undefined){
   if(!Array.isArray(references)||references.length<1||references.length>16)throw fail('invalid_references',true);
   let total=0;
   payload.images=references.map(r=>{
    if(!r||typeof r!=='object')throw fail('invalid_references',true);
    const info=referenceCheck.inspect(r.bytes);total+=r.bytes?.length??0;
    if(!info||info.mimeType!==r.mimeType||createHash('sha256').update(r.bytes).digest('hex')!==r.sha||total>referenceCheck.MAX_BYTES)throw fail('invalid_references',true);
    return {image_url:'data:'+r.mimeType+';base64,'+r.bytes.toString('base64')};
   });
  }
  let r;
  try{r=await send(payload,{apiKey,requestId:clientRequestId,organization,project});}catch{
   await receipt({client_request_id:clientRequestId,state:'generation_unknown',price_version:PRICE_VERSION});
   throw fail('generation_transport_unknown');
  }
  const meta={...(references?{reference_sha:references.map(r=>r.sha)}:{}),client_request_id:clientRequestId,request_id:typeof r.requestId==='string'?r.requestId:undefined,http_status:r.status,model:MODEL,quality,size:payload.size,price_version:PRICE_VERSION};
  if(r.status!==200){
   const c=r.data?.error?.code;
   const code=['credit_balance_exhausted','insufficient_quota','rate_limit_exceeded','model_not_found','content_policy_violation'].includes(c)?c:
    r.status===401?'authentication_failed':r.status===403?'access_denied':r.status===429?'rate_limited':'provider_error';
   // Only explicit authentication/access/quota/rate-limit rejections release the reservation.
   const unbilled=[401,403,429].includes(r.status);
   await receipt({...meta,state:unbilled?'rejected':'generation_unknown',code});
   throw fail(code,unbilled,meta);
  }
  const data=r.data;
  let bytes,units;
  try{
   if(!Array.isArray(data?.data)||data.data.length!==1)throw fail('missing_image');
   const b64=data.data[0]?.b64_json;
   if(typeof b64!=='string'||b64.length>13_333_336||!b64.length||b64.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(b64))throw fail('invalid_base64');
   bytes=Buffer.from(b64,'base64');
   if(bytes.toString('base64')!==b64)throw fail('invalid_base64');
   const info=png.inspect(bytes),[w,h]=payload.size.split('x').map(Number);
   if(!info||info.width!==w||info.height!==h)throw fail('invalid_image');
   if(data.size&&data.size!==payload.size||data.quality&&data.quality!==quality||data.output_format&&data.output_format!=='png')throw fail('response_settings_changed');
   units=cost(data.usage,{references:Boolean(references?.length)});
  }catch(e){
   await receipt({...meta,state:'generation_unknown',code:e.code??'response_invalid'});
   throw fail(e.code??'response_invalid');
  }
  await receipt({...meta,state:'received',units,usage:data.usage});
  return {bytes,units};
 };
}
module.exports={provider,cost,transport,MODEL,PRICE_VERSION};
