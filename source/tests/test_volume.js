'use strict';
const assert=require('assert'),Volume=require('../apps/maga_vkvideo/volume'),Recorder=require('../kit/runtime/record').Recorder;
const later=()=>new Promise(r=>setImmediate(r));
function fixture(gate,seedMute){
    const h={now:100000,events:{},values:[],calls:[],shutdown:0},proxy={shutdown:()=>{h.shutdown++;}};
    const cfg={methods:{getListMainSinks:{},getListMainSinkSoundProperties:{}},events:{mainSinkSoundPropertyChanged:{},sinkNotification:{},volumeChanged:{},sinkMuteStateChanged:{}}};
    const ctx={log:{warn(){}},signals:{loadConfig:()=>cfg,proxy:async()=>proxy,
        on:async(p,k,fn)=>{h.events[k]=fn;},onAvailable:async(p,fn)=>{h.available=fn;fn(true);},
        call:async(p,k,args)=>{h.calls.push([k,args]);if(k==='getListMainSinks'){if(gate)await gate;return{listMainSinks:[{sinkID:7,name:'MainSink',volume:31,muteState:seedMute||'MS_UNMUTED'},{sinkID:1024,name:'MediaSink_Front',volume:62}]};}return{listSoundProperties:[{type:44,value:50}]};}}};
    h.watch=Volume.watch(ctx,v=>h.values.push(v),{now:()=>h.now});h.send=(k,m)=>h.events[k](m);h.last=()=>h.values[h.values.length-1];return h;
}
(async()=>{
    const h=fixture();await h.watch.ready;assert.strictEqual(h.values.length,0,'seeding never opens the overlay');
    h.send('volumeChanged',{sinkID:1024,volume:62});assert.strictEqual(h.values.length,0,'Front is not cabin MainSink');
    h.send('volumeChanged',{sinkID:7,volume:32});assert.strictEqual(h.last().value,32);assert.strictEqual(h.last().maximum,62);assert.strictEqual(h.last().until,h.now+2000);
    h.now+=100;h.send('mainSinkSoundPropertyChanged',{sinkID:7,soundProperty:{type:44,value:53}});
    assert.strictEqual(h.last().maximum,100);assert.strictEqual(h.last().value,53);assert.strictEqual(h.last().direction,0,'a unit change has no false direction');
    const at=h.values.length,until=h.last().until;h.send('volumeChanged',{sinkID:7,volume:60});assert.strictEqual(h.values.length,at);assert.strictEqual(h.last().until,until,'suppressed raw events do not prolong visual indication');
    h.send('sinkNotification',{sinkID:7,notification:{type:91,value:70}});assert.strictEqual(h.last().direction,1);
    h.send('sinkNotification',{sinkID:7,notification:{type:1,value:20}});assert.strictEqual(h.last().direction,-1);
    h.send('sinkMuteStateChanged',{sinkID:7,muteState:'MS_MUTED'});assert(h.last().muted);
    h.send('sinkMuteStateChanged',{sinkID:7,muteState:'MS_UNMUTED'});assert(!h.last().muted);
    const count=h.values.length;
    [NaN,-1,101,Infinity,'52'].forEach(v=>h.send('mainSinkSoundPropertyChanged',{sinkID:7,soundProperty:{type:44,value:v}}));
    h.send('sinkMuteStateChanged',{sinkID:7,muteState:'MS_UNKNOWN'});assert.strictEqual(h.values.length,count);
    await h.available(false);assert.strictEqual(h.last(),null);h.send('volumeChanged',{sinkID:7,volume:40});assert.strictEqual(h.last(),null);
    await h.available(true);h.send('volumeChanged',{sinkID:7,volume:40});assert.strictEqual(h.last().maximum,62,'availability reset permits raw fallback again');
    assert(h.calls.every(v=>['getListMainSinks','getListMainSinkSoundProperties'].includes(v[0])),'no native mutation');
    h.watch.close();await later();assert.strictEqual(h.shutdown,1);const closed=h.values.length;h.send('volumeChanged',{sinkID:7,volume:41});assert.strictEqual(h.values.length,closed);
    let release;const delayed=fixture(new Promise(r=>{release=r;}));for(let i=0;i<20&&!delayed.events.volumeChanged;i++)await later();
    delayed.send('volumeChanged',{sinkID:7,volume:42});delayed.now+=3000;release();await delayed.watch.ready;
    assert.strictEqual(delayed.values.length,0,'late bootstrap cannot revive an expired event');delayed.watch.close();
    for(const observed of [false,true]){
        let releaseMute;const raced=fixture(new Promise(r=>{releaseMute=r;}),'MS_MUTED');
        for(let i=0;i<20&&!raced.events.volumeChanged;i++)await later();
        if(observed)raced.send('sinkMuteStateChanged',{sinkID:7,muteState:'MS_UNMUTED'});
        raced.send('volumeChanged',{sinkID:7,volume:42});releaseMute();await raced.watch.ready;
        assert.strictEqual(raced.last().muted,!observed,'mute seeding is independent of the volume-event timestamp');raced.watch.close();
    }
    const cv=new Recorder(1600,530);cv.own=true;cv.place={w:1920,h:720,scale:1.2,full:true};
    Volume.draw(cv,{value:62,maximum:62,until:1},true);assert.strictEqual(cv.targets.length,0,'volume never owns iDrive or touch');
    const callbacks={},signals={loadConfig:()=>({events:{volumeChanged:{}},methods:{getListMainSinks:{}}}),
        proxy:async()=>({shutdown(){},getValue:async()=> 'KEINE_AKTION'}),on:async(p,k,fn)=>{callbacks[k]=fn;},
        call:async()=>({listMainSinks:[{sinkID:1,name:'MainSink',volume:31}]}),onAvailable:async(p,fn)=>fn(true)};
    const ui=require('./test_ui'),app=ui.harness({signals});await later();await later();
    for(let i=0;i<20&&!callbacks.volumeChanged;i++)await later();
    const focus=app.state.focus,targets=app.targets().map(t=>t.key);
    callbacks.volumeChanged({sinkID:1,volume:32});app.tick();assert.strictEqual(app.state.volume.value,32);
    assert.strictEqual(app.state.focus,focus);assert.deepStrictEqual(app.targets().map(t=>t.key),targets);
    app.advance(1999);assert(app.state.volume);app.advance(1);assert.strictEqual(app.state.volume,null,'the real controller redraws exactly when the overlay expires');
    console.log('PASS volume: real watch callbacks, MainSink visual/raw fallback,62/100 scales, mute, TTL/late bootstrap, availability, shutdown and zero native writes/focus targets');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
