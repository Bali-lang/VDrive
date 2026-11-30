'use strict';
// Real decoder FD: a released borrowed file can remain paused on the same route.
const assert=require('assert'),path=require('path'),m=require('./native-model'),openEngine=require('./native-engine');
const service=path.resolve(__dirname,'../../../service'),engine=openEngine();
const results=[];
(async()=>{
    await engine.ready;
    for(const kind of ['seek','ordinary','cancelled','wrong-fd','foreign-path','foreign-marker','other-route']){
        const s=m.model(service,engine,'own');
        try{
            s.session=s.opts.idleSession={visible:true,confirmed:false,foreground:()=>s.visible};
            await s.a.play(s.first,()=>s.current);
            const call=s.a.mp.callMethod.bind(s.a.mp);
            s.a.mp.callMethod=async(k,q)=>{
                if(k==='sendButtonEvent' && q.button==='STOP'){
                    s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PAUSE';
                    return {EntError:'OK'};
                }
                return call(k,q);
            };
            await s.a.release();
            if(s.opts.borrowClosing)await s.opts.borrowClosing;
            assert(s.opts.nativeGrant.closed,'old file was confirmed paused before release');
            const begin=s.calls.length;
            if(kind!=='ordinary')s.a.seekStartup={current:()=>s.current && kind!=='cancelled'};
            if(kind==='wrong-fd')await engine.open(s.full);
            if(kind==='foreign-path'){
                await engine.open(s.full);s.path=[{name:s.full}];
                s.meta=[{key:'FILE_NAME',value:{stringValue:s.full}}];
            }
            if(kind==='foreign-marker')s.meta=[{key:'DESCRIPTION',value:{stringValue:'VK-Ride-'+'ab'.repeat(16)}}];
            if(kind==='other-route')s.publish([s.rows[0],m.row(7,'CS_CONNECTED')]);
            let error=null;
            try{await s.a.play(s.full,()=>s.current);}catch(e){error=e;}
            const issued=s.calls.slice(begin);
            if(kind==='seek'){
                assert(!error);
                assert(s.a.grant.borrowed && s.a.connId===2);
                assert.strictEqual(issued.filter(x=>x.k==='playFile').length,1);
                assert(!issued.some(x=>x.k==='disconnect' || x.button));
            }else{
                assert(error,kind+' must not admit a paused route');
                assert(!issued.some(x=>x.k==='playFile' || x.k==='connect' || x.k==='disconnect' || x.button),kind);
            }
            results.push({kind,pass:true,native:issued.map(x=>x.button||x.k)});
        }finally{await s.dispose();}
    }
    console.log(JSON.stringify(results,null,2));
})().catch(e=>{console.error(e.stack || e);process.exitCode=1;}).then(()=>engine.close());
