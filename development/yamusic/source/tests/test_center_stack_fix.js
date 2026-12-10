'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),net=require('net'),Module=require('module');
const U=require('../service/util'),fixture=require('./fixtures/center_stack_20261124.json');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-center-fix-')),root=path.resolve(__dirname,'..');
const release=path.join(tmp,'release'),appRoot=path.join(tmp,'app'),runtime=path.join(tmp,'runtime');
[release,appRoot,runtime].forEach(p=>fs.mkdirSync(p));
cp.execFileSync('tar',['-xzf',path.join(root,'dist/maga-yamusic-d@0.2.4.tgz'),'-C',release]);
const oldWheel=cp.execFileSync('tar',['-xOf',path.join(root,'dist/maga_yamusic@0.2.4.tgz'),'package/javascript/wheel.js']);
const js=path.join(appRoot,'source/javascript');fs.mkdirSync(path.join(appRoot,'source'));fs.mkdirSync(js);fs.mkdirSync(path.join(js,'kit'));
fs.writeFileSync(path.join(js,'kit/app-spec.json'),JSON.stringify({id:'maga_yamusic'}));fs.writeFileSync(path.join(js,'wheel.js'),oldWheel);
const Audio=require(path.join(release,'files/audio')).Audio,create=require(path.join(release,'files/daemon')).create;
const schedule=new Audio({},{}).schedule,logs=[];let input,inNotifier=false,owned=true,running=false,clock=0,opens=0,releaseGate,enteredRelease;
const audio={schedule,connId:null,pathKnown:true,init:async()=>{},dropLeftovers:async()=>{},
 ownsConnection:async()=>{assert(!inNotifier,'control must leave native callback before ownership reads');return owned&&running;},
 currentState:async()=>running?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP',currentPath:async()=>audio.file,
 currentTime:async()=>({elapsed:clock+=25,total:180000}),
 play:async(file,current)=>{assert(current());audio.file=file;audio.connId=7;clock=0;running=true;opens++;},
 replay:async(file,current)=>{const before={path:audio.file,clock:{elapsed:clock,total:180000},state:'PLAYER_STATE_PLAY'};await audio.play(file,current);return before;},
 release:async()=>{running=false;audio.connId=null;if(releaseGate){enteredRelease();await releaseGate;}}
};
const state=path.join(tmp,'service');U.mkdir(path.join(state,'state'),0o700);
U.write(path.join(state,'state/account.json'),{access_token:'fixture',uid:'1',expires_at:Date.now()+1000000});
const socketFile=path.join(tmp,'ctl.sock');
const app=create({root:state,socket:socketFile,noSetuid:true,audio,emit:()=>{},log:line=>logs.push(line),handoff:async()=>{},
 audioOptions:{audioStartWaitMs:300,audioSeekPollMs:5},backend:async(method,args)=>{
  if(method==='download'){fs.writeFileSync(args.path,'fixture');return {durationMs:180000};}throw Error(method);
 }});
const desc={instances:{1:1},fields:{[fixture.field]:{schema:fixture.schema,event:{id:32775},getter:{id:7}}}};
const catalog={interfaces:{[fixture.interface]:{fields:{[fixture.field]:{getter:{id:7},notifier:{id:32775}}}}}};
let builds=0;
const binding={buildProxy:async(d,instance)=>{assert(!inNotifier);assert.strictEqual(instance,'1');builds++;return {
 init:async()=>{},subscribe:async ev=>{assert.strictEqual(ev.name,fixture.field);input=ev.onReceive;},
 subscribeToAvailability:async callback=>callback(true),isAvailable:async()=>true
};}};
const fsProxy=Object.assign({},fs,{readdirSync:p=>p==='/var/opt/public/oap'?['oap_12']:fs.readdirSync(p),
 readFileSync:(p,...args)=>{
  if(p==='/etc/oap/someip/someip-interfaces.json')return JSON.stringify(catalog);
  if(typeof p==='string' && p.indexOf('/var/opt/public/oap/oap_12/')===0)p=path.join(appRoot,p.slice('/var/opt/public/oap/oap_12/'.length));
  return fs.readFileSync(p,...args);
 }});
const originalLoad=Module._load,oldLog=console.log;
let api,first,late,finishRelease;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let n=0;n<400;n++){if(fn())return;await delay(3);}throw Error('test timed out\n'+logs.slice(-8).join('\n'));}
function emit(value){inNotifier=true;try{input({[fixture.field]:value});}finally{inNotifier=false;}}
(async()=>{
 console.log=line=>logs.push(line);
 Module._load=function(name){
  if(name==='fs')return fsProxy;
  if(name==='child_process')return Object.assign({},cp,{execFileSync:(file,args,options)=>cp.execFileSync(file,args.map(arg=>arg==='/var/opt/maga-yamusic-d/current/corresponding-source.tgz'?path.join(release,'files/corresponding-source.tgz'):arg),options)});
  if(name==='/var/opt/maga-yamusic-d/current/daemon.js')return {create:()=>app};
  if(name==='/var/opt/maga-yamusic-d/current/wheel_probe.js')return require('../service/wheel_probe');
  if(name==='/var/opt/maga-yamusic-d/current/oapgen.js')return {load:()=>({generate:()=>({[fixture.interface]:desc})})};
  if(name==='/usr/lib/someip.node')return binding;
  return originalLoad.apply(this,arguments);
 };
 const launcher=new Module(path.join(runtime,'launcher.js'),module);launcher.filename=path.join(runtime,'launcher.js');launcher.paths=Module._nodeModulePaths(runtime);
 launcher._compile(fs.readFileSync(path.join(root,'tools/center_stack_fix.js'),'utf8'),launcher.filename);
 launcher.exports.prepare();assert.strictEqual(builds,0,'prepare must not open a native proxy');
 assert(fs.readFileSync(path.join(runtime,'wheel.js')).equals(oldWheel),'trusted packaged source is copied into the protected runtime directory');
 api=launcher.exports.start();Module._load=originalLoad;
 await api.started;await until(()=>input);assert.strictEqual(builds,1);assert.strictEqual(opens,0,'idle listener cannot acquire audio');
 const tracks=[1,2,3,4].map(id=>({type:'track',id:String(id),durationMs:180000}));
 await app.handle({cmd:'play',items:tracks,index:1});let index=1,direction=0;
 for(const row of fixture.notifications){
  if(row.value.indexOf('RECHTS')>=0)direction=1;else if(row.value.indexOf('LINKS')>=0)direction=-1;
  emit(row.value);
  if(row.value==='KEINE_AKTION' && direction){index+=direction;direction=0;await until(()=>app.player.index===index && app.player.state==='playing' && !app.player.opening);}
 }
 assert.strictEqual(opens,5,'four physical button pairs open four tracks');
 owned=false;const before=opens;emit('TASTE_SKIP_MINUS_RECHTS_BETAETIGT');emit('KEINE_AKTION');
 await until(()=>logs.some(s=>s.indexOf('audio ownership unconfirmed')>=0));assert.strictEqual(opens,before);owned=true;
 emit('TASTE_SKIP_MINUS_RECHTS_BETAETIGT');emit('KEINE_AKTION');app.player.invalidate();await delay(15);
 assert.strictEqual(opens,before,'generation is captured before deferring the control');
 first=await new Promise((resolve,reject)=>{const s=net.createConnection(socketFile);s.on('error',reject);s.once('connect',()=>resolve(s));});
 let releaseStarted;const reached=new Promise(r=>{releaseStarted=r;});releaseGate=new Promise(r=>{finishRelease=r;});enteredRelease=releaseStarted;
 const closing=api.close();await reached;
 let disconnected=false;late=net.createConnection(socketFile);late.on('error',()=>{disconnected=true;});late.on('close',()=>{disconnected=true;});
 await until(()=>disconnected);finishRelease();await Promise.race([closing,delay(500).then(()=>{throw Error('legacy shutdown still blocked by reconnect');})]);
 api=null;
 fs.writeFileSync(path.join(js,'wheel.js'),'untrusted changed UI code');
 assert(fs.readFileSync(path.join(runtime,'wheel.js')).equals(oldWheel),'UI-owned code is not the root launcher source');
 console.log=oldLog;
 console.log('PASS: hotfix uses trusted 0.2.4 sources, handles four real button pairs, preserves ownership/generation, rejects reconnect during legacy shutdown');
})().catch(error=>{console.log=oldLog;console.error(error.stack);process.exitCode=1;}).then(async()=>{
 Module._load=originalLoad;console.log=oldLog;if(first)first.destroy();if(late)late.destroy();if(finishRelease)finishRelease();if(api)await api.close();else await app.close();U.remove(tmp);
});
