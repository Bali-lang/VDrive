'use strict';
const fs=require('fs'),path=require('path'),vm=require('vm'),assert=require('assert');
function clockTest(getter,target,cancelAfter,pathAt,before,stateAt){
 let now=0,reads=0;const context={module:{exports:{}},Number:Number,Math:Math,JSON:JSON,Date:{now:()=>now},setTimeout:(fn,ms)=>{now+=ms;Promise.resolve().then(fn);}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../service/audio_position.js'),'utf8'),context);
 const audio={currentState:async()=>stateAt?stateAt(now):'PLAYER_STATE_PLAY',currentTime:async()=>{reads++;return getter(now);},pathKnown:!!pathAt,currentPath:async()=>pathAt(now)};
 return context.module.exports.confirmStart(audio,{path:'/new.mp3',targetMs:target||0,offsetMs:0,durationMs:20000,frameMs:26},()=>!cancelAfter||reads<cancelAfter,{audioSeekPollMs:100,audioStartWaitMs:5000},()=>{},before);
}
(async()=>{
 const coarse=await clockTest(now=>({elapsed:Math.floor(now/1000)*1000,total:20000}));assert.strictEqual(coarse.elapsed,1000,'repeated equal clocks must retain their original timestamp');
 const target=await clockTest(now=>({elapsed:Math.floor(now/1000)*1000,total:20000}),1500);assert.strictEqual(target.elapsed,2000,'target still needs actual clock progression');
 await assertReject(clockTest(()=>({elapsed:56,total:20000})),/не подтвердил/);
 await assertReject(clockTest(now=>({elapsed:now,total:240000})),/не подтвердил/);
 await assertReject(clockTest(now=>({elapsed:now,total:20000}),0,0,()=>'/old.mp3'),/не подтвердил/);
 const switched=await clockTest(now=>({elapsed:now,total:20000}),0,0,now=>now>=500?'/new.mp3':'/old.mp3');assert(switched.elapsed>=600);
 assert.strictEqual(await clockTest(now=>({elapsed:now,total:20000}),0,2),null);
 const low={path:'/new.mp3',state:'PLAYER_STATE_PLAY',clock:{elapsed:20,total:20000}};
 const advancing=now=>({elapsed:now+20,total:20000});
 await assertReject(clockTest(advancing,0,0,null,low),/не подтвердил/);
 await assertReject(clockTest(advancing,0,0,()=>'/new.mp3',low),/не подтвердил/);
 await assertReject(clockTest(advancing,0,0,null,Object.assign({},low,{clock:{elapsed:20,total:20120}})),/не подтвердил/);
 assert(await clockTest(advancing,0,0,()=>'/new.mp3',Object.assign({},low,{path:'/old.mp3'})));
 assert(await clockTest(advancing,0,0,null,Object.assign({},low,{clock:{elapsed:20,total:23000}})));
 assert(await clockTest(advancing,0,0,null,Object.assign({},low,{clock:{elapsed:800,total:20000}})));
 assert(await clockTest(advancing,1600,0,null,Object.assign({},low,{clock:{elapsed:800,total:20000}})),'identity can be verified before the MP3 preroll finishes');
 const modest=Object.assign({},low,{clock:{elapsed:280,total:20000}});
 await assertReject(clockTest(now=>({elapsed:now?now+280:5,total:20000}),0,0,null,modest),/не подтвердил/);
 const coarseReset=await clockTest(now=>({elapsed:Math.floor(now/1000)*1000,total:20000}),0,0,null,Object.assign({},low,{clock:{elapsed:2000,total:20000}}));
 assert.strictEqual(coarseReset.elapsed,1000,'two distinct native samples both show the reset');
 assert(await clockTest(advancing,0,0,null,low,now=>now<100?'PLAYER_STATE_STOP':'PLAYER_STATE_PLAY'));
 await assertReject(clockTest(advancing,0,0,null,Object.assign({},low,{clock:{elapsed:800,total:23000},pendingDuration:true})),/не подтвердил/);
 await assertReject(clockTest(advancing,0,0,()=>'/new.mp3',Object.assign({},low,{path:'/other.mp3',pendingPath:true,pendingDuration:true})),/не подтвердил/);
 console.log('PASS: native clock progression, cancellation, retained path/duration/reset/STOP transitions, stale low clocks and superseded ACKs');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
async function assertReject(promise,pattern){let error;try{await promise;}catch(e){error=e;}assert(error&&pattern.test(error.message));}
