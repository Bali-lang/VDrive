'use strict';
const assert=require('assert'),fs=require('fs'),net=require('net'),os=require('os'),path=require('path');
const stop=require('../service/handoff').stopOtherPlayer;
const create=require('../service/daemon').create;
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'vk-handoff-'));
let server;
(async()=>{
 const socket=path.join(tmp,'other.sock');let gotStop=false;
 server=net.createServer(c=>{
  c.write('{"ev":"state","state":"playing"}\n');
  c.on('data',data=>{if(data.toString().includes('"stop"')){gotStop=true;setTimeout(()=>c.write('{"ev":"state","state":"idle"}\n'),60);}});
 });
 await new Promise(r=>server.listen(socket,r));
 const at=Date.now();assert.strictEqual(await stop(socket),true);assert(gotStop);assert(Date.now()-at>=50);
 assert.strictEqual(await stop(path.join(tmp,'missing.sock')),false);
 const order=[];
 const d=create({root:path.join(tmp,'service'),backend:async()=>[],stopOtherPlayer:async()=>order.push('handoff'),player:{noSetuid:true,log:()=>{}}});
 assert.strictEqual(await d.audio.dropLeftovers(),0);assert.deepStrictEqual(order,[]);
 d.audio.init=async()=>{};
 d.audio.cc={isAvailable:async()=>true,getValue:async()=>{order.push('sweep');return [{sourceID:1046,mainConnectionID:7}];},callMethod:async name=>{order.push(name);if(name==='connect')throw new Error('end of simulated audio test');return {};}};
 await assert.rejects(d.audio.playNow('/tmp/test.m4a'),/simulated audio test/);
 assert(order.indexOf('handoff')<order.indexOf('sweep'));assert(order.indexOf('disconnect')<order.indexOf('connect'));
 console.log('PASS: no audio cleanup on idle startup; explicit play waits for RideTube to stop before taking audio');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{if(server)server.close();setTimeout(()=>fs.rmSync(tmp,{recursive:true,force:true}),100);});
