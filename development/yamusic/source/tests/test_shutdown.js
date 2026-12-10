'use strict';
const assert=require('assert'),fs=require('fs'),net=require('net'),os=require('os'),path=require('path');
const create=require('../service/daemon').create,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-shutdown-')),socketFile=path.join(root,'ctl.sock');
let releaseEntered,finishRelease,first,late,app,shutdown;
const entered=new Promise(resolve=>{releaseEntered=resolve;}),release=new Promise(resolve=>{finishRelease=resolve;});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function connect(){
 return new Promise((resolve,reject)=>{
  const socket=net.createConnection(socketFile);socket.on('error',reject);socket.once('connect',()=>resolve(socket));
 });
}
(async()=>{
 const messages=[];
 app=create({root,socket:socketFile,noSetuid:true,emit:()=>{},log:message=>messages.push(message),
  audio:{release:async()=>{releaseEntered();await release;}}});
 // Model Node 8's queued-byte counter without buffering a large payload.
 const createServer=net.createServer;let accepted;
 net.createServer=listener=>createServer.call(net,socket=>{accepted=socket;listener(socket);});
 try{await app.start();}finally{net.createServer=createServer;}
 first=await connect();await new Promise(resolve=>setImmediate(resolve));
 Object.defineProperties(accepted,{writableLength:{value:undefined},bufferSize:{value:4*1024*1024+1}});
 await app.handle({cmd:'hello'});
 assert(accepted.destroyed,'honor the Node 8 socket buffer limit');
 first.destroy();first=await connect();await new Promise(resolve=>setImmediate(resolve));
 shutdown=app.close();assert.strictEqual(app.close(),shutdown,'concurrent shutdown waits for the same cleanup');
 await entered;
 let refused=false;try{late=await connect();}catch(error){refused=/ECONNREFUSED|ENOENT/.test(error.code);}
 if(late)late.destroy();
 assert(refused,'UI reconnect must be refused while audio release is pending');
 finishRelease();
 await Promise.race([shutdown,delay(500).then(()=>{throw new Error('shutdown still waits for a client');})]);
 assert(messages.includes('service shutdown: complete'));
 assert.strictEqual(app.close(),shutdown,'finished shutdown remains idempotent');
 console.log('PASS: real Unix listener stops before slow audio release, UI reconnect cannot hang shutdown, concurrent close is idempotent');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{
 if(first)first.destroy();if(late)late.destroy();finishRelease();if(shutdown)await shutdown;else if(app)await app.close();U.remove(root);
});
