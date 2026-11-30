'use strict';
const assert=require('assert');
const BackgroundButtons=require('../../service/background_buttons').BackgroundButtons;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function run(){
    const d={client:{},gen:2,opts:{},cur:{dir:'/cache/test',audioOrigin:0},log:()=>{},audioMarker:()=>null};
    const manager=new BackgroundButtons(d);
    const row={mainConnectionID:6,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};
    const cc={getValue:async()=>[row]};
    const head='/cache/test/audio.head.m4a',full='/cache/test/audio.m4a';
    const initial=Date.now(),calls=[];
    let playing=head,dispatch=0,opened=0;
    const mp={
        getValue:async key=>{
            if(key==='playerState')return 'PLAYER_STATE_PLAY';
            if(key==='currentItemMetadata')return [{key:'FILE_NAME',value:{stringValue:playing}}];
            if(key==='currentItemTime')return playing===head ?
                {elapsed:29758+Date.now()-initial,total:31162} : {elapsed:Date.now()-opened+100,total:125021};
        },
        callMethod:async(name,args)=>{
            calls.push(name);
            assert.strictEqual(name,'playFile');assert.strictEqual(args.path,full);
            dispatch=Date.now();
            await wait(320); // time spent opening full must not advance the original playhead
            playing=full;opened=Date.now();
            return {EntError:'OK'};
        }
    };
    manager.selected=async()=>{await wait(100);return {id:'VK',revision:manager.revision};};
    const h={id:6,file:head,mp,cc,client:d.client,source:'VK',samePlayback:true,gen:d.gen};
    manager.transfer=h;
    await manager.open(h,{},full,()=>true);
    assert.deepStrictEqual(calls,['playFile']);
    const expected=29758+dispatch-initial;
    assert(h.replaceMs>29840,'old decoder advanced while its source was verified');
    assert(Math.abs(h.replaceMs-expected)<60,'position must be frozen at actual full-file dispatch');
    assert(Date.now()-dispatch>=320);
    console.log('PASS head->full at native old-file position, including source check and excluding new decoder delay');
}
async function delayedFirstOpen(){
    const ident=require('../../service/audio_identity'),original=ident.engineHasFile;
    const firstOpenVisible=require('../../service/idle_route').firstOpenVisible;
    const file='/cache/TEST0000001/audio.head.m4a';
    let count=0,foreign=false;
    try{
        ident.engineHasFile=()=>count>=3;
        const h={id:6,file,cc:{getValue:async()=>[{mainConnectionID:6,sourceID:1046,sinkID:1024,connectionState:2}]},
            mp:{getValue:async k=>{
                if(k==='playerState'){count++;return count>=3?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP';}
                if(k==='currentItemPath')return foreign?[{name:'/other/music.m4a'}]:count>=3?[{name:file}]:[];
                if(k==='currentItemMetadata')return [];
                if(k==='currentItemTime')return {elapsed:0,total:1};
            }}};
        assert(await firstOpenVisible(h,()=>true,Date.now()+1000));
        assert.strictEqual(count,3);
        count=0;foreign=true;
        assert.strictEqual(await firstOpenVisible(h,()=>true,Date.now()+1000),false);
        assert.strictEqual(count,1);
        console.log('PASS acknowledged head becomes visible late; foreign replacement ends the wait immediately');
    }finally{ident.engineHasFile=original;}
}
run().then(delayedFirstOpen).catch(error=>{console.error(error);process.exitCode=1;});
