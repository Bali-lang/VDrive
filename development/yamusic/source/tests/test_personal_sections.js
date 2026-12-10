'use strict';
const assert=require('assert'),UI=require('./test_ui'),View=require('../apps/maga_yamusic/view'),Recorder=require('../kit/runtime/record').Recorder;
const h=UI.harness();
const keys=['premiere','daily','stash'];
const requests=h.commands.filter(command=>command.cmd==='browse' && command.section==='personal');
assert.strictEqual(requests.length,3,'each personal playlist has its own request and failure state');
try{
    requests.forEach((request,index)=>h.emit({ev:'browse',rid:request.rid,items:[{type:'playlist',personalKey:request.id,id:'123:'+String(101+index),title:request.id,cover:'art:'+index}]}));
    const target=key=>{const t=h.frame().targets.find(row=>row.key===key);assert(t,key);return t;};
    target('home:tile:1').run();
    assert.strictEqual(h.last('browse').section,'playlist');assert.strictEqual(h.last('browse').id,'123:101');
    h.actions.nav('home');
    const fresh=h.commands.filter(command=>command.section==='personal').slice(-3);
    h.emit({ev:'error',rid:requests[0].rid,code:'NETWORK',message:'old response'});
    assert(h.state.homePersonal.premiere.loading,'stale errors cannot replace a fresh account/request state');
    h.emit({ev:'error',rid:fresh[0].rid,code:'NETWORK',message:'fixture'});
    h.emit({ev:'browse',rid:fresh[1].rid,items:[{type:'playlist',personalKey:'daily',id:'777:900',title:'Плейлист дня'}]});
    h.emit({ev:'browse',rid:fresh[2].rid,items:[]});
    assert(h.state.homePersonal.premiere.error);assert(h.state.homePersonal.daily.item);assert(h.state.homePersonal.stash.error);
    target('home:tile:2').run();assert.strictEqual(h.last('browse').id,'777:900','server owner and kind are used, not fixed playlist IDs');
    h.state.mode='home';target('home:tile:3').run();
    assert.strictEqual(h.last('browse').id,'stash','not-ready playlist can be retried');
    h.emit({ev:'player',state:'paused',generation:20,item:Object.assign(UI.track(42),{cover:'art:track'})});h.state.mode='player';
    const wave=target('player:trackWave');wave.run();
    assert.strictEqual(h.last('wave').seed,'track:42');const count=h.commands.filter(command=>command.cmd==='wave').length;
    wave.run();assert.strictEqual(h.commands.filter(command=>command.cmd==='wave').length,count,'pending wave cannot be restarted by a second press');
    h.emit({ev:'player',state:'playing',generation:22,item:UI.track(43)});target('player:trackWave').run();assert.strictEqual(h.last('wave').seed,'track:43');
    h.emit({ev:'player',state:'playing',generation:23,item:UI.track(44)});
    h.emit({ev:'offline',mode:'offline',readyIds:[]});
    const before=h.commands.filter(command=>command.cmd==='wave').length;h.actions.trackWave();h.actions.wave();
    assert.strictEqual(h.commands.filter(command=>command.cmd==='wave').length,before,'offline wave leaves current playback alone');
    h.emit({ev:'account',connected:false});h.emit({ev:'browse',rid:fresh[1].rid,items:[{type:'playlist',personalKey:'daily',id:'777:901'}]});
    assert.strictEqual(Object.keys(h.state.homePersonal).length,0,'logout discards personal account metadata and late replies');
}finally{h.close();}
for(const viewport of [{w:1600,h:520,touchLeft:0},{w:1600,h:600,touchLeft:70},{w:1280,h:480,touchLeft:70},{w:1400,h:560,touchLeft:84}]){
    for(const plus of [true,false]){
        const state={viewport,mode:'player',connected:true,account:{connected:true,plus},player:{state:'paused',item:UI.track(42),index:0},queue:[0,1,2,3,4].map(UI.track),covers:{}};
        const cv=new Recorder(viewport.w,viewport.h);let calls=0;
        View.draw(cv,state,{trackWave:()=>calls++});const t=cv.targets.find(row=>row.key==='player:trackWave');
        assert(t && t.x>=viewport.touchLeft && t.x+t.w<=viewport.w && t.y>=0 && t.y+t.h<=viewport.h,'track wave stays inside the display');
        for(const other of cv.targets.filter(row=>row!==t))assert(!(Math.min(t.x+t.w,other.x+other.w)>Math.max(t.x,other.x) && Math.min(t.y+t.h,other.y+other.h)>Math.max(t.y,other.y)),'track wave overlaps '+other.key);
        t.run();assert.strictEqual(calls,1);
    }
}
console.log('PASS: personal account playlists, independent errors/retry, stale replies/logout, direct track-wave seed, offline/double-press guards and non-overlapping player controls');
