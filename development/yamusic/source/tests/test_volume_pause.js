'use strict';
const assert=require('assert'),U=require('../service/util'),fixture=require('./test_native_player');
const Observer=require('../service/volume_pause').Observer;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test,message){const end=Date.now()+4000;while(!test()){if(Date.now()>end)throw new Error(message);await delay(5);}}
const track={type:'track',id:'1',title:'Volume fixture',durationMs:120000};
function configure({descs}){descs.CommandControl.events=Object.assign({},descs.CommandControl.events,{volumeChanged:{},sinkMuteStateChanged:{}});}
async function scenario(kind){
    U.remove(fixture.root);const f=await fixture.harness({configureFixture:configure}),app=f.service;
    try{
        await app.handle({cmd:'play',items:[track],index:0});
        await until(()=>f.s.listeners.has('volumeChanged'),'native volume subscription not installed');
        const volume=level=>f.s.feed('volumeChanged',{sinkID:1,volume:level});
        volume(12);f.s.feed('volumeChanged',{sinkID:f.route.sinkID,volume:0});f.s.feed('volumeChanged',{sinkID:999,volume:0});await delay(20);assert.strictEqual(app.player.state,'playing','rear/foreign sink cannot pause front media');
        if(kind==='fast'){
            let release;f.s.disconnectGate={promise:new Promise(resolve=>{release=resolve;})};volume(0);
            await until(()=>app.player.state==='paused'&&f.calls[f.calls.length-1][0]==='disconnect','zero release not started');volume(7);f.s.disconnectGate=null;release();
            await until(()=>app.player.state==='playing','fast volume return was lost during pause');return;
        }
        volume(0);await until(()=>app.player.state==='paused'&&app.player.audio.connId===null&&app.player.volumePause.hold,'zero did not pause and release the owned route');
        if(kind==='resume-at-zero'){
            await app.handle({cmd:'toggle'});
            volume(0);
            await delay(80);
            assert.strictEqual(app.player.state,'playing','manual Play must survive a repeated zero');
            volume(2);volume(0);
            await until(()=>app.player.state==='paused'&&app.player.volumePause.hold,'a new zero must pause again');
            return;
        }
        if(kind==='normal'){f.s.feed('listOfMainConnections',{});await delay(100);assert(app.player.volumePause.hold,'unchanged pre-existing radio route must not cancel the volume pause');}
        const before=f.calls.filter(row=>row[0]==='playFile').length;
        if(kind==='manual')await app.handle({cmd:'pause'});
        if(kind==='foreign')fixture.foreign(f,555,'/peer/other-player.m4a');
        if(kind==='changed-file'){f.s.path='/peer/stopped-other-player.m4a';f.s.state='PLAYER_STATE_STOP';}
        if(kind==='new-radio')f.s.rows.push({mainConnectionID:556,sourceID:11,sinkID:f.route.sinkID,connectionState:'CS_CONNECTED'});
        if(kind==='foreign-finished'){
            fixture.foreign(f,555,'/peer/other-player.m4a');f.s.feed('listOfMainConnections',{});await delay(120);
            assert(!app.player.volumePause.hold,'foreign route notification must revoke automatic resume');
            f.s.rows=f.s.rows.filter(row=>row.mainConnectionID!==555);f.s.path='';f.s.state='PLAYER_STATE_STOP';
        }
        if(kind==='old-session'){app.account.serial++;}
        if(kind==='race'){
            const check=app.player.audio.canVolumeResume.bind(app.player.audio);
            app.player.audio.canVolumeResume=async(path,current,baseline)=>{const ok=await check(path,current,baseline);if(ok)fixture.foreign(f,555,'/peer/racing-player.m4a');return ok;};
        }
        volume(7);
        if(kind==='normal'){
            await until(()=>app.player.state==='playing'&&f.calls.filter(row=>row[0]==='playFile').length===before+1,'positive volume did not resume the same track');
            assert.strictEqual(app.player.item().id,'1');
        }else{
            await delay(120);await app.player.chain;
            assert.strictEqual(f.calls.filter(row=>row[0]==='playFile').length,before,'volume resumed after '+kind);
            assert.strictEqual(app.player.state,'paused','automatic retry must remain paused after '+kind);
        }
        assert(!f.calls.some(row=>row[0]==='disconnect'&&[555,556].includes(row[1].mainConnectionID)),'volume must never disconnect another application');
        assert(!require.cache[require.resolve('../service/pcm_audio')]);
    }finally{await app.close();}
}
async function observer(){
    const handlers={},out=[];let resolve;
    const audio={manager:{sink:12,ccDescription:{events:{volumeChanged:{},sinkMuteStateChanged:{}}},cc:{subscribe:async s=>{handlers[s.name]=s.onReceive;},callMethod:()=>new Promise(r=>{resolve=r;})}},h:{volume:v=>out.push(v)},opts:{log:()=>{}}};
    const observer=new Observer(audio),starting=observer.start();await delay(0);
    handlers.volumeChanged({sinkID:12,volume:15});resolve([{sinkID:12,name:'MediaSink_Front',volume:1,muteState:'MS_UNMUTED'}]);await starting;
    assert.strictEqual(out[out.length-1].value,15,'old catalogue must not overwrite live level');
    assert(out[out.length-1].until>Date.now(),'late bootstrap cannot hide an active volume popup');
    handlers.volumeChanged({sinkID:12,volume:0});assert.strictEqual(out[out.length-1].silent,true);
    handlers.sinkMuteStateChanged({sinkID:12,muteState:'MS_MUTED'});handlers.volumeChanged({sinkID:12,volume:9});assert.strictEqual(out[out.length-1].silent,true);
    handlers.sinkMuteStateChanged({sinkID:12,muteState:'MS_UNMUTED'});assert.strictEqual(out[out.length-1].silent,false);
    handlers.volumeChanged({sinkID:12,volume:-4});handlers.volumeChanged({sinkID:12,volume:0});assert.strictEqual(out[out.length-1].silent,false,'zero on a signed attenuation scale is not mute');
    observer.close();const count=out.length;handlers.volumeChanged({sinkID:12,volume:8});assert.strictEqual(out.length,count);
    audio.manager.sink=null;
    const early=new Observer(audio),pending=early.start();await delay(0);
    handlers.volumeChanged({sinkID:12,volume:15});
    handlers.sinkMuteStateChanged({sinkID:12,muteState:'MS_MUTED'});
    handlers.volumeChanged({sinkID:13,volume:55});
    resolve([{sinkID:12,name:'MediaSink_Front',volume:1,muteState:'MS_UNMUTED'}]);await pending;
    assert.strictEqual(out[out.length-1].value,15,'event before front sink discovery supersedes the seed');
    assert.strictEqual(out[out.length-1].silent,true,'mute before front sink discovery supersedes the seed');
    early.close();
}
(async()=>{await observer();for(const kind of ['normal','resume-at-zero','fast','manual','foreign','foreign-finished','changed-file','new-radio','old-session','race'])await scenario(kind);U.remove(fixture.root);console.log('PASS: production native zero-volume pause/release/resume, cabin volume separated from the playback route, signed units, explicit mute, manual pause, foreign routes/files, session changes and no takeover');})().catch(error=>{console.error(error.stack);U.remove(fixture.root);process.exitCode=1;});
