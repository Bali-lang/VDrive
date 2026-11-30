'use strict';
const assert=require('assert'),path=require('path');
const model=require('./idle/native-model'),openEngine=require('./idle/native-engine');
const restart=require('../../service/seek_restart');
const service=path.resolve(__dirname,'../../service'),engine=openEngine();
(async()=>{
    await engine.ready;
    const s=model.model(service,engine,'own');
    try{
        s.session=s.opts.idleSession={confirmed:false,foreground:()=>true};
        await s.a.play(s.first,()=>s.current);
        const rpc=s.a.mp.callMethod.bind(s.a.mp);
        s.a.mp.callMethod=async(k,q)=>{
            if(k==='sendButtonEvent' && q.button==='STOP'){
                s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PAUSE';return {EntError:'OK'};
            }
            if(k==='sendButtonEvent' && q.button==='PLAY'){
                s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PLAY';return {EntError:'OK'};
            }
            if(k==='setTime'){
                s.calls.push({k,ms:q.newTimeElapsed});s.time={elapsed:q.newTimeElapsed,total:60000};return {EntError:'OK'};
            }
            return rpc(k,q);
        };
        const previous={file:s.a.activeFile,opened:s.a.opened,marker:s.a.activeMarker};
        await s.a.release();if(s.opts.borrowClosing)await s.opts.borrowClosing;
        s.onRequest=async file=>{await s.playing(file);s.state='PLAYER_STATE_PAUSE';return {EntError:'OK'};};
        const restore={ms:5500000,seekRestart:{current:()=>s.current,previous}};
        const c={audioOrigin:5499000,videoOrigin:5499000,windowTarget:5500000,seekRestart:restore,durationMs:14237000};
        const d={audio:s.a,cur:c,gen:1,restart:restore,opts:s.opts,videoOn:false,log(){}};
        Object.assign(s.opts,{audioSeekAttempts:1,audioSeekWaitMs:100,audioSeekPollMs:5});
        const before=s.calls.length;
        await restart.open(d,s.full,1,restore);
        assert.deepStrictEqual(s.calls.slice(before).map(r=>r.button||r.k),['connect','playFile','PLAY','setTime']);
        assert.strictEqual(s.state,'PLAYER_STATE_PLAY');assert.strictEqual(d.elapsed,5500000);
        assert.strictEqual(restore.positionConfirmed.target,5500000);
        assert.strictEqual(restore.seekProgress.phase,'confirmed');
        const Audio=require('../../service/player_core').Audio;
        const owned=new Audio({log(){}},{});let checks=0,issued=0;
        owned.mp={callMethod:async()=>{issued++;return {EntError:'OK'};}};
        await owned.button('PLAY',()=>++checks===1);
        assert.strictEqual(issued,0,'an expiring owned-file guard must resolve without PLAY or a TypeError');
        console.log('PASS: real FD identifies the new paused file, guarded PLAY resumes it, then verified setTime positions the same inode.');
    }finally{await s.dispose();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
