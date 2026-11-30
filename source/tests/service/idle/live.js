'use strict';
const fs=require('fs'),path=require('path'),service=path.resolve(__dirname,'../../../service'),model=require('./native-model').model;
const origDir=fs.readdirSync,origRead=fs.readFileSync;
fs.readdirSync=function(p){return p==='/proc'?['606060']:p==='/proc/606060/fd/'?(engine.name?['4']:[]):origDir.apply(fs,arguments);};
fs.readFileSync=function(p){return p==='/proc/606060/comm'?'mediaengine\n':origRead.apply(fs,arguments);};
const engine={open:async f=>{engine.name=f;}},ident=require(path.join(service,'audio_identity'));
ident.engineHasFile=(file,stamp)=>engine.name===file && stamp && ident.fileStamp(file) && ident.fileStamp(file).ino===stamp.ino;
const origStat=fs.statSync,origLink=fs.readlinkSync;
fs.statSync=function(p){return p==='/proc/606060/fd/4'?origStat.call(fs,engine.name):origStat.apply(fs,arguments);};
fs.readlinkSync=function(p){return p==='/proc/606060/fd/4'?engine.name:origLink.apply(fs,arguments);};
const Live=require(path.join(service,'live_player')).LivePlayer,Audio=require(path.join(service,'player_core')).Audio;
async function run(resetTotal,other) {
 const s=model(service,engine,'own'),root=s.opts.cacheDir,dir=path.join(root,'live-ABCXYZ');
 fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'index.m3u8'),'playlist');
 const windows=[{part:0,start:0,end:30000,ready:true},{part:1,start:30000,end:60000,ready:true}];
 for(const w of windows){const f=path.join(dir,'w'+w.part);fs.mkdirSync(f);fs.writeFileSync(path.join(f,'audio.m4a'),'data');}
 s.opts.idleSession={confirmed:false,foreground:()=>s.visible};
 if(other){
    const old=path.join(root,'other-player.aac');
    fs.writeFileSync(old,'previous track');await s.playing(old);
    Object.assign(s.opts.idleSession,{primary:()=>true,askFocus:async()=>'unavailable',sameFocus:()=>true});
 }
 if(!other)s.time.total=resetTotal;
 const marker='VK-Ride-'+ 'abcd'.repeat(8);
 s.onRequest=async f=>{await s.playing(f);s.meta.push({key:'DESCRIPTION',value:{stringValue:marker}});return {EntError:'OK'};};
 const d={audio:s.a,opts:s.opts,killYtdec:()=>{},sendState:()=>{},log:()=>{},rmTree:()=>{}};
 const live=new Live(d,{}),session=live.session={dir,audio:new Audio(s.opts,{}),windows,mode:'loading',part:-1,active:true,revision:0,end:60000};
 session.audio.markerForFile=()=>marker;session.marker=marker;session.mode='waiting';
 let error=null;live.fail=(ss,reason)=>{error=reason;ss.active=false;};
 live.pump(session);
 for(let i=0;i<400 && session.opening;i++)await new Promise(r=>setTimeout(r,9));
 if(session.part===0){session.mode='waiting';live.pump(session);}
 for(let i=0;i<400 && session.opening;i++)await new Promise(r=>setTimeout(r,9));
 const data={resetTotal,window1:session.part===1,confirmed:s.opts.idleSession.confirmed,error,calls:s.calls.map(c=>[c.button||c.k,c.path&&path.basename(c.path)])};
 await live.finish(session);
 data.disconnected=s.calls.some(c=>c.k==='disconnect');
 await s.dispose();
 return data;
}
(async()=>{
    for(const other of [false,true])for(const resetTotal of [0,1]){
        const result=await run(resetTotal,other);
        require('assert').strictEqual(result.window1,true,JSON.stringify(result));
        require('assert').strictEqual(result.disconnected,false);
        require('assert').strictEqual(result.error,null);
    }
    console.log('PASS idle and shared-player takeover, real markers on two sealed windows, idle STOP0/0 and STOP0/1');
})().catch(e=>{console.error(e);process.exitCode=1;});
