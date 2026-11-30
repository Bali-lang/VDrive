'use strict';
const assert=require('assert');
const watcher=require('../../apps/maga_vkvideo/selected-source').watcher;
async function check(mode){
    const values={activeSourceId:'radio',sources:[
        {sourceId:'radio',playerType:'TUNER_FM',instanceId:'1',selectable:true},
        {sourceId:'0',playerType:8,instanceId:'40',selectable:true}
    ]};
    const listeners={},calls=[];
    let visible=true,online=mode!=='offline';
    const proxy={isAvailable:()=>online,getValue:async k=>values[k],callMethod:async(k,q)=>{
        calls.push([k,q.sourceId]);
        if(mode==='cancel')visible=false;
        if(mode!=='stale'){
            values.activeSourceId=q.sourceId;
            listeners.activeSourceId(q.sourceId);
        }
        if(mode==='disabled'){values.sources[1].selectable=false;listeners.sources(values.sources);}
        return {result:mode==='already'?'SOURCE_ALREADY_SELECTED':0};
    }};
    const signals={proxy:async()=>proxy,on:async(p,k,f)=>{listeners[k]=f;},onAvailable:async(p,f)=>f(online)};
    const w=watcher({signals});
    const start=await w.activate(()=>visible,false,1);
    if(mode==='offline'){
        assert.strictEqual(start,'unavailable');assert.strictEqual(await w.activate(()=>visible,true,1),'unavailable');
        online=true;assert.strictEqual(await w.activate(()=>visible,true,1),'denied');assert.deepStrictEqual(calls,[]);return;
    }
    assert.deepStrictEqual(calls,[['selectSource','0']]);
    if(['disabled','stale','cancel'].includes(mode)){assert.strictEqual(start,'denied');return;}
    assert.strictEqual(start,'selected');assert.strictEqual(await w.activate(()=>visible,true,1),'selected');
    assert.strictEqual(await w.activate(()=>visible,true,2),'denied');
    values.activeSourceId='radio';listeners.activeSourceId('radio');
    assert.strictEqual(await w.activate(()=>visible,true,1),'denied');
    assert.strictEqual(calls.length,1);
}
(async()=>{
    for(const mode of ['select','already','disabled','stale','cancel','offline'])await check(mode);
    console.log('PASS BMW selector, readback, source revision, one user choice and offline fallback');
})().catch(e=>{console.error(e);process.exitCode=1;});
