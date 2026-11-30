'use strict';
const assert=require('assert'),front=require('../../service/front_playback');
(async()=>{
    const callbacks={};let ms=1500,seconds=1,foreign=false;
    const hmi={isAvailable:()=>true,subscribe:async s=>{callbacks[s.name]=s.onReceive;},subscribeToAvailability:async cb=>{callbacks.availability=cb;},
        getValue:async k=>{
            if(k==='menu')return {sink:'FRONT',selectedEntryId:foreign?'20268':'0'};
            if(k==='playerMetadata')return {sink:'FRONT',menuEntry:'0',trackId:'0',firstLineType:'ARTIST',firstLineText:'one'};
            return {sink:'FRONT',menuEntry:'0',trackId:'0',elapsed:String(seconds),total:'90',hasProgress:true};
        }};
    const mp={getValue:async k=>k==='currentItemTime'?{elapsed:ms,total:90000}:[{key:'ARTIST',value:{stringValue:'one'}}]};
    const history={watch:await front.watch(hmi),points:[]},alive=()=>true;
    await front.observe(hmi,mp,alive,history);
    await new Promise(r=>setTimeout(r,500));ms+=600;seconds++;
    assert.strictEqual(await front.confirm(hmi,mp,alive,false,history),'front');
    const epoch=history.watch.revision;
    callbacks.menu({sink:'FRONT',selectedEntryId:'20268'});callbacks.menu({sink:'FRONT',selectedEntryId:'0'});
    assert(history.watch.revision>epoch);
    assert.strictEqual(await front.confirm(hmi,mp,alive,false,history),null,'no historical proof across ABA with stationary clocks');
    foreign=true;
    assert.strictEqual(await front.confirm(hmi,mp,alive,false,history),'foreign');
    assert.strictEqual(history.points.length,0);
    console.log('PASS warm sample still reads actual selection; ABA and frozen clocks do not reuse previously accepted evidence');
})().catch(e=>{console.error(e);process.exitCode=1;});
