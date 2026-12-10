'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),Route=require('../service/am_route').Route,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-route-')),CC='org.genivi.am.commandinterface.CommandControl';
let proxyOnline=true,rows=[],calls=[],available={availability:'A_UNAVAILABLE',availabilityReason:7};
const descriptions={};descriptions[CC]={name:CC,methods:{getListMainSources:{}},fields:{listOfMainConnections:{getter:{id:1}}}};
const binding={buildProxy:async d=>({init:async()=>{},isAvailable:async()=>proxyOnline,getValue:async()=>({connections:rows.slice()}),callMethod:async(method,args)=>{
 calls.push({method:method,args:args});
 if(method==='getListMainSources')return {sources:[{sourceID:1046,name:'OAPGenericMedia',availability:available}]};
 if(method==='getListMainSinks')return {sinks:[{sinkID:1024,name:'MediaSink_Front'}]};
 if(method==='connect'){rows=[{mainConnectionID:19,sourceID:args.sourceID,sinkID:args.sinkID,connectionState:'CS_CONNECTED'}];return {amError:'E_OK',mainConnectionID:19};}
 if(method==='disconnect'){rows=rows.filter(r=>r.mainConnectionID!==args.mainConnectionID);return {amError:'E_OK'};}
 throw new Error('Unexpected method '+method);
 }})};
function route(){return new Route({stateDir:root,someip:binding,pcmDescriptions:descriptions});}
(async()=>{
 const held=route();proxyOnline=false;const first=held.init();await new Promise(r=>setTimeout(r,15));let secondDone=false;const second=held.init().then(()=>{secondDone=true;});await new Promise(r=>setTimeout(r,15));assert(!secondDone,'concurrent initialization must wait for provider availability');proxyOnline=true;await Promise.all([first,second]);
 const one=route();await one.init();assert.strictEqual(calls.length,0,'read-only startup does not acquire or change audio');
 await one.connect(()=>true);assert(await one.owns());await one.connect(()=>true);
 assert.strictEqual(calls.filter(c=>c.method==='connect').length,1);
 const original={availability:'A_UNAVAILABLE',availabilityReason:7};
 await one.release();assert.deepStrictEqual(available,original);assert.strictEqual(rows.length,0);
 calls=[];rows=[{mainConnectionID:99,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];
 U.write(path.join(root,'pcm-route.json'),{connection:99,pid:99999999,source:287,sink:1024,identity:'previous-boot:123'},0o600);
 const two=route();let error;try{await two.connect(()=>true);}catch(e){error=e;}assert(error && error.code==='AUDIO_BUSY');await two.release();
 assert(calls.every(c=>c.method==='getListMainSources'||c.method==='getListMainSinks'),'another app audio connection is never disconnected or reconfigured');
 assert(fs.existsSync(path.join(root,'pcm-route.json')),'a previous boot lease is never treated as proof of ownership');
 rows=[];calls=[];const three=route();await three.connect(()=>false);assert.strictEqual(calls.length,0);
 assert(!calls.some(c=>c.method==='hookSourceAvailablityStatusChange'),'the CarLife source is never made available');
 console.log('PASS: ordinary OAP PCM route, one connection per session, provider wait, cancellation and foreign-route protection');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>U.remove(root));
