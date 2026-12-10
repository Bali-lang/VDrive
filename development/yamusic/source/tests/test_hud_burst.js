'use strict';
const assert=require('assert'),H=require('./test_hud'),HUD=require('../apps/maga_yamusic/hud');
function make(target){
    const state=H.state(),client=H.client(target),time=H.clock(),choices=[],readiness=[];
    state.queue=Array.from({length:100},(_,i)=>({id:String(i+1),title:'Трек '+(i+1),artist:'Исполнитель '+(i+1)}));
    const hud=HUD.attach(state,{client:client.cr,setTimeout:time.later,clearTimeout:time.cancel,availability:on=>readiness.push(on)});
    return {state,client,time,hud,choices,readiness,press:()=>hud.confirm(value=>choices.push(value))};
}
function target(q,phase,holder,disabled){
    q.client.cr._event({ev:'target',target:'hud',state:phase,holder:holder||'',disabled:disabled?1:0});
}
function refs(q){
    return Array.from(q.client.cr.layers.entries()).filter(p=>p[1].kind==='text' && p[1].opts.visible).map(p=>p[0]);
}
function burst(targetName){
    const q=make(targetName);assert(q.hud.turn(1));assert(refs(q).length);q.client.shown();
    const before=q.client.messages.length,live=new Set(refs(q)),fontWrites=q.client.frames.length;
    const retained=Array.from(q.client.cr.layers).filter(p=>p[1].text==='Нажмите колёсико для выбора').map(p=>p[0]);
    let previousFrame=before,refreshes=0;
    for(let i=1;i<=24;i++){
        assert(q.hud.turn(1));assert.strictEqual(q.hud.status().index,i+2);
        // Progress messages and ordinary target notifications may arrive between detents.
        q.hud.update();target(q,'shown');
        if(i===1)assert.strictEqual(q.client.messages.length,before,'a pending rotation should not redraw each row');
        assert.strictEqual(q.hud.selection(),null,'a new index cannot inherit the prior displayed row');
        q.time.advance(4);
        if(q.client.messages.length!==previousFrame){refreshes++;previousFrame=q.client.messages.length;}
        if(i%8===0){
            assert.strictEqual(refreshes,i/8,'continuous input must present a new frame at a fixed deadline');
            q.client.shown();assert.strictEqual(q.hud.selection().index,i+2);
        }
    }
    let peak=live.size,min=live.size;
    for(const msg of q.client.messages.slice(before)){
        if(msg.op==='layer' && msg.visible!==0)live.add(msg.ref);
        if(msg.op==='drop')live.delete(msg.ref);
        min=Math.min(min,live.size);peak=Math.max(peak,live.size);
    }
    assert(min>0,'never release every requested line during rotation');
    assert(peak<=15,'at most the old and new queue may overlap while writing one frame');
    assert(retained.every(ref=>live.has(ref)),'stable footer stays on the HUD');
    assert.strictEqual(q.client.frames.length,fontWrites,'a rotation must not upload the font again');
    assert.deepStrictEqual(q.readiness,[true]);
    const old=refs(q);
    assert(q.hud.turn(1));assert(q.hud.turn(-1));assert(q.hud.turn(-1));
    assert(q.press());old.forEach(ref=>q.client.cr.emit('layer',ref,'shown'));
    assert.strictEqual(q.choices.length,0);q.client.shown();q.client.shown();
    assert.deepStrictEqual(q.choices,[{index:25,id:'26',generation:7,revision:4}]);
    q.time.advance(32);assert.strictEqual(refs(q).length,0,'a forced frame cannot replay after a press');
    q.hud.close();
}
function initialAcquisition(){
    for(const phase of ['loading','acquiring','waiting'])for(const pressFirst of [true,false]){
        const q=make();q.hud.turn(1);const old=refs(q);
        if(pressFirst){
            q.press();q.client.cr.emit('layer',old[0],'shown');q.client.cr.emit('layer',old[0],'waiting');
        }
        target(q,phase);assert(q.hud.status().available);
        if(!pressFirst){assert(q.hud.turn(1));q.press();old.forEach(ref=>q.client.cr.emit('layer',ref,'shown'));}
        assert.strictEqual(q.choices.length,0);q.client.shown();
        assert.strictEqual(q.choices.length,1);assert.strictEqual(q.choices[0].index,pressFirst?2:3);
        assert.deepStrictEqual(q.readiness,[true]);q.hud.close();
    }
}
function stock(){
    const q=make();q.hud.turn(1);q.client.shown();q.hud.turn(1);q.press();
    const old=refs(q);target(q,'waiting','stock');assert(q.hud.status().open);assert.strictEqual(q.hud.status().index,3);
    q.time.advance(33);assert(!q.hud.turn(1));assert(!q.press());q.client.shown();assert.strictEqual(q.choices.length,0);
    for(const phase of ['parked','waiting','idle','acquiring']){
        target(q,phase);assert(!q.hud.status().available);q.hud.update();
    }
    target(q,'loaded');assert(q.hud.status().open && q.hud.status().available);assert.strictEqual(q.hud.status().index,3);
    assert.strictEqual(q.hud.selection(),null);assert(q.press());
    old.forEach(ref=>q.client.cr.emit('layer',ref,'shown'));assert.strictEqual(q.choices.length,0);
    q.client.shown();assert.strictEqual(q.choices[0].index,3);assert.deepStrictEqual(q.readiness,[true,false,true]);q.hud.close();
    const expired=make();expired.hud.turn(1);expired.time.advance(5990);expired.hud.turn(1);
    expired.time.advance(5500);target(expired,'parked','stock');expired.time.advance(499);assert(expired.hud.status().open);
    expired.time.advance(1);assert(!expired.hud.status().open);target(expired,'shown');expired.client.shown();
    assert.strictEqual(refs(expired).length,0,'recovering the target cannot restart an expired queue');expired.hud.close();
}
function hardLoss(){
    for(const lose of [q=>target(q,'waiting','foreign'),q=>target(q,'shown','',true),q=>target(q,'unknown'),
        q=>q.client.cr.emit('disconnected'),q=>{q.state.queueRevision++;q.hud.update();}]){
        const q=make();q.hud.turn(1);q.client.shown();q.hud.turn(1);
        lose(q);q.time.advance(32);target(q,'shown');q.client.shown();
        assert(!q.hud.status().open);assert.strictEqual(refs(q).length,0);q.hud.close();
    }
}
burst('hud:800x480');burst('hud:353x203');burst('hud:160x100');initialAcquisition();stock();hardLoss();
console.log('PASS: 32ms burst frames preserve each detent, continuous bounded layers, fresh click acknowledgements, initial acquisition, stock yield/recovery and original wheel timeout');
