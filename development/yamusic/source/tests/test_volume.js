'use strict';
const assert=require('assert'),Volume=require('../apps/maga_yamusic/volume');
const iface='org.genivi.am.commandinterface.CommandControl';
const cfg={events:{volumeChanged:{schema:{t:'Struct',e:[{n:'sinkID',t:'UInt16'},{n:'volume',t:'Int16'}]}},sinkMuteStateChanged:{}},
 methods:{getListMainSinks:{retSchema:{t:'Struct',e:[{n:'sinks',t:'ArrayD'},{n:'amError',t:'Enum'}]}}}};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
 const changes=[],handlers={},calls=[];let available,reply,shutdown=false;
 const signals={loadConfig:name=>{assert.strictEqual(name,iface);return cfg;},proxy:async()=>({shutdown:()=>{shutdown=true;}}),
  on:async(p,name,fn)=>{handlers[name]=fn;if(name==='volumeChanged')fn({sinkID:1,volume:9});},
  onAvailable:async(p,fn)=>{available=fn;fn(false);},
  call:(p,name)=>{assert(handlers.volumeChanged && handlers.sinkMuteStateChanged);calls.push(name);return new Promise((res,rej)=>{reply={res,rej};});}};
 const watch=Volume.watch({signals,log:{info:()=>{}}},v=>changes.push(v));
 const hud=()=>changes.filter(v=>v.until>0).slice(-1)[0];
 await flush();assert.strictEqual(hud().value,9,'synchronous first event during subscribe');assert.deepStrictEqual(calls,[]);
 available(true);await flush();reply.rej(new Error('provider starting'));await flush();
 handlers.volumeChanged({sinkID:42,volume:-4});assert.strictEqual(hud().value,-4);assert.strictEqual(hud().direction,0);
 handlers.volumeChanged({event:{sinkID:42,volume:0}});assert.strictEqual(hud().direction,1);
 let count=changes.length;
 for(const m of [{sinkID:42,volume:0},{sinkID:42,volume:'8'},{sinkID:-1,volume:1},{sinkID:42,volume:33000}])handlers.volumeChanged(m);
 assert.strictEqual(changes.length,count);
 handlers.sinkMuteStateChanged({sinkID:42,muteState:1});assert.strictEqual(hud().muted,true);
 available(false);available(true);await flush();
 handlers.volumeChanged({sinkID:1,volume:17});
 reply.res({amError:'E_OK',sinks:[{sinkID:1,name:'Main',volume:2,muteState:'MS_UNMUTED'},{sinkID:2,volume:15}]});await flush();
 handlers.volumeChanged({sinkID:1,volume:14});assert.strictEqual(hud().direction,-1,'late bootstrap cannot overwrite live level');assert.strictEqual(hud().sinkName,'Main');
 handlers.volumeChanged({sinkID:2,volume:12});assert.strictEqual(hud().direction,-1,'catalogued native starting level');assert.strictEqual(calls.length,2);
 watch.close();await flush();count=changes.length;handlers.volumeChanged({sinkID:1,volume:7});assert.strictEqual(changes.length,count);assert(shutdown);
 let resolveProxy,closedLate=false;
 const early=Volume.watch({signals:{loadConfig:()=>cfg,proxy:()=>new Promise(r=>{resolveProxy=r;})}},()=>{throw new Error('late update');});
 await flush();early.close();resolveProxy({shutdown:()=>{closedLate=true;}});await flush();assert(closedLate);
 assert(!Volume.supports({events:{}}));
 console.log('PASS: SDK volume event before bootstrap, offline/re-offer, failed/late sink list, signed levels, mute and shutdown');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
