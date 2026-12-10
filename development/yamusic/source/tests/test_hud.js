'use strict';
const assert=require('assert'),HUD=require('../apps/maga_yamusic/hud'),Knurl=require('../apps/maga_yamusic/wheel_knurl');
const ClusterRender=require('../apps/maga_yamusic/cluster_render_client').ClusterRender,Player=require('../service/player').Player;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function clock(){
    let now=0,serial=0;const tasks=new Map();
    return {later:(fn,ms)=>{const id=++serial;tasks.set(id,{fn:fn,at:now+ms});return id;},
        cancel:id=>tasks.delete(id),advance:ms=>{now+=ms;Array.from(tasks.keys()).forEach(id=>{const task=tasks.get(id);if(task && task.at<=now){tasks.delete(id);task.fn();}});}};
}
function client(targets,backend){
    const cr=new ClusterRender('test_hud'),messages=[],frames=[];
    cr._write=bytes=>{if(bytes[4]===0x4a)messages.push(JSON.parse(bytes.slice(5).toString()));else frames.push(bytes);};
    cr.connect=()=>{
        cr.closed=false;cr.connected=true;cr.sock={destroy:()=>{},write:bytes=>{cr._write(bytes);return true;}};
        cr._event({ev:'hello',backend:backend||'id7',targets:targets===undefined?'hud:800x480':targets,text:1,preload:1});
        if(/(?:^|,)hud:/.test(cr.targets))cr._event({ev:'target',target:'hud',state:'loaded',holder:''});
    };
    cr.close=()=>{cr.closed=true;cr.ready=false;cr.sock=null;};
    return {cr:cr,messages:messages,frames:frames,shown:()=>{
        Array.from(cr.layers.entries()).forEach(pair=>{if(pair[1].kind==='text' && pair[1].opts.visible)cr.emit('layer',pair[0],'shown');});
    },text:()=>Array.from(cr.layers.values()).filter(layer=>layer.kind==='text' && layer.opts.visible).map(layer=>layer.text)};
}
function state(){
    return {connected:true,queueRevision:4,covers:{},queue:Array.from({length:5},(_,i)=>({id:String(i+1),title:'Трек '+(i+1),artist:'Исполнитель'})),
        player:{state:'playing',generation:7,item:{id:'2',title:'Трек 2',artist:'Исполнитель',cover:'cover:2'},index:1}};
}
function harness(targets,backend){
    const s=state(),c=client(targets,backend),time=clock(),selected=[];
    const hud=HUD.attach(s,{client:c.cr,setTimeout:time.later,clearTimeout:time.cancel});
    return {state:s,client:c,time:time,hud:hud,selected:selected,press:()=>hud.confirm(value=>selected.push(value))};
}
function visibleMessage(m){return m.op==='layer' && m.visible!==0;}
function assertClosed(h){
    assert.strictEqual(h.hud.status().open,false);
    assert.strictEqual(h.hud.status().view,'');
    assert.strictEqual(h.hud.selection(),null);
    const layers=Array.from(h.client.cr.layers.values()).filter(l=>l.kind!=='font' && l.kind!=='asset');
    assert(layers.every(l=>l.kind==='text' && l.opts.visible===false),'only hidden setup may remain on HUD');
}
function checkLayout(width,height){
    const h=harness('hud:'+width+'x'+height,'id7');
    const title='Широкое название песни '.repeat(60),artist='Исполнитель из Москвы '.repeat(60);
    h.state.queue.forEach(entry=>{entry.title=title;entry.artist=artist;});
    assert(h.hud.turn(1));
    const messages=h.client.messages.filter(visibleMessage);
    const s=Math.min(width/800,height/480),small=s<.7,hasHeader=!small || Math.round(140*s)>=40;
    assert.strictEqual(messages.length,small?(hasHeader?4:3):8,'small targets keep readable track titles instead of shrinking secondary text');
    const data=require('../apps/maga_yamusic/hud_font');
    const advances=new Map(data.glyphs.map(g=>[g[0],g[5]]));
    let bottom=0;
    messages.forEach(m=>{
        assert.strictEqual(m.target,'hud');assert.strictEqual(m.kind,'text');
        assert(m.x>=0 && m.x+m.w<=width && m.y>=bottom && m.y+m.h<=height,'queue line outside viewport or overlapping');
        assert(m.w>0 && m.h>0);bottom=m.y+m.h;
        const chars=Array.from(m.text);
        const advance=chars.reduce((sum,c)=>sum+advances.get(c.codePointAt(0)),0);
        assert(chars.length<=m.max && advance*(m.size||m.h)/data.line<=m.w,'text wider than its layer');
    });
    messages.slice(hasHeader?1:0,small?undefined:-1).forEach(m=>{
        assert(m.text.endsWith('…') && /Широкое|Исполнитель/.test(m.text),'long metadata retains a readable prefix and ellipsis');
    });
    assert(h.hud.turn(-1));h.time.advance(32);
    assert(h.client.text().some(line=>line.indexOf('▶ Широкое')===0),'current-track marker fits with a title');
    h.hud.close();
}
async function run(){
    const h=harness(),s=h.state,c=h.client,hud=h.hud;
    assertClosed(h);assert(hud.status().available,'hidden preload and HUD target establish readiness');
    s.covers['cover:2']={data:Buffer.alloc(240*240*4,77)};
    s.player.source={codec:'flac'};s.volume={muted:true};hud.update();
    ['loading','paused','playing'].forEach(phase=>{s.player.state=phase;hud.update();assertClosed(h);});
    [0,6,-6,1.5,'1',NaN].forEach(value=>assert.strictEqual(hud.turn(value),false));
    assert.strictEqual(h.press(),false);c.shown();assertClosed(h);assert.strictEqual(h.selected.length,0);
    assert(!c.messages.some(visibleMessage),'playback updates and a press never create even a transient visible layer');
    assert(c.messages.filter(m=>m.target).every(m=>m.target==='hud'),'HUD setup uses only its own target');
    const fontFrames=c.frames.length;
    assert(hud.turn(1));assert.strictEqual(hud.status().index,2,'preview moves before daemon response');
    assert.strictEqual(hud.selection(),null);
    h.press();assert.strictEqual(h.selected.length,0);
    c.cr._event({ev:'target',target:'hud',state:'acquiring',holder:''});
    c.cr._event({ev:'target',target:'hud',state:'loaded',holder:''});
    Array.from(c.cr.layers.keys()).forEach(ref=>c.cr.emit('layer',ref,'waiting'));
    assert.strictEqual(h.selected.length,0,'preload/loaded is never evidence of a visible row');c.shown();
    assert.deepStrictEqual(h.selected,[{index:2,id:'3',generation:7,revision:4}]);assertClosed(h);
    assert.strictEqual(c.frames.length,fontFrames,'queue scroll/press never uploads another font or cover');
    hud.turn(1);c.shown();const oldRefs=Array.from(c.cr.layers.keys());
    hud.turn(1);assert.strictEqual(hud.status().index,3);h.press();
    oldRefs.forEach(ref=>c.cr.emit('layer',ref,'shown'));assert.strictEqual(h.selected.length,1,'old shown refs cannot select updated text');
    c.shown();assert.strictEqual(h.selected[1].id,'4');assertClosed(h);
    hud.turn(1);h.press();s.queueRevision++;hud.update();c.shown();assertClosed(h);assert.strictEqual(h.selected.length,2);
    hud.turn(1);h.press();s.player.generation++;s.player.item=s.queue[0];s.player.index=0;hud.update();c.shown();
    assertClosed(h);assert.strictEqual(h.selected.length,2,'track change cancels pending click');
    hud.turn(1);h.press();h.time.advance(501);c.shown();assert.strictEqual(h.selected.length,2,'invisible click expires');
    hud.turn(1);h.press();c.cr._event({ev:'target',target:'hud',state:'waiting',holder:'stock'});
    c.shown();assert.strictEqual(h.selected.length,2);assert(!hud.status().available);assert(hud.status().open);assert.strictEqual(hud.selection(),null);
    c.cr._event({ev:'target',target:'panel',state:'shown',holder:''});assert(!hud.status().available,'panel cannot unblock HUD');
    c.cr._event({ev:'target',target:'hud',state:'shown',holder:''});assert(hud.status().available && hud.status().open);hud.hide();assertClosed(h);
    hud.turn(1);h.time.advance(5000);assert(!hud.turn(0));h.time.advance(1000);assertClosed(h);
    hud.turn(1);hud.hide();assertClosed(h);
    hud.turn(1);h.press();s.player.state='paused';hud.update();c.shown();assertClosed(h);assert(!hud.turn(1));
    assert.strictEqual(h.selected.length,2);
    s.player.state='idle';hud.update();assertClosed(h);
    s.player.state='playing';s.connected=false;hud.update();assertClosed(h);
    s.connected=true;hud.update();assertClosed(h);
    hud.turn(1);h.press();const disconnectedRefs=Array.from(c.cr.layers.keys());
    c.cr.emit('disconnected');assertClosed(h);
    const replayStart=c.messages.length;
    c.cr._event({ev:'hello',backend:'id7',targets:'hud:800x480',text:1,preload:1});
    assert(!hud.status().available,'hello alone is not prepared');
    c.cr._event({ev:'target',target:'hud',state:'idle',holder:''});assert(!hud.status().available);
    c.cr._event({ev:'target',target:'hud',state:'loaded',holder:''});
    disconnectedRefs.forEach(ref=>c.cr.emit('layer',ref,'shown'));hud.update();assertClosed(h);assert.strictEqual(h.selected.length,2);
    assert(!c.messages.slice(replayStart).some(visibleMessage),'reconnect never replays visible layers');
    assert(hud.turn(-1));h.press();
    c.cr.emit('refused','layer',c.messages.filter(visibleMessage).pop().ref);c.shown();
    assertClosed(h);assert(!hud.status().available);assert.strictEqual(h.selected.length,2);
    hud.close();
    const other=harness('panel:1920x720');assert(!other.hud.status().available);assert.strictEqual(other.client.messages.filter(m=>m.op==='layer').length,0);other.hud.close();
    checkLayout(800,480);checkLayout(353,203);checkLayout(160,100);

    let owner='2:7:4',handlers={},options={},shutdown=0;const turns=[],clicks=[],readiness=[];
    const watch=Knurl.watch({signals:{watch:async(iface,instance,callbacks,log,o)=>{
        const name=Object.keys(callbacks)[0];handlers[name]=callbacks[name];options[name]=o;o.availability(true);
        return {available:true,shutdown:()=>{shutdown++;}};
    }}},()=>owner,delta=>turns.push(delta),()=>clicks.push(owner),null,{availability:on=>readiness.push(on)});
    await tick();assert(watch.available());assert.deepStrictEqual(readiness,[true]);
    const captured=()=>({value:owner});
    handlers.statusRotarySteps(128,captured());handlers.statusRotarySteps(127,captured());handlers.statusRotarySteps(126,captured());
    handlers.statusRotarySteps(255,captured());handlers.statusRotarySteps(128,{value:'old'});assert.deepStrictEqual(turns,[1,-1]);
    handlers.statusRotaryPress(1,captured());handlers.statusRotaryPress(null,captured());handlers.statusRotaryPress(0,captured());assert.strictEqual(clicks.length,0);
    handlers.statusRotaryPress(1,captured());handlers.statusRotaryPress(0,captured());assert.strictEqual(clicks.length,1);
    handlers.statusRotaryPress(1,captured());owner='2:7:5';handlers.statusRotaryPress(0,captured());assert.strictEqual(clicks.length,1);
    options.statusRotaryPress.availability(false);handlers.statusRotarySteps(128,captured());assert.strictEqual(turns.length,2);
    assert(/notifications=6\/7/.test(watch.status()),'raw notification counts precede guards');
    watch.close();await tick();assert.strictEqual(shutdown,2);
    let failedHandlers,failedReady=false;
    const failed=Knurl.watch({signals:{watch:async(iface,instance,callbacks,log,o)=>{
        const name=Object.keys(callbacks)[0];o.availability(true);failedHandlers=callbacks;
        return {error:name==='statusRotaryPress'?'not subscribed':null,shutdown:()=>{}};
    }}},()=>owner,()=>{throw new Error('partial subscription accepted a turn');},()=>{},null,{availability:on=>{failedReady=on;}});
    await tick();assert(!failed.available() && !failedReady);failedHandlers.statusRotaryPress(1,captured());failed.close();
    let started=0;const stopped=Knurl.watch({signals:{watch:()=>{started++;}}},()=>owner,()=>{},()=>{});stopped.close();await tick();assert.strictEqual(started,0,'closed watcher never starts subscriptions');

    let owns=true,resolve;const chosen=[],p=new Player({audio:{ownsConnection:async()=>owns},emit:()=>{}});
    p.items=[{type:'track',id:'1'},{type:'track',id:'2'}];p.index=0;p.gen=7;p.queueRevision=9;p.state='playing';p.queuePlay=async index=>chosen.push(index);
    await p.hudSelect(1,'2',9,7);assert.deepStrictEqual(chosen,[1]);
    await p.hudSelect(1,'wrong',9,7);await p.hudSelect(1,'2',8,7);await p.hudSelect(1,'2',9,6);
    owns=false;await p.hudSelect(0,'1',9,7);assert.strictEqual(chosen.length,1);
    owns=true;p.audio.ownsConnection=()=>new Promise(done=>{resolve=done;});
    const stale=p.hudSelect(0,'1',9,7);p.queueRevision++;resolve(true);await stale;assert.strictEqual(chosen.length,1);
    const generation=p.hudSelect(0,'1',10,7);p.gen++;resolve(true);await generation;assert.strictEqual(chosen.length,1);
    console.log('PASS: immutable HUD text refs, synchronous preview/press, cancellation, wheel-only queue, HUD text bounds, independent targets, subscription failure and daemon ownership guards');
}
module.exports={client:client,clock:clock,state:state,run:run};
if(require.main===module)run().catch(e=>{console.error(e.stack);process.exitCode=1;});
