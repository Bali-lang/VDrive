'use strict';
const assert=require('assert'),Controls=require('../service/pcm_controls').Controls;
const schema={t:'Struct',e:[{n:'state',t:'Enum',e:{PLAYER_STATE_UNKNOWN:0,PLAYER_STATE_PLAY:1,PLAYER_STATE_STOP:2,PLAYER_STATE_PAUSE:3}}]};
const desc={fields:{playerState:{getter:{id:15},schema},currentItemTime:{getter:{id:17}},currentItemPath:{getter:{id:14}}}};
let state=2,clock=7500;
const calls=[];
const raw={init:async()=>{},getValue:async(field,timeout)=>{
    assert(timeout>0);calls.push(field);return field==='playerState'?{state}:field==='currentItemPath'?{path:'fixture.mp4'}:{clock:{elapsed:clock,total:50000}};
},callMethod:()=>{throw Error('observation must never call a native method');},setValue:()=>{throw Error('observation must never change a native field');}};
const controls=new Controls({mediaControlDescription:desc,someip:{buildProxy:async(d,instance)=>{
    assert.strictEqual(d,desc);assert.strictEqual(instance,'OapGenericMedia');return raw;
}}},{});
(async()=>{
    assert.deepStrictEqual(await controls.playbackSample(),{playing:false,state:'PLAYER_STATE_STOP'});
    state=1;assert.deepStrictEqual(await controls.playbackSample(),{playing:true,state:'PLAYER_STATE_PLAY',path:'fixture.mp4',elapsed:7500,total:50000});
    state=0;assert.deepStrictEqual(await controls.playbackSample(),{playing:false,state:'PLAYER_STATE_UNKNOWN',path:'fixture.mp4'});
    state=77;assert.strictEqual(await controls.playbackSample(),null);
    assert.deepStrictEqual(calls,['playerState','playerState','currentItemPath','currentItemTime','playerState','currentItemPath','playerState']);
    console.log('PASS: native scheduled OapGenericMedia reads, wrapped enum/clock and unknown firmware state');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
