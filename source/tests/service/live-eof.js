'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-live-eof-'));
const dir=path.join(root,'live-ABCXYZ','w0');fs.mkdirSync(path.dirname(dir));fs.mkdirSync(dir);
const file=path.join(dir,'audio.m4a'),foreign=path.join(root,'foreign.m4a');
fs.writeFileSync(file,'sealed live window');fs.writeFileSync(foreign,'other media');
const ident=require('../../service/audio_identity');
const idle=require(process.env.VDRIVE_TEST_IDLE || '../../service/idle_route');
const saved={readdir:fs.readdirSync,read:fs.readFileSync,stat:fs.statSync,link:fs.readlinkSync,held:ident.engineHasFile,now:Date.now};
let clock=10000,held=true,foreignFD=false,onRead=null;
fs.readdirSync=function(p){
 if(p==='/proc')return ['606060'];
 if(p==='/proc/606060/fd/')return (held?['4']:[]).concat(foreignFD?['5']:[]);
 return saved.readdir.apply(fs,arguments);
};
fs.readFileSync=function(p){return p==='/proc/606060/comm'?'mediaengine\n':saved.read.apply(fs,arguments);};
fs.statSync=function(p){return saved.stat.call(fs,p==='/proc/606060/fd/4'?file:p==='/proc/606060/fd/5'?foreign:p);};
fs.readlinkSync=function(p){return p==='/proc/606060/fd/4'?file:p==='/proc/606060/fd/5'?foreign:saved.link.apply(fs,arguments);};
ident.engineHasFile=(name,stamp)=>held && name===file && stamp && saved.stat.call(fs,file).ino===stamp.ino;
Date.now=()=>clock;
let count=0;
async function scenario(name,mutate,expected,total=8170){
 held=true;foreignFD=false;onRead=null;clock=10000;
 const g={id:16,seen:true,revoked:false,borrowed:false};
 const opts={cacheDir:root,nativeGrant:g,routeNotifications:true,routeRevision:2};
 const s={rows:[{mainConnectionID:16,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}],
  state:'PLAYER_STATE_PLAY',folders:[{name:file}],time:{elapsed:total-1197,total},
  meta:[{key:'TITLE',value:{stringValue:'live'}},{key:'ARTIST',value:{stringValue:'channel'}}]};
 let current=true;
 const a={opts,grant:g,connId:16,activeFile:file,opened:ident.fileStamp(file),
  cc:{getValue:async()=>s.rows},mp:{getValue:async key=>{
   if(onRead)await onRead(key);
   return {playerState:s.state,currentItemPath:s.folders,currentItemTime:s.time,currentItemMetadata:s.meta}[key];
  },callMethod:()=>{throw Error('proof must not issue native controls');}}};
 const end=await idle.captureLiveEnd(a,()=>current,s.time);assert(end,'capture own PLAY receipt');
 const played={grant:g,file,id:16,total,routeRevision:2};
 end.terminalSeen=false;
 // The last native tick was7723 (<8170-350), then STOP. The next sealed
 // window arrives26s later; the exact same descriptor remains at8170/8170.
 clock+=27000;s.state='PLAYER_STATE_STOP';s.time={elapsed:total,total};
 const input={a,g,opts,s,end,played,cancel:()=>{current=false;},during:fn=>{onRead=fn;}};
 if(mutate)mutate(input);
 const result=await idle.liveWindow(a,()=>current,input.end,false,input.played);
 assert.strictEqual(result,expected,name);count++;
}
(async()=>{
 await scenario('coarse missed tick +26s wait + exact EOF/FD',null,true);
 await scenario('captured8191/8192 with seen terminal tick',x=>{x.end.terminalSeen=true;x.s.time.elapsed--;},true,8192);
 await scenario('rounded EOF with missed near-end tick',x=>{x.s.time.elapsed--;},true,8192);
 await scenario('existing40ms end boundary',x=>{x.s.time.elapsed-=40;},true,8192);
 await scenario('outside40ms boundary',x=>{x.s.time.elapsed-=41;},false,8192);
 await scenario('position beyond total',x=>{x.s.time.elapsed++;},false,8192);
 await scenario('no end sample, confirmed window and rounded EOF',x=>{x.end=null;x.s.time.elapsed--;},true,8192);
 await scenario('no playback receipt cannot use rounded EOF',x=>{x.end=null;x.played=null;x.s.time.elapsed--;},false,8192);
 await scenario('no end sample outside boundary',x=>{x.end=null;x.s.time.elapsed-=41;},false,8192);
 await scenario('rounded EOF still needs physical FD',x=>{x.s.time.elapsed--;held=false;},false,8192);
 await scenario('rounded EOF refuses foreign FD',x=>{x.s.time.elapsed--;foreignFD=true;},false,8192);
 await scenario('rounded EOF refuses foreign file path',x=>{x.s.time.elapsed--;x.s.folders=[{name:foreign}];},false,8192);
 await scenario('same EOF on borrowed grant',x=>{x.g.borrowed=true;x.g.revision=2;},true);
 await scenario('receipt explicitly saw terminal tick',x=>{x.end.terminalSeen=true;},true);
 await scenario('foreign native path',x=>{x.s.folders=[{name:foreign}];},false);
 await scenario('foreign FILE_NAME',x=>{x.s.meta.push({key:'FILE_NAME',value:{stringValue:foreign}});},false);
 await scenario('foreign regular media FD',()=>{foreignFD=true;},false);
 await scenario('old FD no longer open',()=>{held=false;},false);
 await scenario('STOP before exact EOF',x=>{x.s.time={elapsed:7723,total:8170};},false);
 await scenario('different native total',x=>{x.s.time={elapsed:9000,total:9000};},false);
 await scenario('lost end receipt',x=>{x.end.lost=true;},false);
 await scenario('replaced end receipt',x=>{x.g.liveEnd={};},false);
 await scenario('revoked grant',x=>{x.g.revoked=true;},false);
 await scenario('replaced grant',x=>{x.opts.nativeGrant={};},false);
 await scenario('changed route revision',x=>{x.opts.routeRevision++;},false);
 await scenario('disconnected route',x=>{x.s.rows[0].connectionState='CS_DISCONNECTED';},false);
 await scenario('cancelled request',x=>x.cancel(),false);
 await scenario('grant replaced during GET',x=>x.during(()=>{x.opts.nativeGrant={};}),false);
 await scenario('cancel during GET',x=>x.during(x.cancel),false);
 console.log('PASS live EOF: '+count+' cases; missed coarse tick and long HLS wait accepted only with current own exact EOF/FD; foreign/cancelled snapshots refused');
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;}).then(()=>{
 fs.readdirSync=saved.readdir;fs.readFileSync=saved.read;fs.statSync=saved.stat;fs.readlinkSync=saved.link;
 ident.engineHasFile=saved.held;Date.now=saved.now;
 require('child_process').execFileSync('rm',['-rf','--',root]);
});
