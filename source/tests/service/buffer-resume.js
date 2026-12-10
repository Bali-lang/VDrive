'use strict';
// Exercise production hold/STOP/open/PLAY/position with a real Linux FD named
// mediaengine. Native replies are modeled from the 0.5.48 MGU trace; this is
// a regression test, not an assertion of an on-car playback test.
const assert=require('assert'),path=require('path'),fs=require('fs');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const Buttons=require(path.join(service,'background_buttons')).BackgroundButtons;
const ident=require(path.join(service,'audio_identity'));
const idle=require(path.join(service,'idle_route'));
const confirmSeek=require(path.join(service,'audio_position')).confirmSeek;
const realNow=Date.now;

async function fixture(kind){
    const s=model.model(service,engine,'own');
    try{
        if(kind==='own'){
            s.publish(s.rows.filter(r=>r.sinkID!==1024));
            const cc=s.a.cc.callMethod;
            s.a.cc.callMethod=async(k,q)=>{
                const r=await cc(k,q);
                if(k==='connect')s.publish(model.snapshotRows());
                return r;
            };
        }else s.opts.idleSession={confirmed:false,foreground:()=>true};
        await s.a.play(s.full,()=>s.current);
        const pin=s.a.activeFile;
        s.a.grant.lastPlayingFile=pin;
        s.time={elapsed:2724,total:711270};
        // The real car supplied title/artist but no FILE_NAME. Its full path
        // and its still-open physical inode are the identity witnesses.
        s.meta=[{key:'TITLE',value:{stringValue:'video'}}];
        const c={id:'AAAAAAAAAAA',gen:2,dir:path.dirname(s.full),audioOrigin:0};
        const d={opts:s.opts,audio:s.a,client:{},cur:c,gen:2,fullReady:true,
            state:'playing',log(){},audioMarker:()=>null};
        const b=new Buttons(d);
        b.selected=async()=>({id:'VK',revision:b.revision});
        const rpc=s.a.mp.callMethod.bind(s.a.mp);
        s.a.mp.callMethod=async(k,q)=>{
            if(k==='sendButtonEvent' && q.button==='STOP'){
                s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PAUSE';return {EntError:'OK'};
            }
            if(k==='sendButtonEvent' && q.button==='PLAY'){
                s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PLAY';return {EntError:'OK'};
            }
            if(k==='setTime'){
                s.calls.push({k,ms:q.newTimeElapsed});s.time={elapsed:q.newTimeElapsed,total:711270};return {EntError:'OK'};
            }
            return rpc(k,q);
        };
        const h=await b.holdCurrent(c,pin);
        assert(h,'the preceding file must first be authorized by production proof');
        assert(await b.stopHeld(h,()=>s.current),'STOP must be acknowledged and observed');
        assert(h.stoppedByUs && h.stopObserved);
        const before=s.calls.length;
        // BMW acknowledges playFile, retaining the old full-file path and PAUSE.
        // A new hardlink points to this same inode but does not become visible.
        s.onRequest=async()=>({EntError:'OK'});
        let now=realNow();Date.now=()=>now;
        s.onRead=async k=>{
            if(k==='currentItemTime'){
                now+=650;
                if(s.state==='PLAYER_STATE_PLAY' && !s.freeze)
                    s.time={elapsed:s.time.elapsed+100,total:s.time.total};
            }
        };
        return {s,d,b,h,pin,before};
    }catch(e){Date.now=realNow;await s.dispose();throw e;}
}
async function run(name,kind,test){
    const f=await fixture(kind);
    try{await test(f);console.log('PASS '+name);}
    finally{Date.now=realNow;await f.s.dispose();}
}
function actions(f){return f.s.calls.slice(f.before).map(r=>r.button||r.k);}
async function succeeds(f,initial){
    if(initial!==undefined)f.s.time.elapsed=initial;
    await f.b.open(f.h,f.s.a,f.s.full,()=>f.s.current);
    assert.strictEqual(f.s.a.activeFile,f.pin,'a proved full file keeps its exact decoder pathname');
    assert.strictEqual(f.h.startup.reuseStoppedFile,true);
    assert.strictEqual(f.h.startup.phase,'confirmed');
    assert.deepStrictEqual(actions(f),['playFile','PLAY']);
    const sent=f.s.calls.slice(f.before).find(r=>r.k==='playFile');
    assert.strictEqual(sent.path,f.pin);
    assert(ident.engineHasFile(f.pin,f.s.a.opened));
    const p=await confirmSeek(f.s.a,404929,()=>f.s.current,
        {audioSeekAttempts:1,audioSeekWaitMs:100,audioSeekPollMs:5},()=>{});
    assert(p && p.elapsed>=404929 && p.elapsed<406429,'the actual production setTime/readback must reach the requested position');
    assert.strictEqual(actions(f).filter(k=>k==='setTime').length,1);
    assert.strictEqual(f.b.transfer,null);
}
(async()=>{
    await engine.ready;
    await run('observed PAUSE 2724/711270: exact pin, guarded PLAY, verified 404929 seek','borrowed',f=>succeeds(f));
    if(process.env.BASELINE_REPRO)return;
    await run('retained own route and nonzero six-minute native clock','own',f=>succeeds(f,360000));
    await run('screen resume leaves the stopped route and requests a fresh positioned open','own',async f=>{
        const d=f.d;
        for(const key of ['isBuffering','checkBuffering','onTime','hold','seek','pause','resume',
            'stop','setVideo','onFullAudio','toYtdec'])d[key]=()=>{};
        d.failPlayback=async message=>{throw Error(message);};
        d.backgroundButtons=f.b;d.stoppedAt=36472;d.elapsed=36472;
        let restarted=false;
        d.play=async(id,rect,fill,target,quality,skip,restore)=>{
            assert.strictEqual(id,d.cur.id);assert.strictEqual(target,36472);
            assert.strictEqual(restore.ms,target);assert.strictEqual(restore.seekRestart.previous.file,f.pin);
            assert(restore.seekRestart.current());
            f.b.viewHidden=true;assert(!restore.seekRestart.current());
            restarted=true;
        };
        require(path.join(service,'buffering')).install(d);
        await d.replayAt('resume');
        assert(restarted);assert.deepStrictEqual(actions(f),[]);
    });
    await run('screen resume retries an acknowledged PLAY that left BMW paused','own',async f=>{
        const call=f.s.a.mp.callMethod.bind(f.s.a.mp);
        let plays=0;
        f.s.a.mp.callMethod=async(k,args)=>{
            const reply=await call(k,args);
            if(k==='sendButtonEvent' && args.button==='PLAY' && ++plays===1)f.s.state='PLAYER_STATE_PAUSE';
            return reply;
        };
        await f.b.open(f.h,f.s.a,f.s.full,()=>f.s.current,()=>true);
        assert.strictEqual(f.h.startup.phase,'confirmed');
        assert.deepStrictEqual(actions(f),['playFile','PLAY','PLAY']);
    });
    for(const foreign of [false,true]){
        await run('screen resume stays bounded if BMW remains paused, foreign='+foreign,'own',async f=>{
            const call=f.s.a.mp.callMethod.bind(f.s.a.mp);
            f.s.a.mp.callMethod=async(k,args)=>{
                const reply=await call(k,args);
                if(k==='sendButtonEvent' && args.button==='PLAY'){
                    f.s.state='PLAYER_STATE_PAUSE';
                    if(foreign)f.s.path=[{name:'/peer/audio.m4a'}];
                }
                return reply;
            };
            await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true,()=>true),/не подтвердила начало/);
            assert.deepStrictEqual(actions(f),foreign?['playFile','PLAY']:['playFile','PLAY','PLAY']);
        });
    }
    await run('retained STOP with old nonzero clock resumes only the exact receipt','borrowed',async f=>{
        f.s.state='PLAYER_STATE_STOP';f.s.time.elapsed=90000;
        await succeeds(f);
    });
    await run('a frozen reused-file clock never confirms playback','borrowed',async f=>{
        f.s.freeze=true;
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила начало/);
        assert.deepStrictEqual(actions(f),['playFile','PLAY']);
        assert.strictEqual(f.s.a.activeFile,null);
    });
    await run('a replaced canonical inode keeps the new-file gate','borrowed',async f=>{
        fs.renameSync(f.s.full,f.s.full+'.old');fs.writeFileSync(f.s.full,'replacement inode');
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила начало/);
        assert.strictEqual(f.h.startup.reuseStoppedFile,false);
        assert.deepStrictEqual(actions(f),['playFile']);
        assert.notStrictEqual(f.h.candidate.file,f.pin);
    });
    await run('head-to-full transition is still a new-file open','borrowed',async f=>{
        f.d.fullReady=false;
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила начало/);
        assert.strictEqual(f.h.startup.reuseStoppedFile,false);
        assert.deepStrictEqual(actions(f),['playFile']);
    });
    await run('next/previous never receives the retained-file clock exception','borrowed',async f=>{
        f.h.direction='next';
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила начало/);
        assert.strictEqual(f.h.startup.reuseStoppedFile,false);
        assert.deepStrictEqual(actions(f),['playFile']);
    });
    await run('source replacement during the async dispatch gate sends no command','borrowed',async f=>{
        f.s.a.beforePlayFile=async()=>{
            fs.renameSync(f.s.full,f.s.full+'.old');fs.writeFileSync(f.s.full,'replaced after proof');return true;
        };
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила прежний файл/);
        assert.deepStrictEqual(actions(f),[]);assert(fs.existsSync(f.pin));
    });
    await run('pin replacement during the async dispatch gate sends no command','borrowed',async f=>{
        f.s.a.beforePlayFile=async()=>{
            fs.renameSync(f.pin,f.pin+'.old');fs.writeFileSync(f.pin,'different inode');return true;
        };
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила прежний файл/);
        assert.deepStrictEqual(actions(f),[]);assert(fs.existsSync(f.pin));
    });
    await run('cancellation after the final async gate cannot open or unpin the holder file','borrowed',async f=>{
        f.s.a.beforePlayFile=async()=>{f.h.cancelled=true;return true;};
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила прежний файл/);
        assert.deepStrictEqual(actions(f),[]);assert(fs.existsSync(f.pin));
    });
    await run('grant revocation after playFile cannot send PLAY','borrowed',async f=>{
        f.s.onRequest=async()=>{f.h.grant.revoked=true;return {EntError:'OK'};};
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила переключение/);
        assert.deepStrictEqual(actions(f),['playFile']);
    });
    await run('foreign file replacing the retained decoder cannot earn PLAY','borrowed',async f=>{
        f.s.onRequest=async()=>{
            f.s.path=[{name:'/foreign/file.m4a'}];return {EntError:'OK'};
        };
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила начало/);
        assert.deepStrictEqual(actions(f),['playFile']);
    });
    await run('grant revocation inside the resume snapshot cannot send PLAY','borrowed',async f=>{
        const read=f.s.onRead;let clocks=0;
        f.s.onRead=async k=>{
            await read(k);
            if(k==='currentItemTime' && ++clocks===2)f.h.grant.revoked=true;
        };
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/изменила состояние/);
        assert.deepStrictEqual(actions(f),['playFile']);
    });
    await run('moving clocks cannot replace final physical/source confirmation','borrowed',async f=>{
        const proof=f.b.proof.bind(f.b);let finalProofs=0;
        f.b.proof=async(h,current,continuation)=>{
            if(h!==f.h){
                assert.strictEqual(f.h.startup.phase,'source','inject departure only after two advancing clocks');
                finalProofs++;f.s.path=[{name:'/foreign/file.m4a'}];
            }
            return proof(h,current,continuation);
        };
        await assert.rejects(()=>f.b.open(f.h,f.s.a,f.s.full,()=>true),/не подтвердила начало/);
        assert.strictEqual(finalProofs,1);
        assert.deepStrictEqual(actions(f),['playFile','PLAY']);
        assert.strictEqual(f.s.a.activeFile,null);
    });
    await run('STOP continuation requires each original stop receipt flag','borrowed',async f=>{
        f.s.state='PLAYER_STATE_STOP';
        const next=Object.assign({},f.h,{reuseStoppedFile:true,stoppedByUs:false});
        for(const change of [{samePlayback:false},{stoppedByUs:false},{stopObserved:false},{direction:'next'}]){
            const previous=Object.assign({},f.h,change);
            await assert.rejects(()=>idle.resumePending(f.s.opts,next,()=>true,previous),/изменила состояние/);
        }
        assert.deepStrictEqual(actions(f),[]);
    });
    await run('STOP continuation rejects a mismatched last-playing receipt','borrowed',async f=>{
        f.s.state='PLAYER_STATE_STOP';
        const next=Object.assign({},f.h,{reuseStoppedFile:true,stoppedByUs:false});
        f.h.grant.lastPlayingFile='/other/file.m4a';
        await assert.rejects(()=>idle.resumePending(f.s.opts,next,()=>true,f.h),/изменила состояние/);
        assert.deepStrictEqual(actions(f),[]);
    });
    await run('unchanged reported path cannot authorize STOP resume after the exact FD closes','borrowed',async f=>{
        f.s.state='PLAYER_STATE_STOP';
        const next=Object.assign({},f.h,{reuseStoppedFile:true,stoppedByUs:false});
        await engine.open(null);
        assert.strictEqual(f.s.path[0].name,f.pin);assert(fs.existsSync(f.pin));
        await assert.rejects(()=>idle.resumePending(f.s.opts,next,()=>true,f.h),/изменила состояние/);
        assert.deepStrictEqual(actions(f),[]);
    });
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
