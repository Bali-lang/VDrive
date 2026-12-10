'use strict';
const assert=require('assert'),path=require('path'),fs=require('fs');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const idle=require(path.join(service,'idle_route'));
const realNow=Date.now;
async function fixture(mode){
    const s=model.model(service,engine,'own');
    s.opts.closeBorrowedOwned=true;s.opts.idleSession={confirmed:false,foreground:()=>s.current};
    let offset=0;Date.now=()=>realNow()+offset;
    const get=s.a.cc.getValue,rpc=s.a.cc.callMethod,mp=s.a.mp.callMethod;
    const radio=s.rows[0];let retired=false;
    s.a.cc.getValue=async k=>{offset+=s.routeTick||100;return get(k);};
    s.a.cc.callMethod=async(k,q)=>{
        const r=await rpc(k,q);
        if(k==='disconnect'){
            if(s.onDisconnect)await s.onDisconnect();
            if(!s.keepRoute){retired=true;await engine.open(null);s.state='PLAYER_STATE_STOP';s.publish([radio]);}
            return r;
        }
        if(k==='connect' && retired){s.publish([radio,model.row(3,'CS_CONNECTED')]);return {amError:'E_OK',mainConnectionID:3};}
        return r;
    };
    s.a.mp.callMethod=async(k,q)=>{
        if(k==='sendButtonEvent' && q.button==='STOP'){
            s.calls.push({k,button:q.button});s.state=mode==='pause'?'PLAYER_STATE_PAUSE':'PLAYER_STATE_STOP';
            if(mode!=='pause')await engine.open(null);
            if(mode==='empty'){s.path=[];s.meta=[];s.time={elapsed:0,total:0};}
            return {EntError:'OK'};
        }
        return mp(k,q);
    };
    await s.a.play(s.first,()=>s.current);s.time={elapsed:158095,total:306490};
    s.onRead=async k=>{if(k==='currentItemTime')offset+=600;};
    s.onRequest=async file=>{
        // A stopped/paused old transport ACKs but does not open another file.
        if(!retired)return {EntError:'OK'};
        await s.playing(file);return {EntError:'OK'};
    };
    return {s,before:s.calls.length,oldFile:s.a.activeFile,oldOpened:s.a.opened,retired:()=>retired};
}
function calls(f){return f.s.calls.slice(f.before).map(x=>x.button||x.k);}
async function run(name,mode,fn){
    const f=await fixture(mode);
    try{await fn(f);console.log('PASS '+name);}
    finally{Date.now=realNow;await f.s.dispose();}
}
async function legacy(f){
    const s=f.s;
    await s.a.mp.callMethod('sendButtonEvent',{button:'STOP',action:'PRESS'});
    if(fs.existsSync(f.oldFile))fs.unlinkSync(f.oldFile);
    s.a.connId=null;s.a.activeFile=null;s.a.requestedFile=null;s.a.grant=null;s.opts.nativeGrant.revoked=true;
    const focus={confirmed:false,foreground:()=>s.current,primary:()=>s.current,sameFocus:()=>s.current,
        askFocus:async()=> 'unavailable'};
    s.opts.idleSession=focus;return focus;
}
(async()=>{
    await engine.ready;
    if(!process.env.BASELINE_REPRO){
        const os=require('os'),cp=require('child_process'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'vk-lifecycle-daemon-'));
        const d=require(path.join(service,'daemon')).create({root:dir,wireguardInstalled:false,backend:async()=>[],
            player:{noSetuid:true,log(){}}});
        try{assert.strictEqual(d.opts.closeBorrowedOwned,true);console.log('PASS actual provider daemon enables owned borrowed teardown');}
        finally{await d.close();cp.execFileSync('rm',['-rf','--',dir]);}
    }
    await run('played borrowed file: normal exit retires its route and next clip opens on a fresh ID','stop',async f=>{
        await f.s.a.release();if(f.s.opts.borrowClosing)await f.s.opts.borrowClosing;
        await f.s.a.play(f.s.full,()=>f.s.current);
        assert.deepStrictEqual(calls(f),['STOP','disconnect','connect','playFile']);
        assert.strictEqual(f.s.a.connId,3);assert.strictEqual(f.s.state,'PLAYER_STATE_PLAY');
    });
    if(process.env.BASELINE_REPRO)return;
    await run('STOP represented by stable PAUSE also retires on full teardown','pause',async f=>{
        await f.s.a.release();if(f.s.opts.borrowClosing)await f.s.opts.borrowClosing;
        assert.deepStrictEqual(calls(f),['STOP','disconnect']);assert(f.retired());
    });
    await run('a normal STOP clearing the file and clock still retires the confirmed player','empty',async f=>{
        await f.s.a.release();if(f.s.opts.borrowClosing)await f.s.opts.borrowClosing;
        assert.deepStrictEqual(calls(f),['STOP','disconnect']);assert(f.retired());
    });
    await run('foreign path replacing the file prevents STOP and disconnect','stop',async f=>{
        f.s.path=[{name:'/foreign/music.m4a'}];
        await f.s.a.release();if(f.s.opts.borrowClosing)await f.s.opts.borrowClosing;
        assert.deepStrictEqual(calls(f),[]);
    });
    await run('grant replacement before teardown prevents all native controls','stop',async f=>{
        f.s.opts.nativeGrant={id:99,seen:true,revoked:false};
        await f.s.a.release();if(f.s.opts.borrowClosing)await f.s.opts.borrowClosing;
        assert.deepStrictEqual(calls(f),[]);
    });
    await run('acknowledged disconnect remains quarantined when the row never retires','stop',async f=>{
        f.s.keepRoute=true;f.s.routeTick=1000;
        await f.s.a.release();if(f.s.opts.borrowClosing)await f.s.opts.borrowClosing;
        assert.deepStrictEqual(calls(f),['STOP','disconnect']);assert(f.s.opts.drainingAudio.persistent);
        f.s.routeTick=4000;
        await assert.rejects(()=>f.s.a.play(f.s.full,()=>true),/маршрут BMW ещё занят/);
        assert.deepStrictEqual(calls(f),['STOP','disconnect']);
    });
    await run('explicit fresh source recovers a same-boot private stale STOP after a failed open','stop',async f=>{
        await legacy(f);const before=f.s.calls.length;
        await f.s.a.play(f.s.full,()=>f.s.current);
        assert.deepStrictEqual(f.s.calls.slice(before).map(x=>x.button||x.k),['disconnect','connect','playFile']);
        assert.strictEqual(f.s.a.connId,3);assert.strictEqual(f.s.state,'PLAYER_STATE_PLAY');
    });
    await run('TV window ends during foreground video preparation on the retained route','stop',async f=>{
        const s=f.s,opts=s.opts,client={},focus={foreground:()=>true};
        const Buttons=require(path.join(service,'background_buttons')).BackgroundButtons;
        const b=new Buttons({opts,client,audioMarker:()=>null});opts.idleSession=focus;
        const h=Object.assign(b.handle(s.a),{foreground:true,foregroundSwitch:true,viewEpoch:0,
            sourceRevision:b.revision,routeRevision:opts.routeRevision,choiceFocus:focus});
        h.grant.lastPlayingFile=h.file;
        h.oldLive={playedWindow:{grant:h.grant,id:h.id,file:h.file,total:27349,
            routeRevision:opts.routeRevision,sourceRevision:b.revision}};
        b.transfer=h;s.state='PLAYER_STATE_STOP';s.time={elapsed:27349,total:27349};
        assert.strictEqual(await b.beforeSkip(h,()=>true),'foreground');
        await engine.open(s.full,'other');
        assert(!await b.beforeSkip(h,()=>true));await engine.open(null,'other');
        opts.idleSession={};assert(!await b.beforeSkip(h,()=>true));
    });
    await run('foreground video retires a marked private TV file paused at exact EOF','pause',async f=>{
        const s=f.s;
        fs.appendFileSync(f.oldFile,'VK-Ride-'+'a'.repeat(32));
        const focus={foreground:()=>true,primary:()=>true,sameFocus:()=>true,askFocus:async()=> 'selected'};
        s.opts.idleSession=focus;s.a.connId=null;s.a.activeFile=null;s.a.grant=null;s.opts.nativeGrant=null;
        fs.unlinkSync(path.join(s.opts.stateDir,'borrowed-audio-route.json'));
        s.state='PLAYER_STATE_PAUSE';s.time={elapsed:33450,total:33450};s.meta=[];
        const snap=await idle.snapshot(s.a);
        assert(idle.completedPin(s.opts,snap,2));
        assert(!idle.completedPin(s.opts,Object.assign({},snap,{time:{elapsed:33449,total:33450}}),2));
        await engine.open(s.full,'other');assert(!idle.completedPin(s.opts,snap,2));await engine.open(null,'other');
        await s.a.play(s.full,()=>s.current);
        assert.deepStrictEqual(calls(f),['disconnect','connect','playFile']);
        assert.strictEqual(s.state,'PLAYER_STATE_PLAY');
    });
    await run('inactive private recovery never closes a playing or paused source','stop',async f=>{
        const focus=await legacy(f);const before=f.s.calls.length;
        focus.selection='unavailable';
        for(const state of ['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE']){
            f.s.state=state;
            assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        }
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('inactive recovery rejects an unrecorded or foreign decoder','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;
        fs.unlinkSync(path.join(f.s.opts.stateDir,'borrowed-audio-route.json'));
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('a live foreign FD vetoes recovery despite the old private STOP pathname','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;
        await engine.open(f.s.full);
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('a foreign STOP pathname cannot be recovered through a same-boot record','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;
        f.s.path=[{name:'/foreign/file.m4a'}];
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('an ambiguous connection ID cannot be recovered','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;
        f.s.publish(f.s.rows.concat([model.row(2,'CS_CONNECTED')]));
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('a writable private cache directory cannot authorize recovery','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;
        fs.chmodSync(path.dirname(f.oldFile),0o777);
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('cancel during the recovery snapshot sends no disconnect','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;
        f.s.onRead=async k=>{if(k==='currentItemTime')f.s.current=false;};
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>f.s.current,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('grant replacement during recovery cannot dispatch disconnect','stop',async f=>{
        const focus=await legacy(f);focus.selection='unavailable';const before=f.s.calls.length;let n=0;
        f.s.onRead=async k=>{if(k==='currentItemTime' && ++n===2)f.s.opts.nativeGrant={id:99};};
        assert.strictEqual(await idle.recoverPrivate(f.s.a,2,()=>true,focus),false);
        assert.strictEqual(f.s.calls.length,before);
    });
    await run('cancellation after the close ACK cannot launch the next file','stop',async f=>{
        await legacy(f);const before=f.s.calls.length;
        f.s.onDisconnect=async()=>{f.s.current=false;};
        await f.s.a.play(f.s.full,()=>f.s.current);
        assert.deepStrictEqual(f.s.calls.slice(before).map(x=>x.button||x.k),['disconnect']);
    });
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
