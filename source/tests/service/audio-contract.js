'use strict';
// Isolated contract trace. Firmware, network, real media and decoder are never connected.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const src = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '../../service');
const {create} = require(path.join(src, 'daemon'));
const {MediaButtons} = require(path.join(src, 'media_buttons'));
const clip = 'local000001';
const tick = () => new Promise(resolve => setImmediate(resolve));
function clean(p) {
    if (fs.lstatSync(p).isDirectory()) {
        fs.readdirSync(p).forEach(n => clean(path.join(p, n))); fs.rmdirSync(p);
    } else fs.unlinkSync(p);
}
function fixture(root, handoff) {
    const events = [];
    const d = create({root:root, wireguardInstalled:false, stopOtherPlayer:handoff,
        backend:()=>{throw new Error('unexpected external call');},
        player:{noSetuid:true,someip:{},log:()=>{},leaseFile:path.join(root,'lease'),audioSeekWaitMs:30}});
    const dir = path.join(root, 'cache', clip);
    fs.mkdirSync(path.dirname(dir)); fs.mkdirSync(dir);
    ['audio.m4a','audio.head.m4a','index.bin','video.h264'].forEach(n=>fs.writeFileSync(path.join(dir,n),'test marker'));
    fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({height:360}));
    d.fetchVideo = () => { throw new Error('unexpected fetch'); };
    d.readyResolve(); d.spawnYtdec=()=>{}; d.emit=()=>{};
    let pos = 0, next = 40, activeFile=null;
    const routes = []; let config = [];
    const mp = {callMethod:async(name,arg)=>{
        events.push(name==='sendButtonEvent'?arg.button:name);
        if (name==='playFile')activeFile=arg.path;
        if (name==='playFile' && d.tickWaiter) setImmediate(()=>d.onTime({elapsed:pos, total:60000}));
        if (name==='setTime') pos=arg.newTimeElapsed;
        return {EntError:'OK'};
    }, getValue:async k=>k==='currentItemMetadata'?[{key:16,value:{stringValue:activeFile}}]:k==='playerState'?'PLAYER_STATE_PLAY':k==='currentItemTime'?{elapsed:pos,total:60000}:config.slice(),
    setValue:async (k,v)=>{config=v.slice();}, subscribe:async()=>{}};
    const cc = {isAvailable:async()=>true,getValue:async()=>routes.slice(),
        callMethod:async(name,arg)=>{
            if(name==='connect'){const id=++next;routes.push({sourceID:1046,sinkID:1024,connectionState:2,mainConnectionID:id});
                events.push('connect');return {amError:'E_OK',mainConnectionID:id};}
            events.push('disconnect:' + arg.mainConnectionID);
            const i=routes.findIndex(x=>x.mainConnectionID===arg.mainConnectionID);
            if(i>=0)routes.splice(i,1);
            return {amError:'E_OK'};
        }};
    d.audio.cc=cc; d.audio.mp=mp; d.opts.routeNotifications=true;
    const button={n:'button',t:'Enum',e:{ITEM_NEXT:1,ITEM_PREV:2}},
        action={n:'action',t:'Enum',e:{PRESS:0,RELEASE:1}};
    const schema={fields:{configureButtonEventForwarding:{getter:{id:1},setter:{id:2},schema:{t:'Array',e:button}}},
        events:{buttonEventForward:{schema:{t:'Struct',e:[button,action]}}}};
    let forwarded=0;
    const buttons=new MediaButtons(mp,schema,()=>{forwarded++;},()=>{});
    d.audio.mediaButtons=buttons;
    return {d,events,routes,buttons,forwarded:()=>forwarded,config:()=>config.slice()};
}

function gate() {
    let entered, resume;
    const waiting = new Promise(r => { entered = r; }), opened = new Promise(r => { resume = r; });
    return {waiting, resume, delay:() => {entered(); return opened;}};
}
async function cancelAt(root, at) {
    const pause = gate();
    const f = fixture(root, at === 'handoff' ? pause.delay : async () => {});
    f.routes.push({sourceID:1046, mainConnectionID:17}, {sourceID:1046, mainConnectionID:18});
    if (at !== 'handoff') {
        const target = at === 'list' ? 'getValue' : 'callMethod';
        const cc = f.d.audio.cc, real = cc[target].bind(cc);
        cc[target] = async (name, arg, timeout) => {
            const result = await real(name, arg, timeout);
            if (name === ({list:'listOfMainConnections',disconnect:'disconnect',connect:'connect'})[at]) await pause.delay();
            return result;
        };
    }
    const start = f.d.play(clip,'640x360',false,0,360,null,null,null,null,null,true);
    await pause.waiting;
    const beforeStop = f.events.length;
    const stop = f.d.onLine('{"cmd":"stop"}');
    pause.resume();
    await Promise.all([start,stop]);
    assert.strictEqual(f.d.state,'idle');
    assert.deepStrictEqual(f.events.slice(beforeStop), at === 'connect' ? ['disconnect:41'] : []);
    if (at === 'handoff' || at === 'list') assert.deepStrictEqual(f.routes.map(r=>r.mainConnectionID),[17,18]);
    if (at === 'connect') assert.deepStrictEqual(f.routes.map(r=>r.mainConnectionID),[17,18]);
    console.log(at + ': after cancellation: '+JSON.stringify(f.events.slice(beforeStop)));
}
async function delayedClose(root,refused){
    const f=fixture(root,async()=>{}),d=f.d;
    let disconnects=0, collisions=0, requests=0, removeAt=0;
    const cc=d.audio.cc, call=cc.callMethod;
    const get=d.audio.mp.getValue;
    d.audio.mp.getValue=async k=>k==='currentItemMetadata'?
        [{key:16,value:{stringValue:path.join(root,'cache',clip,'audio.m4a')}}]:get(k);

    cc.getValue=async()=>{
        if(removeAt && Date.now()+150>=removeAt)f.routes[0].connectionState='CS_DISCONNECTED';
        if(removeAt && Date.now()>=removeAt){
            f.routes.splice(0,1);removeAt=0;
        }
        return f.routes.slice();
    };
    cc.callMethod=async(name,args)=>{
        if(name==='connect'){
            requests++;
            if(f.routes.length){collisions++;return {amError:'E_ALREADY_EXISTS',mainConnectionID:f.routes[0].mainConnectionID};}
            const reply=await call(name,args);
            Object.assign(f.routes[0],{sinkID:1024,connectionState:'CS_CONNECTED'});
            return reply;
        }
        disconnects++;
        if(refused && disconnects===1)return {amError:'E_ABORTED'};
        if(!removeAt)removeAt=Date.now()+200;
        f.routes[0].connectionState='CS_DISCONNECTING';
        return {amError:'E_OK'};
    };
    await d.play(clip,'640x360',false,0,360);
    d.onTime({elapsed:2000,total:60000});d.head={ms:10000};d.fullReady=false;
    await d.onFullAudio();
    assert.strictEqual(d.state,'playing','delayed disconnect caused '+d.state);
    // A retained DISCONNECTED row may receive one native connect. A collision grants no ID.
    assert(collisions<=1);assert.strictEqual(disconnects,refused?2:1);assert.strictEqual(requests,2+collisions);
    assert.strictEqual(d.audio.connId,42);
    assert.strictEqual(d.opts.audioRetirements.size,0);
    console.log('delayed disconnect during head/full: same clip resumed after native grant, no foreign disconnect');
}
async function priorSession(root,own){
    const f=fixture(root,async()=>{}),d=f.d;
    const file=path.join(root,'cache',own==='deleted'?'pruned00001':clip,'audio.m4a');
    const live='live-aB3xY5/w12/audio.m4a';
    const name=own==='live'?path.join(root,'cache',live):own?file:path.join(root,'cache-other',live);
    f.routes.push({sourceID:1046,sinkID:1024,connectionState:2,mainConnectionID:40});
    const read=d.audio.mp.getValue;
    d.audio.mp.getValue=async key=>key==='currentItemMetadata'?[{key:16,value:{stringValue:name}}]:read(key);
    await d.play(clip,'640x360',false,0,360,null,null,null,null,null,true);
    assert.strictEqual(d.state,own?'playing':'error');
    assert.strictEqual(f.events.includes('disconnect:40'),!!own);
    assert.strictEqual(f.events.includes('connect'),!!own);
    console.log(own?'old VK cache file proved before orphan cleanup':'unidentified old route preserved');
}
async function managedRecovery(root) {
    const f=fixture(root,async()=>{}), d=f.d;
    await d.play(clip,'640x360',false,0,360);
    d.onTime({elapsed:2000,total:60000});
    const a=d.audio, manager=d.backgroundButtons, id=a.connId;
    let selected='VK', nativeFile=path.join(d.cur.dir,'audio.head.m4a');
    a.activeFile=nativeFile; a.backgroundSource=selected; a.backgroundManager=manager;
    Object.assign(f.routes[0],{sinkID:1024,connectionState:2});
    manager.selected=async()=>({id:selected,revision:manager.revision});
    const read=a.mp.getValue, call=a.mp.callMethod;
    a.mp.getValue=async key=>{
        if(key==='currentItemMetadata')return [{key:16,value:{stringValue:nativeFile}}];
        if(key==='playerState')return 'PLAYER_STATE_STOP';
        return read(key);
    };
    a.mp.callMethod=async(name,args)=>{
        if(name==='playFile')nativeFile=args.path;
        return call(name,args);
    };
    f.events.length=0;
    d.head={ms:10000}; d.fullReady=false;
    await d.onFullAudio();
    assert.strictEqual(nativeFile,path.join(d.cur.dir,'audio.m4a'));
    await d.replayAt('buffer');
    assert.strictEqual(a.backgroundManager,manager);
    assert.strictEqual(a.connId,id);
    assert.strictEqual(f.events.filter(e=>e==='playFile').length,2);
    selected='other'; nativeFile='/other.m4a';
    await d.replayAt('buffer');
    assert.strictEqual(d.state,'error');
    assert.strictEqual(f.events.filter(e=>e==='playFile').length,2);
    assert.deepStrictEqual(f.events.filter(e=>/^(connect|disconnect)/.test(e)),[]);
    console.log('managed head/full and buffer recovery retain the connection; another source blocks replay');
}
async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'vk-contract-'));
    try {
        await delayedClose(path.join(root,'delayed'));
        await delayedClose(path.join(root,'refused'),true);
        await priorSession(path.join(root,'owned-orphan'),true);
        await priorSession(path.join(root,'foreign-route'),false);
        await priorSession(path.join(root,'pruned-file'),'deleted');
        await priorSession(path.join(root,'live-window'),'live');
        await managedRecovery(path.join(root,'managed'));
        const f = fixture(path.join(root,'resume'),async()=>{});
        await f.buttons.attach();
        await f.d.play(clip,'640x360',false,0,360);
        const press = button => {
            f.buttons.receive({button,action:'PRESS'}); f.buttons.receive({button,action:'RELEASE'});
        };
        async function checkForwarding() {
            await tick(); await f.d.audio.buttonSetup;
            assert.deepStrictEqual(f.config(),['ITEM_NEXT','ITEM_PREV']);
            const before = f.forwarded();
            press('ITEM_NEXT'); press('ITEM_PREV');
            assert.strictEqual(f.forwarded(),before+2);
        }
        await checkForwarding();
        f.d.onTime({elapsed:2000,total:60000});
        await f.d.pause(); await f.d.resume(); await checkForwarding();
        f.d.head={ms:10000}; f.d.fullReady=false;
        await f.d.onFullAudio(); await checkForwarding();
        f.d.fetcher={}; f.d.videoOn=true; f.d.fetchedMs=2100;
        f.d.checkBuffering(); assert(f.d.streamWait);
        f.d.fetchedMs=60000; f.d.checkBuffering();
        for(let i=0;i<100 && f.d.streamWait;i++) await new Promise(r=>setTimeout(r,5));
        assert.strictEqual(f.d.streamWait,null); await checkForwarding();
        f.d.fetcher=null;
        const stale=f.buttons.active;
        await f.d.onLine('{"cmd":"stop"}');
        assert.strictEqual(stale.current(),false); assert.deepStrictEqual(f.config(),[]);
        const before=f.forwarded(); press('ITEM_NEXT'); assert.strictEqual(f.forwarded(),before);
        console.log('buttons: initial, pause/resume, head/full, buffer recovery; both keys active; stale guard inactive after stop');
        for (const at of ['handoff','list','connect']) await cancelAt(path.join(root,at), at);
        for (const data of [{height:720},{}]) {
            const folder = path.join(root,'cap'+(data.height || 'missing'));
            const cache = fixture(folder,async()=>{});
            const meta = path.join(folder,'cache',clip,'meta.json');
            fs.writeFileSync(meta,JSON.stringify(data));
            let fetched=0; cache.d.fetchVideo=async()=>{fetched++; return null;};
            await cache.d.play(clip,'640x360',false,0,360);
            assert.strictEqual(fetched,1);
            await cache.d.stop('idle');
        }
        console.log('cache: old entries without height and entries above the active cap are re-fetched');
        const fresh = fixture(path.join(root,'new-clock'),async()=>{}).d;
        await fresh.play(clip,'640x360',false,0,360);
        fresh.onPlayerState('PLAYER_STATE_PLAY');
        fresh.onPlayerState('PLAYER_STATE_STOP');
        assert.strictEqual(fresh.state,'playing');
        fresh.onTime({elapsed:59800,total:60000});
        fresh.onPlayerState('PLAYER_STATE_STOP');
        await tick();
        assert.strictEqual(fresh.state,'ended');
        console.log('stale untagged STOP before the first clock ignored; genuine EOF still recognised');
    } finally { clean(root); }
}
main().catch(e=>{console.error(e.stack);process.exitCode=1;});
