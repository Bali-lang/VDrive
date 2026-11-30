'use strict';
// Native playFile acknowledges before its decoder opens the seek window.
const assert=require('assert'),path=require('path');
const base=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const BackgroundButtons=require(path.join(base,'background_buttons')).BackgroundButtons;

async function run(mode,seekWindow){
    const realNow=Date.now;
    let now=10000,requestedAt=null;
    Date.now=()=>now;
    try{
        const before='/cache/old.m4a',after='/cache/new.m4a',foreign='/other/audio.m4a';
        const calls=[],d={client:{},gen:2,opts:{},cur:{id:'TEST0000001',dir:'/cache',audioOrigin:5499648},
            log:()=>{},audioMarker:()=>null};
        const b=new BackgroundButtons(d),row={mainConnectionID:6,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};
        const delay=mode==='fast'?0:6200;
        const opened=()=>requestedAt!==null && now>=requestedAt+delay && mode!=='never';
        const playing=()=>opened()?(mode==='foreign'?foreign:after):before;
        const cc={getValue:async()=>[row]};
        const mp={getValue:async k=>{
            if(k==='playerState')return requestedAt!==null && !opened()?'PLAYER_STATE_PAUSE':'PLAYER_STATE_PLAY';
            if(k==='currentItemMetadata')return [{key:'FILE_NAME',value:{stringValue:playing()}}];
            if(k==='currentItemTime'){
                now+=650;
                const elapsed=opened()?mode==='frozen'?0:2000*Math.floor((now-requestedAt-delay)/2000):60000;
                return {elapsed,total:120000};
            }
            return [];
        },callMethod:async(k,a)=>{assert.strictEqual(k,'playFile');assert.strictEqual(a.path,after);calls.push(k);requestedAt=now;return {EntError:'OK'};}};
        const h={id:6,file:before,mp,cc,client:d.client,source:'VK',samePlayback:true,gen:d.gen};
        if(seekWindow){h.seekItem=d.cur.id;d.cur.seekLease=h;}
        b.selected=async()=>({id:'VK',revision:b.revision});b.transfer=h;
        const a={},current=()=>mode!=='cancel' || requestedAt===null || now<requestedAt+7000;
        if((mode==='slow' && seekWindow) || mode==='fast'){
            await b.open(h,a,after,current);
            assert.strictEqual(a.activeFile,after);
            assert(d.backgroundClock.time>0);
            assert.strictEqual(h.startup.phase,'confirmed');
            if(mode==='fast')assert(h.startup.elapsedMs<5000,'fast starts do not wait for the larger budget');
        }else{
            await assert.rejects(()=>b.open(h,a,after,current),/не подтвердила начало выбранного ролика/);
            assert.strictEqual(a.activeFile,undefined);
            assert.strictEqual(d.backgroundClock,undefined);
            if(mode==='never' || mode==='frozen'){
                assert(h.startup.elapsedMs>=15000 && h.startup.elapsedMs<17000,'seek startup has a finite deadline');
                assert.strictEqual(h.startup.phase,mode==='never'?'file':'clock');
            }
        }
        assert.deepStrictEqual(calls,['playFile'],'waiting never repeats playFile, reconnects, stops or seeks another source');
        console.log('PASS '+mode+' '+(seekWindow?'seek window':'ordinary replacement'));
    }finally{Date.now=realNow;}
}

(async()=>{
    await run('slow',true);
    await run('fast',true);
    await run('slow',false);
    await run('never',true);
    await run('frozen',true);
    await run('foreign',true);
    await run('cancel',true);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
