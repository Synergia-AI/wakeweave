// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// Header/dimension checks only, not a claim to decode every codec. Preserve originals.
const MAX_BYTES=10_000_000;
function inspect(b){
 if(!Buffer.isBuffer(b)||!b.length||b.length>MAX_BYTES)return null;
 let width,height,mimeType;
 if(b.length>=33&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))&&b.toString('ascii',12,16)==='IHDR'){
  width=b.readUInt32BE(16);height=b.readUInt32BE(20);mimeType='image/png';
 }else if(b.length>=12&&b[0]===255&&b[1]===216&&b[b.length-2]===255&&b[b.length-1]===217){
  let at=2;
  while(at+4<=b.length){if(b[at++]!==255)return null;while(b[at]===255)at++;const marker=b[at++];
   if(marker===218||marker===217)break;
   if(marker===1||marker>=208&&marker<=215)continue;
   if(at+2>b.length)return null;const n=b.readUInt16BE(at);if(n<2||at+n>b.length)return null;
   if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)){
    if(n<8)return null;height=b.readUInt16BE(at+3);width=b.readUInt16BE(at+5);mimeType='image/jpeg';break;
   }at+=n;
  }
 }else if(b.length>=30&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'&&b.readUInt32LE(4)+8===b.length){
  let at=12;
  while(at+8<=b.length){const kind=b.toString('ascii',at,at+4),n=b.readUInt32LE(at+4),p=at+8;if(p+n>b.length)return null;
   if(kind==='ANIM'||kind==='ANMF')return null;
   if(kind==='VP8X'&&n>=10){if(b[p]&2)return null;width=1+b.readUIntLE(p+4,3);height=1+b.readUIntLE(p+7,3);}
   else if(kind==='VP8 '&&n>=10&&b.subarray(p+3,p+6).equals(Buffer.from([157,1,42]))){width=b.readUInt16LE(p+6)&16383;height=b.readUInt16LE(p+8)&16383;}
   else if(kind==='VP8L'&&n>=5&&b[p]===47){const v=b.readUInt32LE(p+1);width=1+(v&16383);height=1+((v>>>14)&16383);}
   at=p+n+(n%2);
  }mimeType='image/webp';
 }
 if(!width||!height||!mimeType)return null;
 return {width,height,mimeType};
}
module.exports={inspect,MAX_BYTES};
