'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Bounded 8-bit non-interlaced PNG, plus the existing JPEG decoder. This runs
// in the isolated image worker. Bound decompression on the vehicle’s Node 8.
const zlib=require('zlib'),jpeg=require('./vendor/jpeg-js/decoder');
const LIMIT=2*1024*1024,SIDE=1024;
const crcTable=Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
function crc32(data){let crc=0xffffffff;for(let i=0;i<data.length;i++)crc=crcTable[(crc^data[i])&255]^(crc>>>8);return (crc^0xffffffff)>>>0;}
function paeth(a,b,c){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
function inflatePixels(compressed,expected){
 return new Promise((resolve,reject)=>{
  const inflater=zlib.createInflate(),pixels=Buffer.alloc(expected);
  let length=0;
  inflater.on('error',reject);
  inflater.on('data',part=>{
   if(length+part.length>expected){
    inflater.destroy();
    reject(new Error('PNG pixel length'));
    return;
   }
   part.copy(pixels,length);length+=part.length;
  });
  inflater.on('end',()=>length===expected?resolve(pixels):reject(new Error('PNG pixel length')));
  inflater.end(compressed);
 });
}
async function png(raw){
 let width=0,height=0,channels=0,color=-1,at=8,palette=null,alpha=null,ended=false,seenData=false;const chunks=[];
 while(at+12<=raw.length){
  const size=raw.readUInt32BE(at),end=at+12+size;if(end>raw.length)throw new Error('truncated PNG');
  const kind=raw.toString('ascii',at+4,at+8),body=raw.slice(at+8,at+8+size);
  if(crc32(raw.slice(at+4,at+8+size))!==raw.readUInt32BE(at+8+size))throw new Error('PNG CRC');
  if(at===8){
   if(kind!=='IHDR'||size!==13)throw new Error('PNG IHDR');
   width=body.readUInt32BE(0);height=body.readUInt32BE(4);color=body[9];channels={0:1,2:3,3:1,4:2,6:4}[color];
   if(!width||!height||width>SIDE||height>SIDE||body[8]!==8||!channels||body[10]||body[11]||body[12])throw new Error('unsupported PNG dimensions/format');
  }else if(kind==='IHDR')throw new Error('duplicate PNG IHDR');
  if(kind==='PLTE'){if(seenData||!size||size%3||size>768)throw new Error('PNG palette');palette=body;}
  else if(kind==='tRNS'){if(seenData)throw new Error('PNG transparency');alpha=body;}
  else if(kind==='IDAT'){seenData=true;chunks.push(body);}
  else if(kind==='IEND'){if(size||end!==raw.length||!seenData)throw new Error('PNG end');ended=true;break;}
  else if(kind!=='IHDR' && !(raw[at+4]&32))throw new Error('unsupported critical PNG chunk');
  at=end;
 }
 if(!ended||color===3&&!palette)throw new Error('incomplete PNG');
 const stride=width*channels,expected=(stride+1)*height;
 const inflated=await inflatePixels(Buffer.concat(chunks),expected);
 const pixels=Buffer.alloc(stride*height);
 for(let y=0;y<height;y++){
  const filter=inflated[y*(stride+1)],row=y*stride,source=y*(stride+1)+1;if(filter>4)throw new Error('PNG filter');
  for(let x=0;x<stride;x++){
   const a=x>=channels?pixels[row+x-channels]:0,b=y?pixels[row+x-stride]:0,c=y&&x>=channels?pixels[row+x-stride-channels]:0;
   const predictor=filter===0?0:filter===1?a:filter===2?b:filter===3?Math.floor((a+b)/2):paeth(a,b,c);
   pixels[row+x]=(inflated[source+x]+predictor)&255;
  }
 }
 const data=Buffer.alloc(width*height*4);
 for(let i=0;i<width*height;i++){
  const src=i*channels,dst=i*4;let a=255,r,g,b;
  if(color===3){const p=pixels[src];if(p*3+2>=palette.length)throw new Error('PNG palette index');r=palette[p*3];g=palette[p*3+1];b=palette[p*3+2];a=alpha&&p<alpha.length?alpha[p]:255;}
  else if(color===0||color===4){r=g=b=pixels[src];if(color===4)a=pixels[src+1];else if(alpha&&alpha.length===2&&r===alpha.readUInt16BE(0))a=0;}
  else{r=pixels[src];g=pixels[src+1];b=pixels[src+2];if(color===6)a=pixels[src+3];else if(alpha&&alpha.length===6&&r===alpha.readUInt16BE(0)&&g===alpha.readUInt16BE(2)&&b===alpha.readUInt16BE(4))a=0;}
  // Cover art has an opaque dark background on both the GPU and widget.
  data[dst]=Math.round(r*a/255);data[dst+1]=Math.round(g*a/255);data[dst+2]=Math.round(b*a/255);data[dst+3]=255;
 }
 return {width:width,height:height,data:data};
}
function decode(raw){
 if(!Buffer.isBuffer(raw)||!raw.length||raw.length>LIMIT)throw new Error('image exceeds limit');
 if(raw.slice(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return png(raw);
 if(raw[0]===255&&raw[1]===216){const image=jpeg(raw,{useTArray:true,formatAsRGBA:true,maxResolutionInMP:1.1,maxMemoryUsageInMB:64});if(image.width>SIDE||image.height>SIDE)throw new Error('image dimensions exceed1024');return image;}
 throw new Error('unsupported image format (expected JPEG/PNG)');
}
module.exports={decode:decode};
