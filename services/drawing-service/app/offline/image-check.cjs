// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// Still, non-interlaced 8-bit RGB/RGBA PNG, including provider metadata chunks.
const {inflateSync}=require('node:zlib');
const table=Uint32Array.from({length:256},(_,i)=>{let c=i;for(let j=0;j<8;j++)c=(c>>>1)^((c&1)?0xedb88320:0);return c>>>0;});
function inspect(b){
 if(b.length<57||b.length>10_000_000||!b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return false;
 let at=8,w,h,channels,ended=false,idatEnded=false;const data=[];
 while(at<b.length){if(at+12>b.length)return false;const n=b.readUInt32BE(at),end=at+12+n;if(end>b.length)return false;
  let c=0xffffffff;for(const x of b.subarray(at+4,end-4))c=(c>>>8)^table[(c^x)&255];
  if(((c^0xffffffff)>>>0)!==b.readUInt32BE(end-4))return false;
  const type=b.toString('ascii',at+4,at+8),part=b.subarray(at+8,end-4);
  if(!/^[A-Za-z]{4}$/.test(type)||/[a-z]/.test(type[2])||['acTL','fcTL','fdAT'].includes(type))return false;
  if(at===8&&type!=='IHDR')return false;
  if(type==='IHDR'){if(w!==undefined||n!==13)return false;w=part.readUInt32BE(0);h=part.readUInt32BE(4);
   if(!w||!h||w+h>10000||Math.max(w,h)>20*Math.min(w,h)||w*h>8294400||part[8]!==8||![2,6].includes(part[9])||!part.subarray(10).equals(Buffer.from([0,0,0])))return false;
   channels=part[9]===6?4:3;}
  else if(type==='IDAT'){if(idatEnded)return false;data.push(part);}
  else if(type==='IEND'){if(n||end!==b.length||!data.length)return false;ended=true;}
  else if(type==='PLTE'){if(data.length||!n||n>768||n%3)return false;}
  else if(type[0]===type[0].toUpperCase())return false;
  if(type!=='IDAT'&&data.length)idatEnded=true;
  at=end;
 }
 if(!ended)return false;
 try{const stride=1+channels*w,compressed=Buffer.concat(data),decoded=inflateSync(compressed,{maxOutputLength:stride*h,info:true}),raw=decoded.buffer;
  if(raw.length!==stride*h||decoded.engine.bytesWritten!==compressed.length)return false;
  for(let y=0;y<h;y++)if(raw[y*stride]>4)return false;return {width:w,height:h,channels};
 }catch{return false;}
}
module.exports=b=>Boolean(inspect(b));
module.exports.inspect=inspect;
