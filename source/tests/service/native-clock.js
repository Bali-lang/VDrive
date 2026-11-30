'use strict';
const assert=require('assert'),path=require('path');
const base=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const BackgroundButtons=require(path.join(base,'background_buttons')).BackgroundButtons;
const confirmSeek=require(path.join(base,'audio_position')).confirmSeek;

async function coarseClock(mode){
    const realNow=Date.now;
    let now=10000,reads=0,playing='/cache/head.m4a';
    Date.now=()=>now;
    try{
        const d={client:{},gen:2,opts:{},cur:{dir:'/cache',audioOrigin:0},log:()=>{},audioMarker:()=>null};
        const b=new BackgroundButtons(d),calls=[];
        const cc={getValue:async()=>[{mainConnectionID:6,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}]};
        const mp={getValue:async k=>{
            if(k==='playerState')return mode==='paused' && playing==='/cache/full.m4a'?'PLAYER_STATE_PAUSE':'PLAYER_STATE_PLAY';
            if(k==='currentItemMetadata')return [{key:'FILE_NAME',value:{stringValue:playing}}];
            if(k==='currentItemTime'){
                now+=650;reads++;
                return {elapsed:mode==='outlier'?(reads<2?0:3500):(reads<4?0:2000),total:120000};
            }
            return [];
        },callMethod:async(k,args)=>{assert.strictEqual(k,'playFile');calls.push(k);playing=args.path;return {EntError:'OK'};}};
        const h={id:6,file:playing,mp,cc,client:d.client,source:'VK',samePlayback:true,gen:2};
        b.selected=async()=>({id:'VK',revision:b.revision});b.transfer=h;
        const audio={};
        if(mode){
            await assert.rejects(()=>b.open(h,audio,'/cache/full.m4a',()=>true),/не подтвердила/);
            assert.strictEqual(d.backgroundClock,undefined);
            console.log('PASS no playback confirmation for '+mode);
            return;
        }
        await b.open(h,audio,'/cache/full.m4a',()=>true);
        assert.strictEqual(audio.activeFile,'/cache/full.m4a');
        assert.deepStrictEqual(calls,['playFile']);
        assert.strictEqual(d.backgroundClock.time,2000);
        console.log('PASS repeated clock reads then a real 2s tick confirm the new file');
    }finally{Date.now=realNow;}
}

async function delayedPosition(){
    const realNow=Date.now;
    let now=10000,requests=0;
    Date.now=()=>now;
    try{
        const target=20000;
        const audio={seek:async(ms,dispatch)=>{requests++;if(dispatch)dispatch();now+=2300;},
            currentTime:async()=>{now+=5;return {elapsed:target+2300,total:900000};}};
        audio.seek.reportsDispatch=true;
        const value=await confirmSeek(audio,target,()=>true,{audioSeekAttempts:1,audioSeekWaitMs:20,audioSeekPollMs:5},()=>{});
        assert.strictEqual(value.elapsed,22300);assert.strictEqual(requests,1);
        const unsent={seek:async()=>{now+=2300;},currentTime:async()=>({elapsed:target,total:900000})};
        unsent.seek.reportsDispatch=true;
        await assert.rejects(()=>confirmSeek(unsent,target,()=>true,{audioSeekAttempts:1},()=>{}),/не подтвердил/);
        const frozen={seek:async(ms,dispatch)=>dispatch(),
            currentTime:async()=>{now+=700;return {elapsed:target+2100,total:900000};}};
        frozen.seek.reportsDispatch=true;
        await assert.rejects(()=>confirmSeek(frozen,target,()=>true,
            {audioSeekAttempts:1,audioSeekWaitMs:2500,audioSeekPollMs:5},()=>{}),/не подтвердил/);
        let cancelled=false;
        await assert.rejects(()=>confirmSeek({seek:async()=>{},currentTime:async()=>{now+=10;return {elapsed:600000,total:900000};}},
            target,()=>true,{audioSeekAttempts:1,audioSeekWaitMs:20,audioSeekPollMs:5},()=>{}),/не подтвердил/);
        const result=await confirmSeek({seek:async()=>{cancelled=true;},currentTime:async()=>{throw Error('cancelled read');}},
            target,()=>!cancelled,{audioSeekAttempts:1},()=>{});
        assert.strictEqual(result,null);
        console.log('PASS delayed advancing seek clock is accepted without a rewind; unrelated clock and cancellation rejected');
    }finally{Date.now=realNow;}
}

(process.argv[2]==='position'?delayedPosition():coarseClock().then(()=>coarseClock('outlier')).then(()=>coarseClock('paused')).then(delayedPosition))
    .catch(error=>{console.error(error);process.exitCode=1;});
