'use strict';
const assert=require('assert'),path=require('path');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const BackgroundButtons=require(path.join(service,'background_buttons')).BackgroundButtons;
(async()=>{
    await engine.ready;
    for(const kind of ['filename','marker','wrong-fd','foreign-path','foreign-metadata','wrong-route','cancel']){
        const s=model.model(service,engine,'own');
        try{
            s.opts.idleSession={confirmed:false,foreground:()=>true};
            await s.a.play(s.first,()=>true);
            const marker='VK-Ride-'+'ac'.repeat(16);s.a.activeMarker=marker;
            s.path=[];
            if(kind==='marker')s.meta=[{key:'DESCRIPTION',value:{stringValue:marker}}];
            if(kind==='wrong-fd')await engine.open(s.full);
            if(kind==='foreign-path')s.path=[{name:'/other/audio.m4a'}];
            if(kind==='foreign-metadata')s.meta=[{key:'FILE_NAME',value:{stringValue:'/other/audio.m4a'}}];
            const c={id:'AAAAAAAAAAA',dir:path.dirname(s.first),gen:1};
            const d={opts:s.opts,audio:s.a,cur:c,gen:1,client:{},log(){},audioMarker:()=>marker};
            const b=d.backgroundButtons=new BackgroundButtons(d);b.viewHidden=true;
            b.selected=async()=>kind==='cancel'?null:{id:'VK',revision:b.revision};
            if(kind==='wrong-route')s.publish([s.rows[0],model.row(8,'CS_CONNECTED')]);
            const before=s.calls.length;
            const h=await b.holdCurrent(c,s.a.activeFile);
            if(kind==='filename' || kind==='marker')assert(h && h.file && h.source==='VK',kind+' identity + FD must remain usable in background');
            else assert.strictEqual(h,null,kind+' must not acquire the file');
            assert.strictEqual(s.calls.length,before,'proof must not send native control commands');
            console.log('PASS background file proof '+kind);
        }finally{await s.dispose();}
    }
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
