'use strict';
// Actual Unix sockets and production daemon, including the Node 8 byte counter.
// A paused reader models a GUI occupied with native picture uploads.
const assert=require('assert'),fs=require('fs'),net=require('net'),os=require('os'),path=require('path'),crypto=require('crypto');
const create=require('../service/daemon').create,U=require('../service/util');
const EventEmitter=require('events'),SocketWriter=require('../service/socket_writer').SocketWriter;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-socket-pressure-')),file=path.join(root,'ctl.sock');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(test){const end=Date.now()+5000;while(!test()){if(Date.now()>end)throw Error('socket fixture timed out');await delay(5);}}
let app,slow,fast;const accepted=[],events=[],quick=[],raw=[],peak={native:0},art=Buffer.alloc(230400,27);
async function stalledReaderPolicy(){
 class Socket extends EventEmitter {constructor(){super();this.sent=[];this.bufferSize=0;}write(text){this.sent.push(JSON.parse(text));return false;}destroy(){this.destroyed=true;this.emit('close');}}
 const socket=new Socket(),writer=new SocketWriter(socket,()=>{throw Error('no unexpected disconnect');},{maxBytes:650000,stallMs:1000});
 const rgba=art.toString('base64');
 writer.send({ev:'player',item:{cover:'current'}});
 for(let i=0;i<30;i++)writer.send({ev:'cover',id:String(i),rgba});
 writer.send({ev:'cover',id:'current',rgba});
 writer.send({ev:'cover',id:'current',rgba});
 assert(writer.bytes<=650000,'the userspace queue also has a byte bound');
 assert.strictEqual(writer.covers.filter(f=>f.value.id==='current').length,1,'queued duplicate artwork is coalesced');
 assert(writer.controls.some(f=>f.value.ev==='cover_error'),'deferred images have a retry reply');
 writer.send({ev:'hello'});socket.emit('drain');
 assert.strictEqual(socket.sent[1].ev,'cover_error','control replies precede queued artwork');
 while(writer.controls.length)socket.emit('drain');
 socket.emit('drain');assert.strictEqual(socket.sent[socket.sent.length-1].id,'current','current artwork precedes optional covers');
 for(let i=0;i<600;i++)writer.send({ev:'cover',id:'optional-'+i,rgba});
 assert(!socket.destroyed,'optional artwork/retry notices alone cannot fill the mandatory control limit');
 assert(writer.bytes<=650000&&writer.controls.length+writer.covers.length<=128);
 writer.send({ev:'cover',id:'visible',rgba},null,1);
 for(let i=0;i<40;i++)writer.send({ev:'cover',id:'ahead-'+i,rgba});
 assert(writer.covers.some(f=>f.value.id==='visible'),'visible artwork survives a stream of optional prefetch');
 writer.close();assert.strictEqual(socket.listenerCount('drain'),0);socket.emit('drain');
 const dead=new Socket(),failures=[],blocked=new SocketWriter(dead,e=>failures.push(e),{stallMs:25});
 blocked.send({ev:'hello'});await delay(60);
 assert(dead.destroyed);assert.strictEqual(failures[0].code,'TIMEOUT','an unresponsive reader is still disconnected after a bounded stall');
 assert.strictEqual(blocked.bytes,0);assert.strictEqual(dead.listenerCount('drain'),0);
}
function client(target){return new Promise((resolve,reject)=>{
 const s=net.createConnection(file);let text='';s.setEncoding('utf8');s.on('error',reject);s.on('data',data=>{text+=data;let at;while((at=text.indexOf('\n'))>=0){target.push(JSON.parse(text.slice(0,at)));text=text.slice(at+1);}});
 s.once('connect',()=>{s.write('{"cmd":"hello"}\n');resolve(s);});
});}
(async()=>{
 let released=0;
 app=create({root,socket:file,noSetuid:true,log:()=>{},emit:e=>events.push(e),backend:async()=>{throw Error('persistent artwork fixture must not use the network');}});
 app.player.state='playing';app.player.releaseForHandoff=async()=>{released++;app.player.state='paused';};
 const original=net.createServer;
 net.createServer=listener=>original.call(net,s=>{
  accepted.push(s);const write=s.write;s.write=function(){const result=write.apply(this,arguments);peak.native=Math.max(peak.native,Number(this.writableLength===undefined?this.bufferSize:this.writableLength)||0);return result;};listener(s);
 });
 try{await app.start();}finally{net.createServer=original;}
 slow=await client(raw);await until(()=>raw.some(e=>e.ev==='hello'));slow.pause();
 fast=await client(quick);await until(()=>quick.some(e=>e.ev==='hello'));
 const ids=Array.from({length:28},(_,i)=>'artwork-pressure:'+i);
 for(const id of ids){fs.writeFileSync(path.join(root,'artwork',crypto.createHash('sha256').update(id).digest('hex')+'.rgba'),art);}
 for(const id of ids){await app.handle({cmd:'cover',id,url:id});await delay(4);}
 await delay(50);
 assert(!accepted[0].destroyed,'a cover burst must not disconnect a slow but healthy GUI');
 assert(!accepted[1].destroyed,'a slow reader must not disconnect another GUI');
 assert(peak.native<1024*1024,'native pending bytes stay below one MiB instead of the observed 5–6.5 MiB: '+peak.native);
 await until(()=>ids.every(id=>quick.some(e=>e.ev==='cover'&&e.id===id)));
 const before=raw.length;await app.handle({cmd:'hello'});slow.resume();
 await until(()=>raw.slice(before).some(e=>e.ev==='hello'));
 // Deferred cover_error replies release the GUI's existing retry bookkeeping.
 await until(()=>raw.filter(e=>e.ev==='cover'||e.ev==='cover_error').length>=ids.length);
 for(const id of ids){if(!raw.some(e=>e.ev==='cover'&&e.id===id)){
  await app.handle({cmd:'cover',id,url:id});await until(()=>raw.some(e=>e.ev==='cover'&&e.id===id));
 }}
 await delay(1600);
 assert.strictEqual(released,0,'cover traffic cannot trigger the disconnect-to-audio-release timer');
 assert.strictEqual(app.player.state,'playing');
 for(const event of raw.filter(e=>e.ev==='cover'))assert.strictEqual(Buffer.from(event.rgba,'base64').length,230400);
 await stalledReaderPolicy();
 console.log('PASS: real Unix cover burst, bounded Node8/modern native queue, independent readers, deferred artwork retries and uninterrupted playback; peak native bytes='+peak.native);
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(async()=>{if(slow)slow.destroy();if(fast)fast.destroy();if(app)await app.close();U.remove(root);});
