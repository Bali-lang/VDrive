'use strict';
// Captured 0.5.49 STOP/old-path timeout + the upstream decoder lifecycle.
// Production Audio/release/seek code and a real local mediaengine FD are used;
// SOME/IP behavior is modeled, not an on-car playback test.
const assert=require('assert'),path=require('path'),fs=require('fs');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const idle=require(path.join(service,'idle_route')),restart=require(path.join(service,'seek_restart'));
const diag=require(path.join(service,'seek_diagnostics'));
const realNow=Date.now;
async function fixture(){
    const s=model.model(service,engine,'own');
    try{
        s.opts.idleSession={confirmed:false,foreground:()=>s.current};
        await s.a.play(s.first,()=>s.current);
        s.time={elapsed:3307,total:333093};
        s.meta=[{key:'TITLE',value:{stringValue:'video'}}];
        const g=s.a.grant,previous={file:s.a.activeFile,opened:s.a.opened,marker:s.a.activeMarker};
        g.last.total=333093;
        const native=s.a.mp.callMethod;
        s.a.mp.callMethod=async(k,q)=>{
            if(k==='sendButtonEvent' && q.button==='STOP'){
                s.calls.push({k,button:q.button});await engine.open(null);
                s.state='PLAYER_STATE_STOP';return {EntError:'OK'};
            }
            if(k==='setTime'){
                s.calls.push({k,ms:q.newTimeElapsed});s.time={elapsed:q.newTimeElapsed,total:188075};return {EntError:'OK'};
            }
            return native(k,q);
        };
        await s.a.release();if(s.opts.borrowClosing)await s.opts.borrowClosing;
        assert.strictEqual(g.closed,true);assert.strictEqual(s.state,'PLAYER_STATE_STOP');
        assert.strictEqual(s.path[0].name,previous.file);
        const before=s.calls.length,restore={ms:148349,seekRestart:{current:()=>s.current,previous}};
        const c={id:'AAAAAAAAAAA',audioOrigin:145018,videoOrigin:144080,windowTarget:148349,
            seekRestart:restore,durationMs:333093};
        const d={audio:s.a,cur:c,gen:5,restart:restore,opts:s.opts,videoOn:false,log(){}};
        let offset=0;Date.now=()=>realNow()+offset;
        s.onRead=async k=>{
            if(k==='currentItemTime'){
                offset+=600;
                if(s.state==='PLAYER_STATE_PLAY')s.time={elapsed:s.time.elapsed+100,total:s.time.total};
            }
        };
        let disconnects=0,ready=false,drainReads=0,newReads=0,connectIssued=false;
        const radio=s.rows[0],get=s.a.cc.getValue;
        s.a.cc.getValue=async k=>{
            offset+=s.routeTick || 100;
            if(disconnects && !ready){
                drainReads++;
                if(!s.neverDrain && drainReads>=3){ready=true;s.publish([radio]);}
                if(s.afterDisconnectRead)await s.afterDisconnectRead(drainReads);
            }
            if(connectIssued && ++newReads>=3)s.publish([radio,model.row(3,'CS_CONNECTED')]);
            return get(k);
        };
        s.a.cc.callMethod=async(k,q)=>{
            s.calls.push({k,id:q.mainConnectionID});
            if(k==='disconnect'){
                assert(s.opts.drainingAudio,'quarantine must be published before disconnect');
                assert.strictEqual(q.mainConnectionID,2);disconnects++;
                if(s.onDisconnect)await s.onDisconnect();
                return {amError:s.disconnectReply || 'E_OK'};
            }
            assert.strictEqual(k,'connect');
            if(ready){connectIssued=true;s.publish([radio,model.row(3,'CS_CONNECTING')]);return {amError:'E_OK',mainConnectionID:3};}
            return {amError:'E_ALREADY_EXISTS',mainConnectionID:2};
        };
        s.onRequest=async file=>{
            if(!ready)return {EntError:'OK'}; // the observed stopped decoder ignores this acknowledged open
            assert(connectIssued && newReads>=3,'new file cannot open before a fresh ready route');
            await s.playing(file);s.time={elapsed:0,total:188075};return {EntError:'OK'};
        };
        s.a.seekStartup={current:()=>s.current,previous};
        return {s,d,g,previous,restore,before,disconnects:()=>disconnects,advance:ms=>{offset+=ms;}};
    }catch(e){Date.now=realNow;await s.dispose();throw e;}
}
function calls(f){return f.s.calls.slice(f.before).map(r=>r.button||r.k);}
async function run(name,test){
    const f=await fixture();
    try{await test(f);console.log('PASS '+name);}
    finally{Date.now=realNow;await f.s.dispose();}
}
(async()=>{
    await engine.ready;
    await run('observed STOP 3307/333093: retire own stopped route, fresh ready ID, exact new file and seek',async f=>{
        try{await restart.open(f.d,f.s.full,5,f.restore);}
        catch(e){if(process.env.BASELINE_REPRO)console.error('BASELINE',JSON.stringify(diag.issue(f.restore.seekProgress,e.message)));throw e;}
        assert.deepStrictEqual(calls(f),['disconnect','connect','playFile','setTime']);
        assert.strictEqual(f.s.a.connId,3);assert(f.s.a.grant && !f.s.a.grant.borrowed);
        assert.strictEqual(f.restore.positionConfirmed.target,148349);
        assert(f.d.elapsed>=148349 && f.d.elapsed<=149349);
        assert.strictEqual(f.restore.seekProgress.phase,'confirmed');
        assert.strictEqual(f.disconnects(),1);
    });
    if(process.env.BASELINE_REPRO)return;
    await run('ordinary starts never renew a borrowed connection',async f=>{
        f.s.a.seekStartup=null;
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>true),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('seek reset requires the captured prior file and physical stamp',async f=>{
        f.s.a.seekStartup.previous=Object.assign({},f.previous,{opened:Object.assign({},f.previous.opened,{ino:123456789})});
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>true),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('no locally acknowledged STOP/FD receipt means no disconnect',async f=>{
        f.g.closedReceipt=null;
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>true),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('an unrelated retained path cannot authorize reset',async f=>{
        f.s.path=[{name:'/foreign/file.m4a'}];
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>true),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('a foreign engine FD vetoes reset despite the old reported path',async f=>{
        await engine.open(f.s.full);
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>true),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('a revoked grant cannot authorize reset',async f=>{
        f.g.revoked=true;
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>true),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('cancel while reading the first stopped snapshot sends no command',async f=>{
        const read=f.s.onRead;
        f.s.onRead=async k=>{await read(k);if(k==='currentItemTime')f.s.current=false;};
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>f.s.current),false);assert.deepStrictEqual(calls(f),[]);
    });
    await run('cancellation at the final dispatch boundary sends no disconnect',async f=>{
        f.s.a.seekStartup.onRoute=()=>{f.s.current=false;};
        assert.strictEqual(await idle.resetSeekRoute(f.s.a,2,()=>f.s.current),false);
        assert.deepStrictEqual(calls(f),[]);assert.strictEqual(f.s.opts.drainingAudio,null);
    });
    await run('cancellation after disconnect ACK cannot reconnect or open a new file',async f=>{
        f.s.onDisconnect=async()=>{f.s.current=false;};
        await assert.rejects(()=>restart.open(f.d,f.s.full,5,f.restore),/отменена/);
        assert.deepStrictEqual(calls(f),['disconnect']);assert(f.s.opts.drainingAudio);
    });
    await run('a disconnect refusal is S_RESET and never retries the route',async f=>{
        f.s.disconnectReply='E_NOT_POSSIBLE';
        let error;try{await restart.open(f.d,f.s.full,5,f.restore);}catch(e){error=e;}
        assert(error && error.seekRouteNotReady);
        assert.strictEqual(diag.issue(f.restore.seekProgress,error.message).code,'S_RESET');
        assert.deepStrictEqual(calls(f),['disconnect']);
    });
    await run('DISCONNECTING notifications preserve passive verification and S_RESET deadline',async f=>{
        f.s.neverDrain=true;
        f.s.afterDisconnectRead=async n=>{if(n===1)f.s.publish([f.s.rows[0],model.row(2,'CS_DISCONNECTING')]);};
        let error;try{await restart.open(f.d,f.s.full,5,f.restore);}catch(e){error=e;}
        assert(error && error.seekRouteNotReady);
        assert.strictEqual(f.restore.seekProgress.result,'retire-timeout');
        assert.strictEqual(diag.issue(f.restore.seekProgress,error.message).code,'S_RESET');
        assert.deepStrictEqual(calls(f),['disconnect']);
    });
    await run('an acknowledged route that never disappears has a bounded passive drain',async f=>{
        f.s.neverDrain=true;
        let error;try{await restart.open(f.d,f.s.full,5,f.restore);}catch(e){error=e;}
        assert(error && error.seekRouteNotReady);
        assert.strictEqual(diag.issue(f.restore.seekProgress,error.message).code,'S_RESET');
        assert.deepStrictEqual(calls(f),['disconnect']);
    });
    await run('reuse of the outgoing ID by another source cannot earn another native command',async f=>{
        f.s.afterDisconnectRead=async n=>{if(n===1)f.s.publish([f.s.rows[0],Object.assign(model.row(2,'CS_CONNECTED'),{sourceID:999})]);};
        await assert.rejects(()=>restart.open(f.d,f.s.full,5,f.restore),/закрытие/);
        assert.deepStrictEqual(calls(f),['disconnect']);
    });
    await run('grant replacement during the final retirement read cannot reconnect',async f=>{
        f.s.afterDisconnectRead=async n=>{if(n===3)f.s.opts.nativeGrant={id:99,seen:true,revoked:false};};
        await assert.rejects(()=>restart.open(f.d,f.s.full,5,f.restore),/закрытие/);
        assert.deepStrictEqual(calls(f),['disconnect']);
    });
    await run('elapsed drain deadline cannot authorize borrowing a still-retiring ID',async f=>{
        f.s.neverDrain=true;
        await assert.rejects(()=>restart.open(f.d,f.s.full,5,f.restore),/закрытие/);
        f.advance(20000);f.s.routeTick=4000;
        let error;try{await restart.open(f.d,f.s.full,5,f.restore);}catch(e){error=e;}
        assert(error && error.seekRouteNotReady);
        assert.strictEqual(diag.issue(f.restore.seekProgress,error.message).code,'S_RESET');
        assert.deepStrictEqual(calls(f),['disconnect']);
    });
    await run('after a timeout only observed disappearance permits a later fresh connection',async f=>{
        f.s.neverDrain=true;
        await assert.rejects(()=>restart.open(f.d,f.s.full,5,f.restore),/закрытие/);
        f.advance(20000);f.s.neverDrain=false;
        await restart.open(f.d,f.s.full,5,f.restore);
        assert.deepStrictEqual(calls(f),['disconnect','connect','playFile','setTime']);
        assert.strictEqual(f.restore.positionConfirmed.target,148349);
        assert.strictEqual(f.disconnects(),1);
    });
    await run('borrowed file timeout reports its snapshots and S_FD, never false S_CANCEL',async f=>{
        f.g.closedReceipt=null; // deliberately withhold reset authorization
        let error;try{await restart.open(f.d,f.s.full,5,f.restore);}catch(e){error=e;}
        assert(error && error.seekOpenFailed);
        const p=f.restore.seekProgress;
        assert.strictEqual(diag.issue(p,error.message).code,'S_FD');
        assert.strictEqual(p.result,'timeout');assert.strictEqual(p.state,'PLAYER_STATE_STOP');
        assert.strictEqual(p.previousFileVisible,true);assert.strictEqual(p.descriptorVisible,false);
        assert.strictEqual(p.continuity.requestCurrent,true);assert.strictEqual(p.routeConfirmed,true);
        assert.deepStrictEqual(calls(f),['connect','playFile']);
    });
    await run('native rejection of a borrowed seek open is S_OPEN',async f=>{
        f.g.closedReceipt=null;f.s.onRequest=async()=>({EntError:'ITEM_UNPLAYABLE'});
        let error;try{await restart.open(f.d,f.s.full,5,f.restore);}catch(e){error=e;}
        assert(error && error.seekOpenFailed);
        assert.strictEqual(diag.issue(f.restore.seekProgress,error.message).code,'S_OPEN');
        assert.deepStrictEqual(calls(f),['connect','playFile']);
    });
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
