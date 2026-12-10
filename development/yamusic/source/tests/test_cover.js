'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-covers-')),worker=path.join(root,'rgba-fixture.js'),events=[];
fs.writeFileSync(worker,"let text='';process.stdin.on('data',p=>text+=p);process.stdin.on('end',()=>{if(text==='broken'){process.stderr.write('fixture decode failed');process.exitCode=1;}else setTimeout(()=>process.stdout.write(Buffer.alloc(230400,100)),20);});\n");
let live=0,peak=0,spawned=0;const original=cp.spawn;
cp.spawn=function(){const child=original.apply(this,arguments);spawned++;live++;peak=Math.max(peak,live);child.on('close',()=>live--);return child;};
const app=require('../service/daemon').create({root:root,noSetuid:true,node22:process.execPath,imageWorker:worker,log:()=>{},emit:e=>events.push(e),backend:async(method,args)=>{assert.strictEqual(method,'thumbnail');if(args.url==='offline')throw U.error('fixture offline','DNS');return args.url==='broken'?'broken':'fixture-public-jpeg';}});
(async()=>{
 await Promise.all(['a','a','b','c'].map((url,i)=>app.handle({cmd:'cover',url:url,id:String(i)})));
 assert.strictEqual(peak,1,'only one bounded JPEG decoder runs beside MP3 indexing');assert.strictEqual(spawned,3,'duplicate URLs share decoding');assert.strictEqual(events.filter(e=>e.ev==='cover').length,4);
 events.filter(e=>e.ev==='cover').forEach(e=>assert.strictEqual(Buffer.from(e.rgba,'base64').length,230400));
 await app.handle({cmd:'cover',url:'a',id:'cached'});assert.strictEqual(spawned,3,'cached public cover never starts another decoder');
 await app.handle({cmd:'cover',url:'offline',id:'network-failure'});assert(events.some(e=>e.ev==='cover_error'&&e.id==='network-failure'&&e.code==='DNS'));
 await app.handle({cmd:'cover',url:'broken',id:'decoder-failure'});assert(events.some(e=>e.ev==='cover_error'&&e.id==='decoder-failure'&&e.code==='COVER_DECODE'));
 await app.handle({cmd:'cover',url:'a',id:'still-alive'});assert(events.some(e=>e.ev==='cover'&&e.id==='still-alive'),'a failed image must not break other covers');
 await app.close();cp.spawn=original;U.remove(root);console.log('PASS: actual cover subprocess pipeline, JPEG serialization, URL coalescing, bounded 240x240 RGBA and cache');
})().catch(async error=>{console.error(error.stack);process.exitCode=1;await app.close();cp.spawn=original;U.remove(root);});
