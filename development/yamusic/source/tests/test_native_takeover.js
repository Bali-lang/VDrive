'use strict';
// AudioManager responses are synthetic. No running MGU is contacted.
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const Route=require('../service/am_route').Route,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-native-takeover-')),CC='org.genivi.am.commandinterface.CommandControl';
function item(id,sink){return {mainConnectionID:id,sourceID:1446,sinkID:sink||2024,connectionState:'CS_CONNECTED'};}
function harness(initial){
 const s={rows:initial||[],calls:[],reads:0,connected:0,beforeRead:null,onDisconnect:null,onConnect:null};
 const desc={};desc[CC]={methods:{getListMainSources:{},getListMainSinks:{}},fields:{listOfMainConnections:{getter:{id:1}}}};
 const binding={buildProxy:async()=>({init:async()=>{},isAvailable:async()=>true,subscribe:async()=>{},
  getValue:async()=>{s.reads++;if(s.beforeRead)s.beforeRead(s.reads);return s.rows.map(row=>Object.assign({},row));},
  callMethod:async(name,args)=>{
   s.calls.push([name,args]);
   if(name==='getListMainSources')return [{sourceID:1446,name:'OAPGenericMedia'}];
   if(name==='getListMainSinks')return [{sinkID:2024,name:'MediaSink_Front'}];
   if(name==='disconnect'){if(s.onDisconnect)return s.onDisconnect(args.mainConnectionID);s.rows=s.rows.filter(row=>row.mainConnectionID!==args.mainConnectionID);return {amError:'E_OK'};}
   if(name==='connect'){
    if(s.onConnect)return s.onConnect();s.connected++;s.rows.push(item(500));return {amError:'E_OK',mainConnectionID:500};
   }
   throw new Error(name);
  }})};
 return {s,r:new Route({someip:binding,pcmDescriptions:desc,stateDir:root,routeLeaseFile:'test-native-route.json',routePollMs:2,routeReleaseWaitMs:25})};
}
async function fails(promise,code){let error;try{await promise;}catch(e){error=e;}assert(error&&error.code===code,'expected '+code+', got '+(error&&error.code));}
(async()=>{
 let f=harness([item(20)]);await fails(f.r.connect(()=>true),'AUDIO_BUSY');
 assert(!f.s.calls.some(c=>c[0]==='disconnect'),'ordinary background acquisition keeps the protection');
 f=harness([item(21),{mainConnectionID:99,sourceID:30,sinkID:2024,connectionState:'CS_CONNECTED'}]);
 await f.r.connect(()=>true,{takeover:true});assert.strictEqual(f.s.connected,1);
 assert.deepStrictEqual(f.s.calls.filter(c=>c[0]==='disconnect').map(c=>c[1].mainConnectionID),[21]);
 assert(f.s.rows.some(row=>row.mainConnectionID===99),'other sources remain untouched');await f.r.release();
 f=harness([item(22,2025)]);await fails(f.r.connect(()=>true,{takeover:true}),'AUDIO_BUSY');
 assert(!f.s.calls.some(c=>c[0]==='disconnect'),'OAP on a different sink is not swept');
 f=harness([item(23)]);f.s.beforeRead=n=>{if(n===2)f.s.rows=[item(24)];};
 await fails(f.r.connect(()=>true,{takeover:true}),'AUDIO_BUSY');assert(!f.s.calls.some(c=>c[0]==='disconnect'),'a fresh contender is not chased');
 f=harness([item(25)]);let current=true;f.s.beforeRead=n=>{if(n===2)current=false;};
 await f.r.connect(()=>current,{takeover:true});assert(!f.s.calls.some(c=>c[0]==='disconnect'||c[0]==='connect'),'cancel during fresh read is inert');
 f=harness([item(26)]);f.s.onDisconnect=async()=>({amError:'E_OK'});
 await fails(f.r.connect(()=>true,{takeover:true}),'AUDIO_RELEASING');assert.strictEqual(f.s.connected,0,'an ACK without disappearance is not release');
 f=harness([]);f.s.onConnect=async()=>{f.s.rows=[item(27)];throw new Error('connect reply lost');};
 await assertReject(f.r.connect(()=>true));assert(f.r.uncertain);
 f.s.onConnect=null;await f.r.connect(()=>true,{takeover:true});assert(!f.r.uncertain);assert.strictEqual(f.r.connId,500);
 assert(f.s.calls.some(c=>c[0]==='disconnect'&&c[1].mainConnectionID===27),'new explicit Play can recover after a lost connect reply');await f.r.release();
 f=harness([]);await f.r.connect(()=>true);
 const reads=f.s.reads,commands=f.s.calls.length;let verified=false;
 await f.r.release(()=>true,async()=>{assert(f.s.reads>reads,'release reads the route before rechecking the file');verified=true;return false;});
 assert(verified&&f.r.connId===500);assert(!f.s.calls.slice(commands).some(c=>c[0]==='disconnect'),'a lost native file grant vetoes disconnect');f.r.abandon();
 console.log('PASS: native explicit takeover is bounded, follows fresh named source/sink IDs, preserves other sources/sinks, cancels cleanly, waits for release and recovers only on explicit Play; HOST fixtures');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(()=>U.remove(root));
async function assertReject(p){let failed=false;try{await p;}catch(e){failed=true;}assert(failed);}
