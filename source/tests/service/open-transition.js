'use strict';
const assert=require('assert'),path=require('path');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const idle=require(path.join(service,'idle_route')),ident=require(path.join(service,'audio_identity'));
const wait=t=>new Promise(r=>setTimeout(r,t));
(async()=>{
    await engine.ready;
    const s=model.model(service,engine,'own');
    try{
        s.opts.idleSession={confirmed:false,foreground:()=>true};
        await s.a.play(s.first,()=>true);
        const previous={file:s.a.activeFile,opened:s.a.opened};
        const h={id:2,file:s.full,opened:ident.fileStamp(s.full),cacheDir:s.opts.cacheDir,mp:s.a.mp,cc:s.a.cc};
        s.path=[{name:s.opts.cacheDir},{name:path.dirname(s.full)}];s.meta=[];s.state='PLAYER_STATE_PAUSE';
        let published=false;
        const later=(async()=>{await wait(180);await s.playing(s.full);published=true;})();
        const begin=Date.now(),ok=await idle.firstOpenVisible(h,()=>true,Date.now()+1200,previous);
        await later;
        assert(ok,'nonconflicting folder notifications must not fail before the requested file opens');
        assert(published && Date.now()-begin>=150);
        assert.strictEqual(s.calls.filter(x=>x.k==='playFile').length,1,'waiting sends no extra native commands');
        s.path=[{name:'/other/foreign.m4a'}];
        assert.strictEqual(await idle.firstOpenVisible(h,()=>true,Date.now()+1200,previous),false);
        s.path=[{name:s.opts.cacheDir}];s.meta=[];await engine.open(null);
        const timeout=Date.now();
        assert.strictEqual(await idle.firstOpenVisible(h,()=>true,Date.now()+180,previous),false);
        assert(Date.now()-timeout>=150,'the missing file still has a bounded observation deadline');
        console.log('PASS delayed file after intermediate folder path; foreign file rejected; missing file times out');
    }finally{await s.dispose();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
