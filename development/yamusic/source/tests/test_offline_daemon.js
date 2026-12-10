'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),create=require('../service/daemon').create,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-offline-service-')),events=[],calls=[];
fs.chmodSync(root,0o711);U.mkdir(path.join(root,'state'),0o700);
U.write(path.join(root,'state/account.json'),{uid:'101',access_token:'fixture',refresh_token:'expired-fixture',expires_at:Date.now()+3600000});
const track={type:'track',id:'17',title:'Сохранённая музыка',artist:'Тест',durationMs:240000,available:true,liked:true};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test){for(let n=0;n<1000;n++){if(test())return;await delay(4);}throw new Error('Offline daemon timed out');}
function audio(){let running=false,time=0;const a={pathKnown:true,ownedFiles:new Set(),init:async()=>{},dropLeftovers:async()=>{},
    ownsConnection:async()=>running,currentPath:async()=>a.path,currentState:async()=>running?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP',currentTime:async()=>({elapsed:time+=25,total:240000}),
    play:async(file,current)=>{assert(current());assert(fs.existsSync(file));a.path=file;running=true;time=0;},
    replay:async(file,current)=>{const before={path:a.path,state:'PLAYER_STATE_PLAY',clock:{elapsed:time,total:240000}};await a.play(file,current);return before;},
    advance:ms=>{time=ms;},release:async()=>{running=false;}};return a;}
let app;
(async()=>{
    app=create({root,noSetuid:true,audio:audio(),emit:event=>events.push(event),log:()=>{},handoff:async()=>{},audioOptions:{audioStartWaitMs:80,audioSeekPollMs:3},
        backend:async(method,args)=>{calls.push(method);assert.strictEqual(method,'download');fs.writeFileSync(args.path,'ID3 offline integration fixture');return {bytes:31,durationMs:240000,source:{codec:'mp3',quality:'nq',requestedQuality:'nq'}};}});
    await app.handle({cmd:'offline_add',items:[track]});await until(()=>app.offline.snapshot().count===1);
    await app.handle({cmd:'play',items:[track],index:0,context:{section:'downloads',page:0,more:false}});assert.strictEqual(app.player.state,'playing');
    const file=app.player.media.path;assert.strictEqual(fs.statSync(file).mode&0o777,0o644);assert.strictEqual(calls.length,1,'downloaded playback reuses the permanent file');
    await app.handle({cmd:'clear_cache'});assert(!fs.existsSync(file));assert.strictEqual(app.offline.snapshot().count,1,'clearing stream cache preserves downloaded tracks');
    await app.close();app=null;
    const saved=U.read(path.join(root,'state/account.json'));saved.expires_at=0;saved.plus=false;U.write(path.join(root,'state/account.json'),saved);
    const after=[];app=create({root,noSetuid:true,audio:audio(),emit:event=>after.push(event),log:()=>{},handoff:async()=>{},audioOptions:{audioStartWaitMs:80,audioSeekPollMs:3},backend:async method=>{throw new Error('Unexpected offline backend call: '+method);}});
    await app.handle({cmd:'offline_configure',mode:'offline'});await app.handle({cmd:'browse',section:'downloads',rid:'local'});assert.strictEqual(after.find(e=>e.ev==='browse'&&e.rid==='local').items[0].id,'17');
    await app.handle({cmd:'browse',section:'search',q:'Сохранённая',kind:'track',rid:'search'});assert.strictEqual(after.find(e=>e.ev==='browse'&&e.rid==='search').items.length,1);
    await app.handle({cmd:'quality',quality:'lossless'});await app.handle({cmd:'play',items:[track],index:0});assert.strictEqual(app.player.state,'playing');assert.strictEqual(app.player.source.quality,'nq','saved quality is retained after changing streaming preference');
    await app.handle({cmd:'play',items:[track,Object.assign({},track,{id:'18'}),track],index:0,context:{section:'liked',page:0,more:true}});
    app.player.audio.advance(4000);await app.player.next(true);assert.strictEqual(app.player.index,2,'offline next skips a track that was not downloaded');assert.strictEqual(app.player.state,'playing');
    app.player.audio.advance(4000);await app.player.previous();assert.strictEqual(app.player.index,0,'offline previous skips a missing download');assert.strictEqual(app.player.state,'playing');
    const generation=app.player.gen;assert.throws(()=>app.player.queuePlay(1),error=>error.code==='OFFLINE');assert.strictEqual(app.player.gen,generation,'an unavailable offline selection preserves playback');
    app.player.audio.advance(4000);await app.player.next(true);await app.player.next(true);assert.strictEqual(app.player.state,'idle','offline end of queue never requests another online page');
    assert(!after.some(e=>e.ev==='error'));assert.strictEqual(app.hello().searchHistory[0],'Сохранённая');
    await app.close();app=null;
    console.log('PASS: daemon manual download, native-readable playback, separate cache clear, cold offline browse/search/play, expired credentials and stored quality');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{if(app)await app.close();U.remove(root);});
