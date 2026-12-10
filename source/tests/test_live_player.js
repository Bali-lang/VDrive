'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert');
const EventEmitter=require('events'),PassThrough=require('stream').PassThrough;
const daemon=require('../service/daemon');
const wait=()=>new Promise(r=>setTimeout(r,3));
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await wait();}throw Error('timeout');}
function sparseClock() {
    const LivePlayer=require('../service/live_player').LivePlayer;
    const player=new LivePlayer({opts:{},emit(){},state:'playing',sendState(){},videoOn:false},{});
    const s={active:true,expected:{start:0,end:8192},mode:'window',openedAt:0,audio:{},windows:[],clockAt:0};
    const now=Date.now;
    let ms=0;
    Date.now=()=>ms;
    try{
        for(;ms<=8400;ms+=300){
            const elapsed=Math.min(8192,215+Math.floor(ms/2000)*2000);
            player.time(s,{elapsed,total:8192});
            if(s.mode==='waiting')break;
        }
        assert.strictEqual(s.ms,8192);
        assert.strictEqual(s.mode,'waiting');
    }finally{Date.now=now;}
}
async function run(checkSwitch,afterVideo){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'vkr-oap-'));
    const calls=[],state=[],vclocks=[];let child,clock={elapsed:0,total:1},route=null;
    const d=daemon.create({root,wireguardInstalled:false,stopOtherPlayer:()=>{throw Error('unexpected handoff');},
        player:{noSetuid:true,log:()=>{}},backend:async()=>({items:[{vk_id:'10_1',title:'Live',is_live:true,playable:true}]})});
    fs.mkdirSync(d.opts.cacheDir);
    let active=null, fd=null;
    const ident=require('../service/audio_identity');
    const original=ident.engineHasFile;
    ident.engineHasFile=(f,stamp)=>f===active && fd!==null && stamp && fs.fstatSync(fd).ino===stamp.ino;
    d.opts.routeNotifications=true;d.client={write:()=>true,destroy:()=>{}};d.videoOn=true;
    const observe=()=>require('../service/audio_lease').observe(d.opts,route?[route]:[]);

    const cc={isAvailable:async()=>true,getValue:async()=>route?[route]:[],callMethod:async(name,args)=>{
        calls.push(name);
        if(name==='disconnect'){assert.strictEqual(args.mainConnectionID,12);route=null;observe();return {};}
        assert.strictEqual(name,'connect');assert.deepStrictEqual(args,{sourceID:1046,sinkID:1024});
        route={mainConnectionID:12,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};
        observe();return {amError:'E_OK',mainConnectionID:12};
    }};
    const mp={getValue:async key=>({currentItemTime:clock,playerState:active?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP',currentItemPath:active?[{name:active}]:[],currentItemMetadata:active?[{key:'DESCRIPTION',value:{stringValue:d.live.session.marker}}]:[]})[key],callMethod:async(name,args)=>{
        if(name==='playFile'){
            const f=path.basename(args.path);calls.push(f);
            if(fd!==null)fs.closeSync(fd);active=args.path;fd=fs.openSync(active,'r');
            return {EntError:'OK'};
        }assert.strictEqual(name,'sendButtonEvent');if(args.button==='STOP' && fd!==null){fs.closeSync(fd);fd=null;active=null;}return {EntError:'OK'};
    }};
    d.audio.init=async()=>{d.audio.cc=cc;d.audio.mp=mp;};
    d.spawnFetchUid=()=>{
        child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.exitCode=null;
        child.kill=()=>{child.signalCode='SIGTERM';setImmediate(()=>child.emit('close',null,'SIGTERM'));};
        return child;
    };
    d.spawnYtdec=()=>{d.child={};};d.killYtdec=()=>{d.child=null;};
    d.toYtdec=line=>vclocks.push(line);
    d.emit=ev=>state.push(ev);
    await d.onLine('{"cmd":"feed","which":"live"}');
    const item=state.find(e=>e.ev==='feed').items[0].id;
    if(afterVideo){
        d.cur={id:'VIDEO000001',dir:path.join(d.opts.cacheDir,'VIDEO000001'),gen:d.gen};
        d.head={ms:30000};d.headWait=true;d.fullReady=false;
        d.stoppedAt=10000;d.settle={ms:10000};
        await d.onLine('{"cmd":"stop"}');
    }
    await d.onLine(JSON.stringify({cmd:'play',id:item,quality:360}));
    const s=d.live.session;
    if(afterVideo){
        assert.strictEqual(d.head,null);assert.strictEqual(d.headWait,false);
        assert.strictEqual(d.stoppedAt,null);assert.strictEqual(d.settle,null);
    }
    function data(ev,part,start,end){child.stdout.write(JSON.stringify({ev,part,start,end})+'\n');}
    data('data',0,0,6100);await wait();assert.strictEqual(calls.length,0);
    for(const part of [0,1]){const dir=path.join(s.dir,'w'+part);fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'audio.m4a'),'closed');}
    data('ready',0,0,30000);data('ready',1,30000,60000);
    await until(()=>!s.opening && s.mode==='window');
    async function tick(ms,total=30000){clock={elapsed:ms,total};await d.live.poll(s);}
    await tick(28500);assert.strictEqual(d.state,'preparing');
    await tick(250);await tick(610);assert.strictEqual(d.state,'playing');assert(vclocks.length);
    assert(!calls.includes('index.m3u8'));
    if(checkSwitch){
        const before=d.elapsed;await tick(29999);assert.strictEqual(d.elapsed,before);
        s.lastNative.at-=29500;await tick(29440); d.live.time(s,{elapsed:29850,total:30000});
        d.audio.h.state('PLAYER_STATE_STOP');
        await until(()=>!s.opening && s.part===1);
        assert.strictEqual(calls.filter(x=>/^[0-9a-f]{32}\.m4a$/.test(x)).length,2);
        const n=vclocks.length;await tick(29600);assert.strictEqual(vclocks.length,n);
        await tick(80);await tick(470);assert.strictEqual(d.elapsed,30470);
    }else{
        await tick(1200);await d.onLine('{"cmd":"pause"}');assert.strictEqual(d.state,'paused');
        await d.onLine('{"cmd":"resume"}');assert.strictEqual(d.state,'preparing');
    }
    assert.strictEqual(calls.filter(x=>x==='connect').length,1);
    await d.onLine('{"cmd":"stop"}');await d.close();assert(!fs.existsSync(s.dir));
    if(fd!==null)fs.closeSync(fd);ident.engineHasFile=original;d.rmTree(root);
}
(async()=>{sparseClock();await run(false);await run(true);await run(false,true);await run(true,true);console.log('MediaPlayer40 / 1046 protected AAC: progress, fresh clock, pause, cleanup, two windows and restart after stopped VOD passed');})().catch(e=>{console.error(e);process.exit(1);});
