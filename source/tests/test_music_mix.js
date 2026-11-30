'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const ui=require('./test_ui'),create=require('../service/daemon').create;
const h=ui.harness(), tracks=[ui.item(20),ui.item(21),ui.item(22)];
function mixRequest(){
    h.actions.category('music');h.tick();h.press('music:mix');return h.last('feed').requestId;
}
const stale=mixRequest();
h.actions.category('sport');
h.emit({ev:'feed',which:'music_mix',requestId:stale,items:tracks,mixTicket:'old'});
assert(!h.last('play'));
const request=mixRequest();
h.emit({ev:'feed',which:'music_mix',requestId:request,items:tracks,mixTicket:'fresh'});
assert.strictEqual(h.last('play').mixTicket,'fresh');
assert.deepStrictEqual(h.last('play').items,tracks.map(x=>x.id));
for(const screen of [{w:1920,h:720},{w:1280,h:480}]){
    const pl=require('../kit/runtime/display').fillPlacement(screen,120,0);
    assert(pl.ox<0 && pl.touchX===0);
    const app=ui.harness({place:pl}),track=ui.item(7);
    app.attachController();
    const category=app.targets().find(t=>t.key==='category:music');
    assert(Math.abs(category.x*pl.scale+pl.ox-16*pl.scale)<1);
    [1,3].forEach(phase=>app.touch(phase,category.x+1,category.y+4));
    assert.strictEqual(app.last('feed').which,'music');
    
    app.emit({ev:'feed',which:'music',items:[track]});app.press('video:'+track.id);
    app.emit({ev:'state',state:'playing',id:track.id});app.emit({ev:'time',elapsed:0,total:600000});
    app.press('player:fullscreen');app.attachController();
    const b=require('../apps/maga_vkvideo/view').seekBar(app.state,pl);
    const sx=(b.x+b.w*.75)*pl.scale,sy=(b.y+b.h*.5)*pl.scale;
    [1,3].forEach(phase=>app.touch(phase,(sx-pl.ox)/pl.scale,(sy-pl.oy)/pl.scale));
    assert(Math.abs(app.last('seek').ms-450000)<2);
    assert(Math.abs(app.cv.videoFrames[0][1]*pl.scale)<0.01);
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-mix-'));
const raw=n=>({vk_id:'-123_'+n,url:'https://vkvideo.ru/video-123_'+n,title:'Mix '+n});
let complete;
const d=create({root,wireguardInstalled:false,player:{noSetuid:true,log:()=>{}},
    backend:async(method,args)=>args.cursor ? new Promise(r=>{complete=r;}) : {items:[1,2,3].map(raw),next:'cursor'}});
const events=[];d.emit=e=>events.push(e);
let plays=0;
d.play=(id,rect,fill,at,q,skip,pref,items,index)=>{plays++;d.cur={id};d.queue=items.slice();d.queueIndex=index;};
const send=m=>d.onLine(JSON.stringify(m));
(async()=>{
    await d.feed('music_mix');
    const feed=events.find(e=>e.ev==='feed'),queue=feed.items.map(x=>x.id);
    const play={cmd:'play',id:queue[0],items:queue,index:0,mixTicket:feed.mixTicket};
    send(play);d.setState('playing');complete({items:[3,4,5].map(raw),next:'cursor2'});
    await new Promise(r=>setImmediate(r));
    assert.strictEqual(d.queue.length,5);assert.strictEqual(plays,1);
    assert.strictEqual(events.filter(e=>e.ev==='mix_append').length,1);
    d.queueIndex=2;d.cur.id=d.queue[2];d.setState('playing');
    send({cmd:'play',id:queue[0],items:[queue[0]],index:0});
    complete({items:[6,7].map(raw),next:'cursor3'});
    await new Promise(r=>setImmediate(r));
    assert.deepStrictEqual(d.queue,[queue[0]]);
    console.log('PASS music mix direct play, stale category, queue-only continuation, duplicate filter, stale continuation after ordinary play');
})().catch(e=>{console.error(e);process.exitCode=1;});
