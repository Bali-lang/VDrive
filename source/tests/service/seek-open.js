'use strict';
// Real mediaengine FD, native open acknowledgements and STOP/PAUSE startup.
const assert=require('assert'),path=require('path');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),openEngine=require('./idle/native-engine');
const engine=openEngine(),restart=require(path.join(service,'seek_restart'));
const ident=require(path.join(service,'audio_identity'));

async function run(kind){
    const s=model.model(service,engine,'own'),now=Date.now;
    let offset=0;
    Date.now=()=>now()+offset;
    try{
        const borrowed=kind==='borrowed-stop';
        if(borrowed)s.opts.idleSession={confirmed:false,foreground:()=>true};
        else s.publish([s.rows[0]]);
        const cc=s.a.cc.callMethod.bind(s.a.cc),rpc=s.a.mp.callMethod.bind(s.a.mp);
        s.a.cc.callMethod=async(k,q)=>{
            const reply=await cc(k,q);
            if(k==='connect' && !borrowed)s.publish([s.rows[0],model.row(2,'CS_CONNECTED')]);
            return reply;
        };
        s.onRequest=async file=>{
            await s.playing(file);
            if(kind==='pause-during-open')restore.paused=true;
            s.state=kind==='paused'?'PLAYER_STATE_PAUSE':'PLAYER_STATE_STOP';
            s.time={elapsed:kind==='old-clock'?45000:0,total:kind==='stopped-empty-clock'?0:kind==='pause-during-open'?1:60000};
            if(kind==='metadata-only'){s.state='PLAYER_STATE_PLAY';s.path=[];}
            if(kind==='wrong-fd')await engine.open(s.first);
            if(kind==='foreign')s.path=[{name:'/foreign/music.m4a'}];
            return {EntError:'OK'};
        };
        s.onRead=async k=>{
            if(k==='currentItemTime')offset+=1000; // bound negative startup cases without a 15 s sleep
            if(kind==='cancel' && k==='currentItemMetadata' && s.a.activeFile)s.current=false;
            if(kind==='route-change' && k==='currentItemMetadata' && s.a.activeFile)
                s.publish([s.rows[0],model.row(9,'CS_CONNECTED')]);
        };
        s.a.mp.callMethod=async(k,q)=>{
            if(k==='sendButtonEvent' && q.button==='PLAY'){
                s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PLAY';return {EntError:'OK'};
            }
            if(k==='setTime'){
                s.calls.push({k,ms:q.newTimeElapsed});s.time={elapsed:q.newTimeElapsed,total:60000};return {EntError:'OK'};
            }
            return rpc(k,q);
        };
        const restore={ms:5500000,seekRestart:{current:()=>s.current,
            previous:{file:s.first,opened:ident.fileStamp(s.first)}}};
        const c={audioOrigin:5499000,videoOrigin:5499000,windowTarget:5500000,
            seekRestart:restore,durationMs:14237000};
        const d={audio:s.a,cur:c,gen:1,restart:restore,opts:s.opts,videoOn:false,log(){}};
        Object.assign(s.opts,{audioSeekAttempts:1,audioSeekWaitMs:100,audioSeekPollMs:5});
        let error;
        try{await restart.open(d,s.full,1,restore);}catch(e){error=e;}
        if(kind==='pause-during-open'){
            if(error)throw error;
            assert(restore.positionDeferred);assert(!restore.positionConfirmed);
            assert.strictEqual(d.elapsed,5500000);assert.strictEqual(d.stoppedAt,5500000);
            assert(!s.calls.some(r=>r.button==='PLAY' || r.k==='setTime'));
            assert.strictEqual(s.a.grant,null,'release only our paused opening');
            const core=require(path.join(service,'player_core'));
            let request;d.state='paused';d.paused=true;d.restart=null;d.waiting=()=>false;
            d.play=async function(){request=Array.from(arguments);};
            await core.Daemon.prototype.resume.call(d);
            assert.strictEqual(request[3],5500000);assert.strictEqual(request[6].ms,5500000);
            assert(request[6].seekRestart);assert(!request[6].paused);
            console.log('PASS pause during stopped seek open keeps target and resumes through a fresh verified open');return;
        }
        const negative=['old-clock','wrong-fd','foreign','cancel','route-change'].includes(kind);
        if(negative){
            assert(error,kind+' must not confirm this file');
            assert(!s.calls.some(r=>r.button==='PLAY' || r.k==='setTime'),kind+' must not control a foreign/stale file');
        }else{
            if(error){console.error(JSON.stringify({kind,progress:restore.seekProgress,grant:s.a.grant,
                file:s.a.activeFile,fd:ident.engineHasFile(s.a.activeFile,s.a.opened),calls:s.calls}));throw error;}
            assert.strictEqual(restore.positionConfirmed.target,5500000);
            assert.strictEqual(d.elapsed,5500000);
            assert.strictEqual(s.state,'PLAYER_STATE_PLAY');
            assert.strictEqual(s.calls.filter(r=>r.button==='PLAY').length,kind==='metadata-only'?0:1);
            assert.deepStrictEqual(s.calls.filter(r=>r.k==='setTime').map(r=>r.ms),[1000]);
            assert(!s.calls.some(r=>r.k==='disconnect'));
        }
        console.log('PASS seek open '+kind);
    }finally{Date.now=now;await s.dispose();}
}
(async()=>{
    await engine.ready;
    for(const kind of (process.env.SEEK_OPEN_CASE?[process.env.SEEK_OPEN_CASE]:
        ['stopped','stopped-empty-clock','borrowed-stop','paused','pause-during-open','metadata-only','old-clock','wrong-fd','foreign','cancel','route-change']))await run(kind);
    const core=require(path.join(service,'player_core')),buttons=[];
    const d={cur:{},head:{ms:5530000},stoppedAt:5540000,state:'paused',paused:true,
        opts:{headMarginMs:2000},waiting:()=>false,setState(v){this.state=v;},
        firstTime(){},toYtdec(){},checkBuffering(){},replayAt(){throw Error('replayed beyond the prefix');},
        audio:{button:async b=>buttons.push(b)},hold:core.Daemon.prototype.hold,
        waitFull:core.Daemon.prototype.waitFull,log(){}};
    await core.Daemon.prototype.resume.call(d);
    assert(d.headWait);assert.strictEqual(d.elapsed,5540000);assert.deepStrictEqual(buttons,['STOP']);
    console.log('PASS deep paused resume waits for complete audio instead of seeking past the prefix');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
